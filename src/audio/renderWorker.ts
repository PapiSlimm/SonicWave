/**
 * BullMQ audio render worker — runs the real ffmpeg mix and uploads the result
 * to object storage. Replaces the original worker's setTimeout progress loop and
 * fabricated `/exports/...wav` URL.
 *
 * Storage and job runner are injected. `runRender` is the core; the BullMQ
 * `Worker` wiring at the bottom is thin.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildMixArgs, type ProjectMix } from "./renderCommand.ts";
import { usesDSP } from "../../studio/dsp.js";
import { renderDSP } from "./dspRender.ts";
import { analyzeRenderedWav, type RenderQuality } from "./quality.ts";
import { midiWav } from "../../studio/synth.js";
import { randomUUID } from "node:crypto";

export interface StoragePort {
  /** Fetch a stored asset to a local temp path (returns the local path). */
  fetchToLocal: (src: string) => Promise<string>;
  /** Upload a local file, return a durable, access-controlled URL/key. */
  upload: (localPath: string, key: string) => Promise<string>;
}

export interface RenderDeps {
  storage: StoragePort;
  loadProjectMix: (projectId: string, expectedVersion?: number) => Promise<ProjectMix>;
  onProgress?: (pct: number) => void | Promise<void>;
  ffmpegPath?: string; // default "ffmpeg"
}

export interface RenderResult {
  key: string;
  url: string;
  bytes: number;
  quality: RenderQuality | null;
}

function runFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr = (stderr + d.toString()).slice(-4096)));
    const timer = setTimeout(() => proc.kill("SIGKILL"), 10 * 60 * 1000);
    proc.once("close", () => clearTimeout(timer));
    proc.once("error", () => clearTimeout(timer));
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`)),
    );
  });
}

export async function runRender(
  projectId: string,
  jobId: string,
  deps: RenderDeps,
  expectedVersion?: number,
): Promise<RenderResult> {
  const ffmpeg = deps.ffmpegPath ?? "ffmpeg";
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `render-${jobId}-`));
  try {
    const mix = await deps.loadProjectMix(projectId, expectedVersion);

    // Materialize remote clips locally, rewriting src to local paths.
    // Muted tracks and tracks silenced by another track's solo are never fetched.
    const soloed = mix.tracks.some((t) => t.solo && !t.muted);
    let totalBytes = 0;
    // Repeated trims of one authorised source (or one MIDI id) reuse the materialised file.
    const materialized = new Map<string, string>();
    for (const track of mix.tracks) {
      if (track.muted || (soloed && !track.solo)) continue;
      for (const clip of track.clips) {
        const cacheKey = (clip.midi ? "midi:" : "asset:") + clip.src;
        const cached = materialized.get(cacheKey);
        if (cached) { clip.src = cached; continue; }
        if (clip.midi) {
          // Embedded MIDI is synthesised locally from the validated pattern (same
          // PCM the browser plays). Never fetched, so it needs no media grant.
          const target = path.join(workDir, randomUUID() + ".wav");
          await fs.writeFile(target, midiWav(clip.midi));
          clip.src = target;
        } else {
          clip.src = await deps.storage.fetchToLocal(clip.src);
        }
        totalBytes += (await fs.stat(clip.src)).size;
        if (totalBytes > 1024 ** 3) throw new Error("Render exceeds unique input byte budget");
        materialized.set(cacheKey, clip.src);
      }
    }
    await deps.onProgress?.(25);

    const outPath = path.join(workDir, `${jobId}-master.wav`);
    if (usesDSP(mix)) {
      await renderDSP(mix, workDir, outPath, (args) => runFfmpeg(ffmpeg, args), deps.onProgress);
    } else {
      const plan = buildMixArgs(mix, outPath);
      await runFfmpeg(ffmpeg, plan.args);
    }
    await deps.onProgress?.(80);
    // Measurement is advisory: a scan failure must not destroy a valid WAV.
    let quality: RenderQuality | null = null;
    try { quality = await analyzeRenderedWav(ffmpeg, outPath); } catch { /* null = unavailable */ }
    await deps.onProgress?.(90);

    const stat = await fs.stat(outPath);
    const key = `exports/${projectId}/${jobId}-master.wav`;
    const url = await deps.storage.upload(outPath, key);
    await deps.onProgress?.(100);

    return { key, url, bytes: stat.size, quality };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Thin BullMQ wiring. Import and call from server bootstrap with real deps.
 * (Kept out of the pure module so tests don't need Redis.)
 */
export function createRenderWorker(WorkerCtor: any, connection: unknown, deps: RenderDeps) {
  return new WorkerCtor(
    "audio-processing",
    async (job: any) => {
      const result = await runRender(job.data.projectId, String(job.id), {
        ...deps,
        onProgress: (pct) => job.updateProgress(pct),
      }, Number.isSafeInteger(job.data.expectedVersion) ? job.data.expectedVersion : undefined);
      return result; // { key, url, bytes } — a REAL artifact, persisted
    },
    { connection, concurrency: 2, limiter: { max: 10, duration: 1000 } },
  );
}
