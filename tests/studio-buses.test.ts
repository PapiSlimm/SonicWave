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
import { defaultEffects, StereoDSP, assertDSPBudget } from "../studio/dsp.js";
import { stageRoutes } from "../studio/routing.js";
import { runRender } from "../src/audio/renderWorker.ts";

const policy: MixPolicy = { memberIds: new Set(["alice"]), allowedAiTrackIds: new Set() };
const clip = (id: string) => ({ id, src: "uploads/alice/a.wav", startTime: 0, sourceOffsetSec: 0, durationSec: 1 });
const base = (extra: any = {}, trackExtra: any = {}) => ({ name: "Mix", bpm: 120, tracks: [{ id: "t1", ...trackExtra, clips: [clip("c1")] }], ...extra });
const fg = (p: ReturnType<typeof buildMixArgs>) => p.args[p.args.indexOf("-filter_complex") + 1]!;
const run = (args: string[]) => new Promise<Buffer>((res, rej) => {
  const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] }); const out: Buffer[] = []; let err = "";
  p.stdout.on("data", (d) => out.push(d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (c) => (c === 0 ? res(Buffer.concat(out)) : rej(new Error(err.slice(-500)))));
});

test("server schema accepts a valid bus graph and rejects cycles, unknown buses, bad ids; buses + effects are accepted", () => {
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
  const saved: any = validateStudioState(withFx, policy);
  assert.equal(saved.ok, true); assert.equal(saved.state.tracks[0].busId, "a"); assert.equal(saved.state.tracks[0].effects.eq.enabled, true);
  assert.equal(validateStudioState({ ...withFx, buses: [{ id: "a", targetBusId: "a" }] }, policy).ok, false); // routing still enforced with effects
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

test("backup validation: routing is checked and buses+effects round-trip", () => {
  const st = (extra: any) => ({ name: "x", bpm: 120, masterGainDb: -3, sampleRate: 48000, tracks: [{ id: "t", name: "T", gainDb: 0, pan: 0, muted: false, solo: false, clips: [], ...extra.track }], ...extra.top });
  validateBackupState(st({ top: { buses: [{ id: "a", name: "A", gainDb: 0, muted: false }] }, track: { busId: "a" } }));
  const both = validateBackupState(st({ top: { buses: [{ id: "a", name: "A", gainDb: -3, muted: false }] }, track: { busId: "a", effects: defaultEffects() } }));
  assert.equal(both.buses[0].gainDb, -3); assert.equal(both.tracks[0].busId, "a"); assert.ok(both.tracks[0].effects);
  assert.throws(() => validateBackupState(st({ top: { buses: [{ id: "a", name: "A", gainDb: 0, muted: false, targetBusId: "a" }] } })), /routing/i);
  assert.throws(() => validateBackupState(st({ top: {}, track: { busId: "a" } })), /routing/i);
});

test("stageRoutes: gains multiply, mute silences, effect buses become stages in feed order, bad routing is refused", () => {
  const buses: any[] = [{ id: "a", gainDb: -6 }, { id: "b", gainDb: -6, targetBusId: "a" }, { id: "m", muted: true }, { id: "n", gainDb: 12, targetBusId: "m" }];
  const plain = stageRoutes(buses);
  assert.deepEqual(plain.stages, ["master"]); assert.deepEqual(plain.into(undefined), { stage: "master", gain: 1 });
  assert.ok(Math.abs(plain.into("b").gain - 10 ** (-12 / 20)) < 1e-12); assert.equal(plain.into("n").gain, 0);
  const fx = stageRoutes([{ id: "top", gainDb: 3 }, { id: "mid", gainDb: -6, targetBusId: "top" }, { id: "low", targetBusId: "mid" }], [], (x) => x.id !== "mid");
  assert.deepEqual(fx.stages, ["low", "top", "master"]); assert.deepEqual(fx.into("top"), { stage: "top", gain: 1 });
  assert.equal(fx.into("mid").stage, "top"); assert.ok(Math.abs(fx.after("low").gain - 10 ** (-6 / 20)) < 1e-12); assert.deepEqual(fx.after("top"), { stage: "master", gain: 1 });
  assert.throws(() => stageRoutes([{ id: "a", targetBusId: "b" }, { id: "b", targetBusId: "a" }]), /cycle/i);
  assert.throws(() => stageRoutes([], [{ id: "t", busId: "ghost" }]), /unknown bus/i);
});

test("cloud render: buses + effects + automation + mastering equal the bus-by-bus reference mix", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "busfx-"));
  try {
    const rate = 48000, n = 12000, src = path.join(dir, "s.wav");
    await run(["-f", "lavfi", "-i", "aevalsrc=0.3*sin(2*PI*440*t)|0.2*sin(2*PI*550*t):d=0.25:s=48000", "-c:a", "pcm_f32le", "-y", src]);
    const pcm = await run(["-i", src, "-f", "f32le", "-"]);
    const fx = defaultEffects(); Object.assign(fx.eq, { enabled: true, midHz: 440, midDb: 5 }); Object.assign(fx.delay, { enabled: true, timeMs: 100, mix: 0.4, feedback: 0.2 });
    const master = defaultEffects(true); master.limiter.ceilingDb = -6;
    const automation = { gainDb: [{ time: 0, value: -6 }, { time: 0.25, value: 0 }] };
    const clips = (id: string) => [{ id, src: "uploads/alice/s.wav", startTime: 0, sourceOffsetSec: 0, durationSec: 0.25 }];
    const project = { sampleRate: rate, masterGainDb: 2, masterEffects: master,
      buses: [{ id: "drums", gainDb: 4 }, { id: "kick", gainDb: -9, targetBusId: "drums" }, { id: "off", muted: true }],
      tracks: [{ id: "a", busId: "kick", effects: fx, automation, clips: clips("1") }, { id: "b", busId: "drums", gainDb: -3, pan: 0.3, clips: clips("2") },
        { id: "c", busId: "off", clips: clips("3") }, { id: "d", gainDb: -10, clips: clips("4") }] };
    const checked: any = validateStudioState(project, policy); assert.equal(checked.ok, true);
    let got: Buffer | undefined;
    await runRender("p", "busfx", { loadProjectMix: async () => buildProjectMix(checked.state, policy),
      storage: { fetchToLocal: async () => src, upload: async (f: string, key: string) => { got = await run(["-i", f, "-f", "f32le", "-"]); return key; } } } as any);
    // Reference: sum each bus explicitly, then feed it to its parent.
    const frames = Math.ceil((0.25 + 4) * rate), L = new Float32Array(frames), R = new Float32Array(frames);
    for (let i = 0; i < n; i++) { L[i] = pcm.readFloatLE(i * 8); R[i] = pcm.readFloatLE(i * 8 + 4); }
    const one = (o: any) => { const l = new Float32Array(frames), r = new Float32Array(frames); new StereoDSP({ sampleRate: rate, ...o }).process(L, R, l, r); return [l, r] as const; };
    const a = one({ effects: fx, automation }), b = one({ gainDb: -3, pan: 0.3 }), d = one({ gainDb: -10 });
    const sum = [0, 1].map((ch) => Float32Array.from({ length: frames }, (_, i) => { const kick = a[ch]![i]! * 10 ** (-9 / 20); const drums = (kick + b[ch]![i]!) * 10 ** (4 / 20); return drums + d[ch]![i]!; }));
    const oL = new Float32Array(frames), oR = new Float32Array(frames);
    new StereoDSP({ sampleRate: rate, effects: master, gainDb: 2, master: true }).process(sum[0]!, sum[1]!, oL, oR);
    assert.equal(got!.length, frames * 8);
    let max = 0, peak = 0; for (let i = 0; i < frames; i++) { max = Math.max(max, Math.abs(got!.readFloatLE(i * 8) - oL[i]!), Math.abs(got!.readFloatLE(i * 8 + 4) - oR[i]!)); peak = Math.max(peak, Math.abs(oL[i]!)); }
    assert.ok(peak > 0.05, "reference is audible"); assert.ok(max < 2e-5, "max error " + max);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("bus racks: saved, backed up and bounded; bad ones are refused", () => {
  const fx = defaultEffects(); fx.compressor.enabled = true;
  const automation = { gainDb: [{ time: 0, value: -12 }, { time: 1, value: 0 }] };
  const saved: any = validateStudioState(base({ buses: [{ id: "a", effects: fx, automation }] }, { busId: "a" }), policy);
  assert.equal(saved.ok, true); assert.equal(saved.state.buses[0].effects.compressor.enabled, true); assert.equal(saved.state.buses[0].automation.gainDb.length, 2);
  assert.equal(buildProjectMix(saved.state, policy).buses![0]!.effects!.compressor.enabled, true);
  assert.equal(validateStudioState(base({ buses: [{ id: "a", effects: { delay: { feedback: 5 } } }] }), policy).ok, false);
  assert.equal(validateStudioState(base({ buses: Array.from({ length: 9 }, (_, i) => ({ id: "b" + i, effects: fx })) }), policy).ok, false, "at most 8 buses with effects");
  assert.equal(validateStudioState(base({ buses: Array.from({ length: 20 }, (_, i) => ({ id: "b" + i })) }), policy).ok, true, "plain buses are not limited by it");
  assert.throws(() => assertDSPBudget({ tracks: [{ clips: [{}] }], buses: [{ id: "a", effects: fx }] } as any, 181), /budget/);
  const st = normalize({ name: "x", bpm: 120, masterGainDb: 0, tracks: [{ id: "t", busId: "a", clips: [] }], buses: [{ id: "a", name: "A", gainDb: 0, muted: false, effects: fx, automation }] });
  assert.equal(validateBackupState(st).buses[0].effects.compressor.enabled, true);
  assert.throws(() => validateBackupState({ ...st, buses: [{ ...st.buses[0], effects: { nope: {} } }] }));
});

test("cloud render: a shared bus compressor, bus reverb and bus automation match a bus-by-bus reference", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "busrack-"));
  try {
    const rate = 48000, n = 24000, src = path.join(dir, "s.wav");
    await run(["-f", "lavfi", "-i", "aevalsrc=0.4*sin(2*PI*110*t)|0.3*sin(2*PI*170*t):d=0.5:s=48000", "-c:a", "pcm_f32le", "-y", src]);
    const pcm = await run(["-i", src, "-f", "f32le", "-"]);
    const comp = defaultEffects(); Object.assign(comp.compressor, { enabled: true, thresholdDb: -24, ratio: 8 });
    const verb = defaultEffects(); Object.assign(verb.reverb, { enabled: true, mix: 0.3, decaySec: 0.6 });
    const automation = { gainDb: [{ time: 0, value: -9 }, { time: 0.5, value: 0 }] };
    const clips = (id: string) => [{ id, src: "uploads/alice/s.wav", startTime: 0, sourceOffsetSec: 0, durationSec: 0.5 }];
    const project = { sampleRate: rate, masterGainDb: -3, buses: [{ id: "all", gainDb: -2, effects: verb, automation }, { id: "trim", gainDb: -4, targetBusId: "all" }, { id: "drums", gainDb: 3, targetBusId: "trim", effects: comp }, { id: "off", muted: true, effects: comp }],
      tracks: [{ id: "k", busId: "drums", clips: clips("1") }, { id: "s", busId: "drums", gainDb: -2, clips: clips("2") }, { id: "p", busId: "trim", gainDb: -8, clips: clips("3") }, { id: "x", busId: "off", clips: clips("4") }, { id: "v", gainDb: -12, clips: clips("5") }] };
    const checked: any = validateStudioState(project, policy); assert.equal(checked.ok, true);
    let got: Buffer | undefined, left: string[] = [];
    await runRender("p", "busrack", { loadProjectMix: async () => buildProjectMix(checked.state, policy),
      storage: { fetchToLocal: async () => src, upload: async (f: string, key: string) => { left = await fs.readdir(path.dirname(f)); got = await run(["-i", f, "-f", "f32le", "-"]); return key; } } } as any);
    const frames = Math.ceil(4.5 * rate); type S = [Float32Array, Float32Array]; const zero = (): S => [new Float32Array(frames), new Float32Array(frames)];
    const dry = zero(); for (let i = 0; i < n; i++) { dry[0][i] = pcm.readFloatLE(i * 8); dry[1][i] = pcm.readFloatLE(i * 8 + 4); }
    const dsp = (x: S, o: any): S => { const y = zero(); new StereoDSP({ sampleRate: rate, ...o }).process(x[0], x[1], y[0], y[1]); return y; };
    const add = (...xs: [S, number][]): S => { const y = zero(); for (const [x, g] of xs) for (const c of [0, 1] as const) for (let i = 0; i < frames; i++) y[c][i]! += x[c][i]! * g; return y; };
    const drums = dsp(add([dsp(dry, {}), 1], [dsp(dry, { gainDb: -2 }), 1]), { effects: comp, gainDb: 3 });
    const all = dsp(add([drums, 10 ** (-4 / 20)], [dsp(dry, { gainDb: -8 }), 10 ** (-4 / 20)]), { effects: verb, automation, gainDb: -2 });
    const want = dsp(add([all, 1], [dsp(dry, { gainDb: -12 }), 1]), { gainDb: -3, master: true });
    assert.equal(got!.length, frames * 8); let max = 0, peak = 0, tail = 0;
    for (let i = 0; i < frames; i++) for (const c of [0, 1] as const) { max = Math.max(max, Math.abs(got!.readFloatLE(i * 8 + c * 4) - want[c][i]!)); peak = Math.max(peak, Math.abs(want[c][i]!)); if (i > n) tail += Math.abs(want[c][i]!); }
    assert.ok(peak > 0.05 && tail > 1, "audible with a reverb tail"); assert.ok(max < 2e-5, "max error " + max);
    assert.deepEqual(left.filter((f) => f.startsWith("dsp-") && f !== "dsp-sum-2.f32le"), [], "bus work files are removed");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
