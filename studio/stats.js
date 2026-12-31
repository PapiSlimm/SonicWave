// Project analytics (SonicWave DAW spec "analytics dashboard"): a read-only, client-side summary of the session.
// Pure: it never touches the engine, the network or storage, so it cannot change a mix or leak data.
import { clipDuration } from './model.js';

const peakCache = new WeakMap(); // AudioBuffer -> sample peak
export function bufferPeak(buffer) {
  if (!buffer || typeof buffer.getChannelData !== 'function') return null;
  if (peakCache.has(buffer)) return peakCache.get(buffer);
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) { const v = d[i] < 0 ? -d[i] : d[i]; if (v > peak) peak = v; }
  }
  peakCache.set(buffer, peak);
  return peak;
}
const db = (x) => (x > 0 ? 20 * Math.log10(x) : null);
const lin = (d) => 10 ** ((Number(d) || 0) / 20);

/** Largest number of clips sounding at the same instant (sweep over start/end events). */
export function maxConcurrent(spans) {
  const ev = [];
  for (const [s, e] of spans) if (Number.isFinite(s) && Number.isFinite(e) && e > s) { ev.push([s, 1], [e, -1]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // ends before starts at the same instant
  let cur = 0, best = 0;
  for (const [, d] of ev) { cur += d; if (cur > best) best = cur; }
  return best;
}

export function projectStats(state, buffers = new Map()) {
  const spans = [], sources = new Set();
  let clips = 0, midiClips = 0, length = 0, audioSeconds = 0, missing = 0, headroomSum = 0;
  const perTrack = (state.tracks || []).map((t) => {
    let seconds = 0, peak = 0, unknown = false;
    for (const c of t.clips || []) {
      clips++; const buf = c.midi ? null : buffers.get(c.src);
      if (c.midi) midiClips++;
      const d = clipDuration(c, buf), end = c.startTime + d;
      if (!Number.isFinite(d)) continue;
      seconds += d; length = Math.max(length, end); spans.push([c.startTime, end]);
      if (c.midi) continue;
      sources.add(c.src); audioSeconds += d;
      const p = bufferPeak(buf);
      if (p === null) { missing++; unknown = true; } else peak = Math.max(peak, p);
    }
    const out = peak * lin(t.gainDb);
    if (!t.muted) headroomSum += out;
    return { id: t.id, name: t.name, clips: (t.clips || []).length, seconds, gainDb: t.gainDb, pan: t.pan, muted: !!t.muted, solo: !!t.solo,
      busId: t.busId || null, peakDb: db(out), empty: !(t.clips || []).length, unknownPeak: unknown, hot: out > 1 };
  });
  const bpm = Number(state.bpm) > 0 ? state.bpm : 120;
  const worstCase = headroomSum * lin(state.masterGainDb);
  return {
    tracks: perTrack.length, clips, audioClips: clips - midiClips, midiClips, buses: (state.buses || []).length, sources: sources.size,
    lengthSec: length, bars: length / (240 / bpm), bpm, sampleRate: state.sampleRate || 48000,
    audioSeconds, missingAudio: missing, maxConcurrentClips: maxConcurrent(spans),
    // Sum of all unmuted track peaks through the master: a worst case (peaks rarely coincide), flagged as a hint only.
    worstCasePeakDb: db(worstCase), mayClip: worstCase > 1,
    wavBytes16: Math.round(length * (state.sampleRate || 48000) * 4),
    perTrack,
  };
}
