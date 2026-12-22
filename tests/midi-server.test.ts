import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { validateStudioState } from "../src/audio/studioState.ts";
import { buildProjectMix, MediaOwnershipError, type MixPolicy } from "../src/audio/projectMix.ts";
import { runRender } from "../src/audio/renderWorker.ts";

const policy: MixPolicy = { memberIds: new Set(["alice"]), allowedAiTrackIds: new Set() };
const midi = { instrument: "keys", bpm: 120, steps: 16, notes: [{ pitch: 69, step: 0, length: 4, velocity: 100 }] };
const src = "midi:" + randomUUID();
const clip = { id: "a", src, midi, startTime: 0.25, sourceOffsetSec: 0, durationSec: 1 };
const save = (clips: any[]) => validateStudioState({ tracks: [{ id: "t", clips }] }, policy);

test("embedded MIDI is accepted without any media grant, and stored with its pattern", () => {
  const r: any = save([clip]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state.tracks[0].clips[0].midi, midi);
  assert.equal(r.state.tracks[0].clips[0].src, src);
});

test("unbound MIDI, source collisions, bad geometry and over-budget projects are rejected", () => {
  const bad = (clips: any[]) => assert.deepEqual(save(clips), { ok: false, error: "invalid_mix" });
  bad([{ ...clip, midi: undefined }]);                                          // midi: source without a pattern
  bad([{ ...clip, src: "uploads/alice/x.wav" }]);                                // pattern on an audio source
  bad([clip, { ...clip, id: "b", midi: { ...midi, instrument: "pad" } }]);       // same id, different pattern
  bad([{ ...clip, durationSec: 3 }]);                                            // trim beyond the 2 s pattern
  bad([{ ...clip, durationSec: undefined }]);                                    // MIDI clip needs an explicit length
  bad([{ ...clip, midi: { ...midi, notes: [{ pitch: 20, step: 0, length: 1, velocity: 90 }] } }]);   // pitch out of range
  bad([{ ...clip, midi: { ...midi, notes: [midi.notes[0], midi.notes[0]] } }]);  // duplicate note
  bad([{ ...clip, midi: { ...midi, notes: [{ pitch: 60, step: 15, length: 4, velocity: 90 }] } }]);   // runs past the pattern
  // 13 x 24 s of pad notes > 240 note-seconds of synthesis work
  bad(Array.from({ length: 13 }, (_, i) => ({ id: "c" + i, src: "midi:" + randomUUID(), startTime: 0, durationSec: 24,
    midi: { instrument: "pad", bpm: 40, steps: 64, notes: [{ pitch: 60, step: 0, length: 64, velocity: 100 }] } })));
});

test("the render mix re-validates MIDI (defence in depth) and still enforces audio ownership", () => {
  const mix = buildProjectMix({ tracks: [{ id: "t", clips: [clip] }] }, policy);
  assert.deepEqual(mix.tracks[0]!.clips[0]!.midi, midi);
  assert.throws(() => buildProjectMix({ tracks: [{ id: "t", clips: [{ ...clip, midi: { ...midi, bpm: 5 } }] }] }, policy), MediaOwnershipError);
  assert.throws(() => buildProjectMix({ tracks: [{ id: "t", clips: [{ ...clip, midi: undefined }] }] }, policy), MediaOwnershipError);
  assert.throws(() => buildProjectMix({ tracks: [{ id: "t", clips: [{ id: "x", src: "uploads/mallory/a.wav", startTime: 0 }] }] }, policy), MediaOwnershipError);
});

test("real worker: embedded MIDI is synthesised locally (no storage fetch) and rendered to a real stereo WAV", async (t) => {
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { return t.skip("ffmpeg unavailable"); }
  let pcm: Buffer | undefined;
  const result = await runRender("p1", "midi-test", {
    loadProjectMix: async () => buildProjectMix({ tracks: [{ id: "t", clips: [clip] }], masterGainDb: 0 }, policy),
    storage: {
      fetchToLocal: async () => { throw new Error("MIDI must not be fetched from storage"); },
      upload: async (path: string, key: string) => {
        pcm = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-f", "s16le", "-acodec", "pcm_s16le", "-"], { maxBuffer: 1 << 24 });
        assert.equal((await readFile(path)).toString("ascii", 0, 4), "RIFF");
        return key;
      },
    },
  });
  assert.ok(result.bytes > 1000);
  const b = pcm!;
  assert.ok(Math.abs(b.length / 4 / 48000 - 1.25) < 0.03, "0.25 s offset + 1 s clip");
  let nonzero = 0;
  for (let i = 0; i < b.length; i += 4) {
    const l = b.readInt16LE(i), r = b.readInt16LE(i + 2);
    assert.equal(l, r);                                   // mono source duplicated to both channels
    if (i < 0.245 * 48000 * 4) assert.equal(l, 0);        // silence before the clip starts
    if (l !== 0) nonzero++;
  }
  assert.ok(nonzero > 5000, "audible output");
});
