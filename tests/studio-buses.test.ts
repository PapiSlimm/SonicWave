import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMixArgs } from "../src/audio/renderCommand.ts";
import { validateStudioState } from "../src/audio/studioState.ts";
import { buildProjectMix, type MixPolicy } from "../src/audio/projectMix.ts";
// @ts-ignore plain ES module shared with the studio
import { normalize, blank, newTrack, addBus, updateBus, removeBus, setTrackBus } from "../studio/model.js";
// @ts-ignore
import { validateBackupState } from "../studio/backup.js";

const policy: MixPolicy = { memberIds: new Set(["alice"]), allowedAiTrackIds: new Set() };
const clip = (id: string) => ({ id, src: "uploads/alice/a.wav", startTime: 0, sourceOffsetSec: 0, durationSec: 1 });
const base = (extra: any = {}, trackExtra: any = {}) => ({ name: "Mix", bpm: 120, tracks: [{ id: "t1", ...trackExtra, clips: [clip("c1")] }], ...extra });
const fg = (p: ReturnType<typeof buildMixArgs>) => p.args[p.args.indexOf("-filter_complex") + 1]!;
const run = (args: string[]) => new Promise<Buffer>((res, rej) => {
  const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] }); const out: Buffer[] = []; let err = "";
  p.stdout.on("data", (d) => out.push(d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (c) => (c === 0 ? res(Buffer.concat(out)) : rej(new Error(err.slice(-500)))));
});

test("server schema accepts a valid bus graph and rejects cycles, unknown buses, bad ids and DSP combos", () => {
  const good = base({ buses: [{ id: "drums" }, { id: "kick", targetBusId: "drums" }] }, { busId: "kick" });
  assert.equal(validateStudioState(good, policy).ok, true);
  assert.equal(validateStudioState(base({ buses: [{ id: "a", targetBusId: "b" }, { id: "b", targetBusId: "a" }] }), policy).ok, false);
  assert.equal(validateStudioState(base({ buses: [{ id: "a" }] }, { busId: "ghost" }), policy).ok, false);
  assert.equal(validateStudioState(base({}, { busId: "x" }), policy).ok, false);          // busId with no buses
  assert.equal(validateStudioState(base({ buses: [{ id: "master" }] }), policy).ok, false);
  assert.equal(validateStudioState(base({ buses: [{ id: "a b" }] }), policy).ok, false);
  assert.equal(validateStudioState(base({ buses: Array.from({ length: 33 }, (_, i) => ({ id: "b" + i })) }), policy).ok, false);
  const fx = { eq: { enabled: true, midHz: 1000, midDb: 6, midQ: 1 } };
  const withFx = base({ buses: [{ id: "a" }] }, { busId: "a", effects: fx });
  assert.equal(validateStudioState(withFx, policy).ok, false);
});

test("buildProjectMix carries buses/busId and the filtergraph routes leaves-first", () => {
  const state: any = { name: "m", tracks: [
    { id: "t1", busId: "kick", clips: [clip("c1")] }, { id: "t2", busId: "drums", clips: [clip("c2")] }, { id: "t3", clips: [clip("c3")] },
  ], buses: [{ id: "drums", gainDb: -6 }, { id: "kick", gainDb: 3, targetBusId: "drums" }] };
  const mix = buildProjectMix(state, policy);
  assert.equal(mix.buses?.length, 2); assert.equal(mix.tracks[0]!.busId, "kick");
  const g = fg(buildMixArgs(mix, "/tmp/o.wav"));
  const kick = g.indexOf("volume=3dB[bus_kick"), drums = g.indexOf("volume=-6dB[bus_drums");
  assert.ok(kick > 0 && drums > kick, "kick bus is built before the drums bus that consumes it");
  assert.match(g, /amix=inputs=2:normalize=0,volume=-6dB/);   // drums = t2 + kick bus
});

test("invalid routing fails closed in the render builder", () => {
  const mix: any = { tracks: [{ id: "t", busId: "ghost", clips: [{ id: "c", src: "/a.wav", startTime: 0 }] }], buses: [] };
  assert.throws(() => buildMixArgs(mix, "/tmp/o.wav"), /unknown bus/i);
  const cyc: any = { tracks: [{ id: "t", clips: [{ id: "c", src: "/a.wav", startTime: 0 }] }], buses: [{ id: "a", targetBusId: "b" }, { id: "b", targetBusId: "a" }] };
  assert.throws(() => buildMixArgs(cyc, "/tmp/o.wav"), /cycle/i);
});

