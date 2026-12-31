// Waveform peak pyramid (SonicWave DAW spec, Module 2 "Mipmap Pyramid").
//
// Built once per decoded buffer in O(n): tier 0 holds the exact min/max of every
// 64 samples across ALL channels, and each coarser tier is the exact min/max of 8
// buckets of the tier below (64, 512, 4096, 32768 samples per bucket).
// Drawing a column then reads at most ~9 buckets instead of scanning raw audio,
// and a transient can never be skipped (the legacy drawer sampled <=30 points
// per pixel column and only channel 0).
export const TIER_SIZES = Object.freeze([64, 512, 4096, 32768]);
const FANOUT = 8;

/** @param {Float32Array[]} channels equal-length PCM channels */
export function buildPeakPyramid(channels) {
  const chans = channels.filter((c) => c && c.length);
  const length = chans.length ? Math.min(...chans.map((c) => c.length)) : 0;
  const tiers = [];
  if (!length) return { length: 0, tiers };
  const first = new Float32Array(Math.ceil(length / TIER_SIZES[0]) * 2);
  for (let b = 0; b < first.length / 2; b++) {
    const from = b * TIER_SIZES[0], to = Math.min(length, from + TIER_SIZES[0]);
    let lo = Infinity, hi = -Infinity;
    for (const data of chans) for (let i = from; i < to; i++) { const v = data[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    // Non-finite samples must not poison the whole pyramid (they are drawn as silence).
    first[b * 2] = Number.isFinite(lo) ? lo : 0;
    first[b * 2 + 1] = Number.isFinite(hi) ? hi : 0;
  }
  tiers.push({ samplesPerBucket: TIER_SIZES[0], peaks: first });
  for (let t = 1; t < TIER_SIZES.length; t++) {
    const below = tiers[t - 1].peaks, count = Math.ceil(below.length / 2 / FANOUT), peaks = new Float32Array(count * 2);
    for (let b = 0; b < count; b++) {
      let lo = Infinity, hi = -Infinity;
      for (let k = b * FANOUT; k < Math.min(below.length / 2, (b + 1) * FANOUT); k++) {
        if (below[k * 2] < lo) lo = below[k * 2];
        if (below[k * 2 + 1] > hi) hi = below[k * 2 + 1];
      }
      peaks[b * 2] = lo; peaks[b * 2 + 1] = hi;
    }
    tiers.push({ samplesPerBucket: TIER_SIZES[t], peaks });
  }
  return { length, tiers };
}

/** Coarsest tier whose bucket is no wider than one pixel; null = zoomed in past tier 0 (read raw samples). */
export function selectTier(pyramid, samplesPerPixel) {
  let chosen = null;
  for (const tier of pyramid.tiers) if (tier.samplesPerBucket <= samplesPerPixel) chosen = tier;
  return chosen;
}

/**
 * Min/max per pixel column for `len` samples starting at `start`, drawn `width` columns wide.
 * Conservative by construction: a column's range always contains every sample inside it.
 * @param {{length:number,tiers:object[]}} pyramid
 * @param {Float32Array[]} channels raw PCM (only read when zoomed in past tier 0)
 * @returns {{peaks: Float32Array, reads: number}} peaks = [min0,max0,min1,max1,...]
 */
export function columnPeaks(pyramid, channels, start, len, width) {
  const out = new Float32Array(Math.max(0, width) * 2);
  let reads = 0;
  if (!(width > 0) || !(len > 0) || !pyramid.length) return { peaks: out, reads };
  const total = pyramid.length, spp = len / width, tier = selectTier(pyramid, spp);
  for (let x = 0; x < width; x++) {
    const from = Math.max(0, Math.min(total, start + Math.floor(x * spp)));
    const to = Math.max(from + 1, Math.min(total, start + Math.max(Math.floor((x + 1) * spp), Math.floor(x * spp) + 1)));
    let lo = Infinity, hi = -Infinity;
    if (tier) {
      const size = tier.samplesPerBucket, last = tier.peaks.length / 2 - 1;
      const b0 = Math.min(last, Math.floor(from / size)), b1 = Math.min(last, Math.floor((Math.max(from, to - 1)) / size));
      for (let b = b0; b <= b1; b++) { reads++; if (tier.peaks[b * 2] < lo) lo = tier.peaks[b * 2]; if (tier.peaks[b * 2 + 1] > hi) hi = tier.peaks[b * 2 + 1]; }
    } else {
      for (const data of channels) for (let i = from; i < to && i < data.length; i++) { reads++; const v = data[i]; if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
    }
    out[x * 2] = Number.isFinite(lo) ? lo : 0;
    out[x * 2 + 1] = Number.isFinite(hi) ? hi : 0;
  }
  return { peaks: out, reads };
}

const cache = new WeakMap();
/** Pyramid for a decoded AudioBuffer (built lazily, cached for the buffer's lifetime). */
export function pyramidFor(buffer) {
  let entry = cache.get(buffer);
  if (!entry) {
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    entry = { channels, pyramid: buildPeakPyramid(channels) };
    cache.set(buffer, entry);
  }
  return entry;
}
