// Web MIDI keyboard input for the pattern editor (SonicWave DAW spec, "WebMidiBridge").
// Pure parsing + quantised recording are separated from the browser API so both are unit-tested.
// No sysex is ever requested; only note on/off from the keyboard is used.
export const MIN_PITCH = 24, MAX_PITCH = 96, MAX_NOTES = 128;

/** @param {ArrayLike<number>} data raw MIDI bytes @returns {{type:'on'|'off',channel:number,pitch:number,velocity:number}|null} */
export function parseMidiMessage(data) {
  if (!data || data.length < 3 || data.length > 3) return null;
  const status = data[0], pitch = data[1], velocity = data[2];
  if (![status, pitch, velocity].every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) return null;
  if (pitch > 127 || velocity > 127) return null;
  const kind = status & 0xf0, channel = status & 0x0f;
  if (kind === 0x90) return velocity === 0 ? { type: 'off', channel, pitch, velocity: 0 } : { type: 'on', channel, pitch, velocity };
  if (kind === 0x80) return { type: 'off', channel, pitch, velocity: 0 };
  return null; // pitch bend, CC, aftertouch, clock, sysex ... ignored
}

/** Records played notes into step positions of a looping pattern. Times are milliseconds from any monotonic clock. */
export class MidiRecorder {
  constructor({ bpm, steps }) {
    if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240 || ![16, 32, 64].includes(steps)) throw Error('Invalid pattern settings');
    this.stepMs = 15000 / bpm; this.steps = steps; this.held = new Map(); this.done = []; this.t0 = null;
  }
  start(t) { this.t0 = t; this.held.clear(); this.done = []; }
  _step(t) { return ((Math.round((t - this.t0) / this.stepMs) % this.steps) + this.steps) % this.steps; }
  noteOn(pitch, velocity, t) {
    if (this.t0 === null || pitch < MIN_PITCH || pitch > MAX_PITCH) return false;
    if (this.held.has(pitch)) this.noteOff(pitch, t);
    this.held.set(pitch, { step: this._step(t), velocity: Math.max(1, Math.min(127, velocity)), at: t }); return true;
  }
  noteOff(pitch, t) {
    const h = this.held.get(pitch); if (!h) return false; this.held.delete(pitch);
    const length = Math.max(1, Math.min(this.steps - h.step, Math.round((t - h.at) / this.stepMs)));
    this.done.push({ pitch, step: h.step, length, velocity: h.velocity }); return true;
  }
  finish(t) { for (const pitch of [...this.held.keys()]) this.noteOff(pitch, t); return this.notes(); }
  /** Deduplicated (same pitch+step keeps the louder), capped, sorted notes. */
  notes() {
    const byKey = new Map();
    for (const n of this.done) { const k = n.pitch + ':' + n.step, prev = byKey.get(k); if (!prev || n.velocity > prev.velocity) byKey.set(k, n); }
    return [...byKey.values()].sort((a, b) => a.step - b.step || a.pitch - b.pitch).slice(0, MAX_NOTES);
  }
}

/** Merge recorded notes into an existing pattern's notes (recorded notes replace same pitch+step). Respects the 128-note cap. */
export function mergeNotes(existing, recorded) {
  const map = new Map(existing.map((n) => [n.pitch + ':' + n.step, n]));
  for (const n of recorded) map.set(n.pitch + ':' + n.step, { ...n });
  return [...map.values()].sort((a, b) => a.step - b.step || a.pitch - b.pitch).slice(0, MAX_NOTES);
}

/**
 * Connect every MIDI input. Resolves to {inputs, close} or throws a readable Error.
 * @param {(msg:{type:'on'|'off',pitch:number,velocity:number,channel:number}, time:number, deviceName:string)=>void} onNote
 * @param {{requestAccess?:Function, onDevices?:(names:string[])=>void}} [options] requestAccess is injectable for tests
 */
export async function connectMidiInputs(onNote, { requestAccess, onDevices } = {}) {
  const request = requestAccess ?? (globalThis.navigator?.requestMIDIAccess ? (o) => navigator.requestMIDIAccess(o) : null);
  if (!request) throw Error('This browser does not support Web MIDI. Use Chrome or Edge on HTTPS or localhost.');
  let access;
  try { access = await request({ sysex: false }); } catch { throw Error('MIDI access was blocked. Allow MIDI for this site in the browser address bar and try again.'); }
  const handlers = new Map();
  const attach = () => {
    const names = [];
    for (const input of access.inputs.values()) {
      names.push(input.name || 'MIDI input');
      if (handlers.has(input.id)) continue;
      const h = (e) => { const m = parseMidiMessage(e.data); if (m) onNote(m, e.timeStamp ?? performance.now(), input.name || 'MIDI input'); };
      input.onmidimessage = h; handlers.set(input.id, input);
    }
    onDevices?.(names); return names;
  };
  access.onstatechange = attach;
  const inputs = attach();
  return { inputs, close() { access.onstatechange = null; for (const input of handlers.values()) input.onmidimessage = null; handlers.clear(); } };
}