test("real ffmpeg: bus gain and mute are applied exactly (parity with the Web Audio graph)", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bus-"));
  try {
    const src = path.join(dir, "dc.wav");
    await run(["-f", "lavfi", "-i", "aevalsrc=0.2:d=1:s=48000:c=stereo", "-c:a", "pcm_s16le", "-y", src]);
    const peak = async (mix: any) => {
      const out = path.join(dir, `o${Math.random()}.wav`);
      await run(buildMixArgs(mix, out).args);
      const pcm = await run(["-i", out, "-f", "f32le", "-ac", "1", "-"]);
      let max = 0; for (let i = 0; i < pcm.length; i += 4) max = Math.max(max, Math.abs(pcm.readFloatLE(i))); return max;
    };
    const mk = (buses: any[], busId?: string) => ({ sampleRate: 48000, masterGainDb: 0, buses, tracks: [{ id: "t", ...(busId ? { busId } : {}), clips: [{ id: "c", src, startTime: 0, durationSec: 1 }] }] });
    const direct = await peak(mk([]));
    const half = await peak(mk([{ id: "b", gainDb: -6.0206 }], "b"));
    assert.ok(Math.abs(half / direct - 0.5) < 0.01, `bus -6 dB should halve level (${half}/${direct})`);
    const chain = await peak(mk([{ id: "a", gainDb: -6.0206 }, { id: "b", gainDb: -6.0206, targetBusId: "a" }], "b"));
    assert.ok(Math.abs(chain / direct - 0.25) < 0.01, "chained buses multiply");
    const muted = await peak(mk([{ id: "b", muted: true }], "b"));
    assert.ok(muted < 1e-4, "muted bus is silent");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("client model: normalize repairs hostile buses; edit helpers refuse loops and keep invariants", () => {
  const s = normalize({ tracks: [{ id: "t", busId: "ghost", clips: [] }], buses: [
    { id: "a", targetBusId: "b" }, { id: "b", targetBusId: "a" }, { id: "a" }, { id: "master" }, { id: "x y" }, null, 5, { id: "c", targetBusId: "nope", gainDb: 1e9 }] });
  assert.deepEqual(s.buses.map((b: any) => b.id), ["a", "b", "c"]);
  assert.ok(s.buses.every((b: any) => b.targetBusId === undefined), "cycle/unknown targets flattened");
  assert.equal(s.buses[2].gainDb, 18); assert.equal(s.tracks[0].busId, undefined);
  let st: any = normalize({ tracks: [{ id: "t", clips: [] }] });
  st = addBus(st, "Drums"); st = addBus(st, "Kick");
  const [d, k] = st.buses;
  st = updateBus(st, k.id, { targetBusId: d.id });
  assert.throws(() => updateBus(st, d.id, { targetBusId: k.id }), /loop/);
  assert.throws(() => updateBus(st, d.id, { targetBusId: d.id }), /itself/);
  st = setTrackBus(st, "t", k.id); assert.equal(st.tracks[0].busId, k.id);
  st = removeBus(st, k.id); assert.equal(st.tracks[0].busId, undefined); assert.equal(st.buses.length, 1);
  st = removeBus(st, d.id); assert.equal(st.buses, undefined);
  validateBackupState(normalize({ name: "x", masterGainDb: 0, tracks: [] }));
});

test("backup validation: routing is checked and buses+effects are refused", () => {
  const st = (extra: any) => ({ name: "x", bpm: 120, masterGainDb: -3, sampleRate: 48000, tracks: [{ id: "t", name: "T", gainDb: 0, pan: 0, muted: false, solo: false, clips: [], ...extra.track }], ...extra.top });
  validateBackupState(st({ top: { buses: [{ id: "a", name: "A", gainDb: 0, muted: false }] }, track: { busId: "a" } }));
  assert.throws(() => validateBackupState(st({ top: { buses: [{ id: "a", name: "A", gainDb: 0, muted: false, targetBusId: "a" }] } })), /routing/i);
  assert.throws(() => validateBackupState(st({ top: {}, track: { busId: "a" } })), /routing/i);
});
