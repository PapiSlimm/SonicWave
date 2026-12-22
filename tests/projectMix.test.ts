import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyClipSource, buildProjectMix, referencedAiTrackIds, MediaOwnershipError, type MixPolicy,
} from "../src/audio/projectMix.ts";

const AI1 = "11111111-1111-4111-8111-111111111111";
const AI2 = "22222222-2222-4222-8222-222222222222";
const policy: MixPolicy = {
  memberIds: new Set(["alice", "bob"]),
  allowedAiTrackIds: new Set([AI1]),
};

test("a member's upload (bare key) is allowed and canonicalised", () => {
  assert.deepEqual(classifyClipSource("uploads/alice/abc-kick.wav", policy), { kind: "upload", key: "uploads/alice/abc-kick.wav" });
});

test("a presigned/CDN URL is reduced to the canonical key — the URL itself is never fetched", () => {
  const r = classifyClipSource("https://evil.example.com/my-bucket/uploads/bob/x.wav?X-Amz-Signature=zzz", policy);
  assert.deepEqual(r, { kind: "upload", key: "uploads/bob/x.wav" });
});

test("ANOTHER user's upload is rejected (the P0)", () => {
  assert.equal(classifyClipSource("uploads/mallory/secret-demo.wav", policy), null);
  assert.equal(classifyClipSource("https://cdn.example.com/uploads/mallory/secret-demo.wav", policy), null);
});

test("legacy un-prefixed uploads and non-upload keys are rejected", () => {
  assert.equal(classifyClipSource("uploads/3f2a-secret.wav", policy), null);
  assert.equal(classifyClipSource("exports/some-project/master.wav", policy), null);
  assert.equal(classifyClipSource("/etc/passwd", policy), null);
  assert.equal(classifyClipSource("file:///etc/passwd", policy), null);
});

test("path traversal and control characters are rejected", () => {
  assert.equal(classifyClipSource("uploads/alice/../mallory/x.wav", policy), null);
  assert.equal(classifyClipSource("uploads/alice\\..\\x.wav", policy), null);
  assert.equal(classifyClipSource("uploads/alice/x.wav\u0000.mp3", policy), null);
  assert.equal(classifyClipSource("", policy), null);
  assert.equal(classifyClipSource(42 as any, policy), null);
});

test("AI track: allowed only if the id is in the project's allowed set", () => {
  assert.deepEqual(classifyClipSource(`/api/ai/audio/${AI1}`, policy), { kind: "ai", id: AI1 });
  assert.equal(classifyClipSource(`/api/ai/audio/${AI2}`, policy), null);
  assert.equal(classifyClipSource(`/api/ai/audio/${AI1}/../${AI2}`, policy), null);
});

test("buildProjectMix normalises BOTH clip dialects to the render schema", () => {
  const mix = buildProjectMix({
    tracks: [
      { id: "t1", gainDb: -3, clips: [{ id: "c1", src: "uploads/alice/a.wav", startTime: 2.5 }] },
      // what the AI generator writes: linear volume, startMs, relative AI url
      { id: `ai_${AI1}`, volume: 0.5, clips: [{ id: "c2", src: `/api/ai/audio/${AI1}`, startMs: 1500 }] },
    ],
  }, policy);
  assert.equal(mix.tracks[0]!.clips[0]!.startTime, 2.5);
  assert.equal(mix.tracks[1]!.clips[0]!.startTime, 1.5);            // ms -> s
  assert.equal(mix.tracks[1]!.clips[0]!.src, `ai:${AI1}`);
  assert.ok(Math.abs(mix.tracks[1]!.gainDb! - -6.02) < 0.05);        // 0.5 linear ≈ -6 dB
});

test("one foreign clip fails the whole render (no silent partial export)", () => {
  assert.throws(
    () => buildProjectMix({ tracks: [
      { id: "t1", clips: [{ id: "ok", src: "uploads/alice/a.wav", startTime: 0 }] },
      { id: "t2", clips: [{ id: "bad", src: "uploads/mallory/steal.wav", startTime: 0 }] },
    ] }, policy),
    MediaOwnershipError,
  );
});

test("numbers are clamped; bogus sample rates fall back (no filtergraph abuse)", () => {
  const mix = buildProjectMix({
    sampleRate: 12345, masterGainDb: 999,
    tracks: [{ id: "t", gainDb: 1e9, clips: [{ id: "c", src: "uploads/alice/a.wav", startTime: -50 }] }],
  }, policy);
  assert.equal(mix.sampleRate, 48000);
  assert.equal(mix.masterGainDb, 12);
  assert.equal(mix.tracks[0]!.gainDb, 24);
  assert.equal(mix.tracks[0]!.clips[0]!.startTime, 0);
});

test("referencedAiTrackIds finds every AI track once", () => {
  const ids = referencedAiTrackIds({ tracks: [
    { clips: [{ src: `/api/ai/audio/${AI1}` }, { src: `/api/ai/audio/${AI1}` }] },
    { clips: [{ src: `/api/ai/audio/${AI2}` }, { src: "uploads/alice/a.wav" }] },
  ] });
  assert.deepEqual(ids.sort(), [AI1, AI2]);
});
