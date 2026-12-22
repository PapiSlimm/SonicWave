import { test } from "node:test";
import assert from "node:assert/strict";
import { validateStudioState } from "../src/audio/studioState.ts";
import { buildProjectMix, type MixPolicy } from "../src/audio/projectMix.ts";

const AI = "11111111-2222-3333-4444-555555555555";
const policy: MixPolicy = { memberIds: new Set(["alice", "bob"]), allowedAiTrackIds: new Set([AI]) };
const ok = (clips: any[], extra: any = {}) => ({ name: "Mix", bpm: 120, tracks: [{ id: "t1", gainDb: 0, pan: 0, clips }], ...extra });
const clip = (src: string, id = "c1") => ({ id, src, startTime: 1, sourceOffsetSec: 0.5, durationSec: 2 });

test("valid studio state passes and keeps trim fields", () => {
  const r = validateStudioState(ok([clip("uploads/alice/a.wav")]), policy);
  assert.equal(r.ok, true);
  const c = (r as any).state.tracks[0].clips[0];
  assert.deepEqual([c.sourceOffsetSec, c.durationSec, c.startTime], [0.5, 2, 1]);
});

test("another user's upload, a stranger's AI track and junk sources are rejected", () => {
  for (const src of ["uploads/mallory/x.wav", "uploads/alice/../mallory/x.wav", "https://evil.example/a.wav", "/etc/passwd", "ai:abc",
    "/api/ai/audio/99999999-2222-3333-4444-555555555555"]) {
    const r = validateStudioState(ok([clip(src)]), policy);
    assert.deepEqual(r, { ok: false, error: "ungranted_media" }, src);
  }
});

test("member AI track is accepted and stored canonically; legacy URL clip is canonicalised", () => {
  const r: any = validateStudioState(ok([clip(`/api/ai/audio/${AI}`), clip("https://cdn.example.com/b/uploads/bob/x.wav", "c2")]), policy);
  assert.equal(r.ok, true);
  assert.equal(r.state.tracks[0].clips[0].src, `/api/ai/audio/${AI}`);
  assert.equal(r.state.tracks[0].clips[1].src, "uploads/bob/x.wav");
});

test("structure and limits are enforced", () => {
  const bad: any[] = [
    ok([clip("uploads/alice/a.wav"), clip("uploads/alice/a.wav")]),                                  // duplicate clip id
    { tracks: [{ id: "t", clips: [] }, { id: "t", clips: [] }] },                                    // duplicate track id
    ok([{ ...clip("uploads/alice/a.wav"), durationSec: 0 }]),                                        // duration too small
    ok([{ ...clip("uploads/alice/a.wav"), startTime: -1 }]),
    ok([{ ...clip("uploads/alice/a.wav"), sourceOffsetSec: Infinity }]),
    ok([clip("uploads/alice/a.wav")], { bpm: 500 }),
    ok([clip("uploads/alice/a.wav")], { name: "" }),
    { tracks: Array.from({ length: 65 }, (_, i) => ({ id: `t${i}`, clips: [] })) },                  // 65 tracks
    { tracks: [{ id: "t", pan: 2, clips: [] }] },                                                    // pan out of range
    { tracks: "nope" },
    { tracks: [{ id: "t", clips: Array.from({ length: 129 }, (_, i) => clip("uploads/alice/a.wav", `c${i}`)) }] },
  ];
  for (const [i, s] of bad.entries()) assert.deepEqual(validateStudioState(s, policy), { ok: false, error: "invalid_mix" }, `case ${i}`);
});

test("legacy startMs is converted; the render mix carries trim, solo and pan", () => {
  const r: any = validateStudioState({ tracks: [{ id: "t", solo: true, pan: -0.5, clips: [{ id: "c", src: "uploads/alice/a.wav", startMs: 1500, sourceOffsetSec: 1, durationSec: 3 }] }] }, policy);
  assert.equal(r.state.tracks[0].clips[0].startTime, 1.5);
  const mix = buildProjectMix(r.state, policy);
  const t = mix.tracks[0]!;
  assert.equal(t.solo, true);
  assert.equal(t.pan, -0.5);
  assert.deepEqual([t.clips[0]!.sourceOffsetSec, t.clips[0]!.durationSec, t.clips[0]!.startTime], [1, 3, 1.5]);
});
