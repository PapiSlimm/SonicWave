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
import { UnrecoverableError } from "bullmq";
import { isRetryableRenderFailure, renderDeadline, RenderFailure } from "./renderReliability.ts";

export interface StoragePort {
  /** Fetch a stored asset to a local temp path (returns the local path). */
  fetchToLocal: (src: string, workDir?: string, signal?: AbortSignal) => Promise<string>;
  /** Upload a local file, return a durable, access-controlled URL/key. */
  upload: (localPath: string, key: string, signal?: AbortSignal) => Promise<string>;
}

export interface RenderDeps {
  storage: StoragePort;
  loadProjectMix: (projectId: string, expectedVersion?: number) => Promise<ProjectMix>;
  onProgress?: (pct: number) => void | Promise<void>;
  ffmpegPath?: string; // default "ffmpeg"
  /** Re-checks the requester's current access immediately before the artifact is published. */
  authorizePublish?: (projectId: string, uid: string) => Promise<boolean>;
  /** Durable receipt, committed before BullMQ marks the job complete (idempotent per job id). */
  persistResult?: (projectId: string, uid: string, jobId: string, version: number | undefined, result: RenderResult) => Promise<void>;
  /** Worker shutdown signal; abort reaches FFmpeg, the DSP loops and storage transfers. */
  signal?: AbortSignal;
  /** Overall job deadline (default 15 min). */
  timeoutMs?: number;
  /** Per-worker concurrency (default 2). */
  concurrency?: number;
}

export interface RenderResult {
  key: string;
  url: string;
  bytes: number;
  quality: RenderQuality | null;
}

function runFfmpeg(ffmpeg: string, args: string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, ["-nostdin", "-filter_threads", "2", "-filter_complex_threads", "2", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    // Drain stderr but never persist decoder/path details in job errors.
    proc.stderr.resume();
    const abort = () => proc.kill("SIGKILL");
    const timer = setTimeout(abort, 10 * 60 * 1000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const clean = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    proc.once("error", (err) => { clean(); reject(signal.aborted ? signal.reason : err); });
    proc.once("close", (code) => {
      clean();
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new RenderFailure("audio_render_failed"));
    });
  });
}

export async function runRender(
  projectId: string,
  jobId: string,
  deps: RenderDeps,
  expectedVersion?: number,
  uid?: string,
): Promise<RenderResult> {
  const ffmpeg = deps.ffmpegPath ?? "ffmpeg";
  const deadline = renderDeadline(deps.timeoutMs ?? 900000, deps.signal);
  const signal = deadline.signal;
  let workDir: string | undefined;
  try {
    signal.throwIfAborted();
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `render-${jobId}-`));
    const mix = await deps.loadProjectMix(projectId, expectedVersion);
    signal.throwIfAborted();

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
        signal.throwIfAborted();
        const cached = materialized.get(cacheKey);
        if (cached) { clip.src = cached; continue; }
        if (clip.midi) {
          // Embedded MIDI is synthesised locally from the validated pattern (same
          // PCM the browser plays). Never fetched, so it needs no media grant.
          const target = path.join(workDir, randomUUID() + ".wav");
          await fs.writeFile(target, midiWav(clip.midi));
          clip.src = target;
        } else {
          clip.src = await deps.storage.fetchToLocal(clip.src, workDir, signal);
        }
        totalBytes += (await fs.stat(clip.src)).size;
        if (totalBytes > 1024 ** 3) throw new Error("Render exceeds unique input byte budget");
        materialized.set(cacheKey, clip.src);
      }
    }
    signal.throwIfAborted();
    await deps.onProgress?.(25);

    const outPath = path.join(workDir, `${jobId}-master.wav`);
    if (usesDSP(mix)) {
      await renderDSP(mix, workDir, outPath, (args) => runFfmpeg(ffmpeg, args, signal), deps.onProgress, signal);
    } else {
      const plan = buildMixArgs(mix, outPath);
      await runFfmpeg(ffmpeg, plan.args, signal);
    }
    await deps.onProgress?.(80);
    // Measurement is advisory: a scan failure must not destroy a valid WAV.
    let quality: RenderQuality | null = null;
    try { quality = await analyzeRenderedWav(ffmpeg, outPath, signal); } catch { signal.throwIfAborted(); /* null = unavailable */ }
    await deps.onProgress?.(90);

    const stat = await fs.stat(outPath);
    const key = `exports/${projectId}/${jobId}-master.wav`;
    signal.throwIfAborted();
    if (deps.authorizePublish && uid !== undefined && !await deps.authorizePublish(projectId, uid))
      throw new RenderFailure("render_authorization_revoked");
    signal.throwIfAborted();
    const url = await deps.storage.upload(outPath, key, signal);
    const result: RenderResult = { key, url, bytes: stat.size, quality };
    // The receipt is committed before BullMQ marks the job complete. The job id is a UUID and the
    // upsert is idempotent, so a retry after a transient commit failure creates no second artifact.
    signal.throwIfAborted();
    if (uid !== undefined) await deps.persistResult?.(projectId, uid, jobId, expectedVersion, result);
    await deps.onProgress?.(100);

    return result;
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    throw e;
  } finally {
    deadline.close();
    if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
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
      try {
        return await runRender(job.data.projectId, String(job.id), {
          ...deps,
          onProgress: (pct) => job.updateProgress(pct),
        }, Number.isSafeInteger(job.data.expectedVersion) ? job.data.expectedVersion : undefined,
          typeof job.data.uid === "string" ? job.data.uid : undefined);
      } catch (error: any) {
        if (isRetryableRenderFailure(error)) throw error instanceof RenderFailure ? error : new RenderFailure("temporary_render_dependency", true);
        // Persist only safe classifications, never raw decoder/provider error text.
        const code = error instanceof RenderFailure ? error.code : error?.code === "media_not_permitted" ? "media_not_permitted" : "render_failed";
        throw new UnrecoverableError(code);
      }
    },
    { connection, concurrency: deps.concurrency ?? 2, limiter: { max: 10, duration: 1000 } },
  );
}
