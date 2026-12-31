import test from 'node:test';
import assert from 'node:assert/strict';
import { projectStats, maxConcurrent, bufferPeak } from '../studio/stats.js';
import { blank, newTrack } from '../studio/model.js';

const buf = (peak, seconds = 4, rate = 48000) => { const d = new Float32Array(seconds * rate); d[10] = peak; d[11] = -peak / 2; return { duration: seconds, numberOfChannels: 1, getChannelData: () => d }; };
const clip = (src, startTime, durationSec) => ({ id: 'c' + Math.random(), src, name: src, startTime, durationSec });

test('maxConcurrent counts overlap and treats touching clips as separate', () => {
  assert.equal(maxConcurrent([[0, 2], [1, 3], [2.5, 4]]), 2);
  assert.equal(maxConcurrent([[0, 1], [1, 2]]), 1);
  assert.equal(maxConcurrent([[0, 5], [0, 5], [0, 5]]), 3);
  assert.equal(maxConcurrent([[NaN, 1], [1, Infinity], [3, 3]]), 0);
  assert.equal(maxConcurrent([]), 0);
});

test('bufferPeak finds the absolute maximum and caches per buffer', () => {
  const b = buf(0.8); assert.ok(Math.abs(bufferPeak(b) - 0.8) < 1e-6);
  let reads = 0; const c = { numberOfChannels: 1, getChannelData: () => { reads++; return new Float32Array([0.2, -0.9]); } };
  assert.ok(Math.abs(bufferPeak(c) - 0.9) < 1e-6); bufferPeak(c); assert.equal(reads, 1);
  assert.equal(bufferPeak(null), null);
});

test('projectStats summarises a session and flags hot tracks and clipping risk', () => {
  const a = { ...newTrack('Drums'), gainDb: 6 }, b = newTrack('Bass'), c = { ...newTrack('Muted'), muted: true }, d = newTrack('Empty');
  a.clips.push(clip('k', 0, 4), clip('k', 2, 2)); b.clips.push(clip('s', 1, 3)); c.clips.push(clip('k', 0, 1));
  const s = { ...blank('t'), bpm: 120, tracks: [a, b, c, d] };
  const st = projectStats(s, new Map([['k', buf(0.9)], ['s', buf(0.5)]]));
  assert.equal(st.tracks, 4); assert.equal(st.clips, 4); assert.equal(st.midiClips, 0); assert.equal(st.sources, 2);
  assert.equal(st.lengthSec, 4); assert.equal(st.bars, 2); assert.equal(st.maxConcurrentClips, 3);
  assert.ok(st.perTrack[0].hot, '0.9 at +6 dB is above full scale');
  assert.ok(Math.abs(st.perTrack[0].peakDb - (20 * Math.log10(0.9) + 6)) < 0.01);
  assert.ok(st.perTrack[3].empty && st.perTrack[3].peakDb === null);
  assert.ok(st.mayClip);
  assert.equal(st.wavBytes16, 4 * 48000 * 4);
});

test('projectStats tolerates missing audio, MIDI clips, empty and malformed sessions', () => {
  const t = newTrack('M'); t.clips.push({ id: 'm', src: 'midi:x', name: 'p', startTime: 1, midi: { steps: [], instrument: 'x' } }, clip('gone', 0, 2));
  const st = projectStats({ ...blank(), tracks: [t] }, new Map());
  assert.equal(st.midiClips, 1); assert.equal(st.missingAudio, 1); assert.ok(st.perTrack[0].unknownPeak);
  assert.doesNotThrow(() => projectStats(blank()));
  assert.equal(projectStats(blank()).lengthSec, 0);
  assert.doesNotThrow(() => projectStats({ ...blank(), bpm: 0, tracks: [{ id: 'x', name: 'x', gainDb: 0, clips: [clip('k', NaN, 1)] }] }, new Map([['k', buf(0.1)]])));
});
