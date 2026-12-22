import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMixArgs } from "../src/audio/renderCommand.ts";

const fg = (p: ReturnType<typeof buildMixArgs>) => p.args[p.args.indexOf("-filter_complex") + 1]!;
const run = (args: string[]) => new Promise<Buffer>((res, rej) => {
  const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  const out: Buffer[] = []; let err = "";
  p.stdout.on("data", (d) => out.push(d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (c) => (c === 0 ? res(Buffer.concat(out)) : rej(new Error(err.slice(-400)))));
});

test("trim, pan and solo reach the ffmpeg filtergraph", () => {
  const plan = buildMixArgs({ tracks: [
    { id: "a", pan: 0.5, clips: [{ id: "c1", src: "/a.wav", startTime: 1, sourceOffsetSec: 0.5, durationSec: 2 }] },
    { id: "b", solo: true, clips: [{ id: "c2", src: "/b.wav", startTime: 0 }] },
    { id: "c", solo: true, muted: true, clips: [{ id: "c3", src: "/c.wav", startTime: 0 }] },   // muted wins over solo
  ] }, "/tmp/o.wav");
  assert.deepEqual(plan.inputs, ["/b.wav"]);       // "a" silenced by b's solo, "c" muted
  const g = fg(plan);
  assert.ok(!g.includes("atrim"));                  // b has no trim
  const only = buildMixArgs({ tracks: [{ id: "a", pan: 0.5, clips: [{ id: "c1", src: "/a.wav", startTime: 1, sourceOffsetSec: 0.5, durationSec: 2 }] }] }, "/tmp/o.wav");
  const g2 = fg(only);
  assert.ok(g2.includes("atrim=start=0.5:duration=2"));
  assert.ok(g2.includes("pan=stereo|c0=0.5*c0|c1=1*c1"));
  assert.ok(g2.includes("adelay=1000:all=1"));
});

test("real ffmpeg render: trimmed clip has the trimmed length and a hard-right pan silences the left channel", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rstudio-"));
  try {
    const src = path.join(dir, "tone.wav"), out = path.join(dir, "out.wav");
    await run(["-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-ac", "2", "-c:a", "pcm_s16le", "-y", src]);
    const plan = buildMixArgs({ sampleRate: 48000, tracks: [
      { id: "t", pan: 1, clips: [{ id: "c", src, startTime: 0, sourceOffsetSec: 1, durationSec: 1.5 }] },
    ] }, out);
    await run(plan.args);
    const raw = await run(["-i", out, "-f", "s16le", "-ac", "2", "-ar", "48000", "-"]);
    const frames = raw.length / 4;
    assert.ok(Math.abs(frames / 48000 - 1.5) < 0.05, `expected ~1.5s, got ${(frames / 48000).toFixed(3)}s`);
    let l = 0, r = 0;
    for (let i = 0; i < frames; i++) { l += Math.abs(raw.readInt16LE(i * 4)); r += Math.abs(raw.readInt16LE(i * 4 + 2)); }
    assert.ok(r / frames > 500, "right channel should carry the tone");
    assert.ok(l / frames < 5, `left channel should be silent, mean |x| = ${(l / frames).toFixed(1)}`);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("real ffmpeg render: solo keeps only the soloed track", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg not installed");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rsolo-"));
  try {
    const a = path.join(dir, "a.wav"), b = path.join(dir, "b.wav"), out = path.join(dir, "o.wav");
    await run(["-f", "lavfi", "-i", "sine=frequency=300:duration=1", "-ac", "2", "-c:a", "pcm_s16le", "-y", a]);
    await run(["-f", "lavfi", "-i", "sine=frequency=900:duration=1", "-ac", "2", "-c:a", "pcm_s16le", "-y", b]);
    const both = buildMixArgs({ tracks: [{ id: "a", clips: [{ id: "1", src: a, startTime: 0 }] }, { id: "b", clips: [{ id: "2", src: b, startTime: 0 }] }] }, out);
    const solo = buildMixArgs({ tracks: [{ id: "a", clips: [{ id: "1", src: a, startTime: 0 }] }, { id: "b", solo: true, clips: [{ id: "2", src: b, startTime: 0 }] }] }, out);
    assert.equal(both.inputs.length, 2);
    assert.equal(solo.inputs.length, 1);
    await run(solo.args);
    assert.ok((await fs.stat(out)).size > 1000);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("limiter: latency flag only when the installed ffmpeg supports it (portable across ffmpeg 4.4 .. 6.x)", async () => {
  const { limiterLatencySupported } = await import("../src/audio/renderCommand.ts");
  const plan = buildMixArgs({ tracks: [{ id: "a", clips: [{ id: "1", src: "/a.wav", startTime: 0 }] }] }, "/tmp/o.wav");
  const f = fg(plan);
  assert.equal(/alimiter=limit=0\.98:level=0:latency=1/.test(f), limiterLatencySupported());
  assert.match(f, /alimiter=limit=0\.98:level=0/);
});
