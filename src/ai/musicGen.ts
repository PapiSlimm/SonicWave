/**
 * AI Music Generation for the SonicWave DAW (MiniMax Music 3.0, 2026-09).
 *
 * POST /api/ai/generate-track
 *   Auth: JWT bearer token (self-hosted, no Firebase dependency).
 *   Body: { projectId?, style, lyrics?, instrumental? }
 *   - Checks the caller's plan quota (PLAN_LIMITS.aiGenerationsPerMonth) using
 *     the ai_generation_usage table before spending any API credits.
 *   - Calls MiniMax's hosted music API (model music-3.0).
 *   - Stores the MP3 in Postgres (generated_tracks).
 *   - Logs usage to ai_generation_usage for future quota checks.
 *   - If projectId is given and the caller owns it or collaborates on it,
 *     appends the clip to the project's timeline state (project_states.state
 *     .tracks[]) so it appears in the DAW as a new track, and bumps version.
 *   Returns { trackId, audioUrl, title, addedToProject }.
 *
 * GET /api/ai/audio/:id
 *   Streams the generated audio. AUTHENTICATED: only the track's creator, or the
 *   owner / an accepted collaborator of the project it belongs to (L100.1).
 *
 * Gated on MINIMAX_API_KEY. Missing/PENDING key -> 503 with a clear message,
 * never a crash. Fail-closed on auth.
 *
 * SW-015: plan-quota enforcement via ai_generation_usage table.
 */
import { Router, type Request, type Response } from "express";
import { randomUUID } from "crypto";
import { PLAN_LIMITS, type Plan } from "../billing/webhookHandler.js";
import { reserveAiQuota, settleAiQuota, type WithTx } from "./quota.js";

export interface MusicGenDeps {
  db: { query<T = any>(text: string, params?: any[]): Promise<{ rows: T[] }> };
  verifyToken: (token: string) => Promise<{ uid: string; email?: string }>;
  getProjectOwner: (projectId: string) => Promise<string | null>;
  isCollaborator: (projectId: string, uid: string) => Promise<boolean>;
  logger: { info: (o: any, m?: string) => void; error: (o: any, m?: string) => void };
  /** Look up the caller's current plan from the entitlements table. */
  getUserPlan: (uid: string) => Promise<Plan>;
  /** Run `fn` in one DB transaction (needed for the atomic quota reservation). */
  withTx: WithTx;
  /** Called after a generated track is appended to a project's timeline. */
  onProjectChanged?: (projectId: string) => void;
  /** Explicit injection for local provider contract tests; deployment uses global fetch. */
  providerFetch?: typeof fetch;
  providerApiKey?: string;
}

const MAX_STYLE = 2000;
const MAX_LYRICS = 5000;
const MAX_PROVIDER_RESPONSE = 42 * 1024 * 1024;
/** Bound the HTTP response before JSON parsing, including chunked responses. */
export async function readProviderJson(resp: Awaited<ReturnType<typeof fetch>>, maxBytes = MAX_PROVIDER_RESPONSE): Promise<unknown> {
  const announced = Number(resp.headers.get("content-length") || 0);
  if (announced > maxBytes) { await resp.body?.cancel().catch(() => {}); throw new Error("Provider response too large"); }
  if (!resp.body) throw new Error("Provider response missing body");
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) { total += value.length; if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("Provider response too large"); } chunks.push(value); }
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

export function createMusicGen(deps: MusicGenDeps): Router {
  const r = Router();

  async function requireUser(req: Request, res: Response): Promise<{ uid: string } | null> {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token) { res.status(401).json({ error: "missing_token" }); return null; }
    try { return await deps.verifyToken(token); }
    catch { res.status(401).json({ error: "invalid_token" }); return null; }
  }

  r.post("/api/ai/generate-track", async (req: Request, res: Response) => {
    const user = await requireUser(req, res);
    if (!user) return;

    const { projectId, style, lyrics, instrumental = true } = req.body || {};
    if (!style || typeof style !== "string") return res.status(400).json({ error: "style_required" });
    if (!instrumental && (!lyrics || typeof lyrics !== "string")) return res.status(400).json({ error: "lyrics_required_or_instrumental" });

    const apiKey = deps.providerApiKey??process.env.MINIMAX_API_KEY;
    if (!apiKey || apiKey === "PENDING") return res.status(503).json({ error: "not_configured", message: "AI track generation is not configured yet (MINIMAX_API_KEY missing)" });

    if (projectId !== undefined && projectId !== null && typeof projectId !== "string") {
      return res.status(400).json({ error: "invalid_project_id" });
    }

    // Project access check BEFORE reserving quota or burning API credits.
    if (projectId) {
      const owner = await deps.getProjectOwner(projectId);
      if (!owner) return res.status(404).json({ error: "project_not_found" });
      if (owner !== user.uid && !(await deps.isCollaborator(projectId, user.uid))) {
        return res.status(403).json({ error: "not_project_member" });
      }
    }

    // ── SW-015 / L100.1: ATOMIC quota reservation ────────────────────────────
    // A per-user advisory lock serialises concurrent requests; the reservation
    // row counts immediately, so N parallel calls cannot exceed the plan limit.
    const plan = await deps.getUserPlan(user.uid);
    const limit = PLAN_LIMITS[plan].aiGenerationsPerMonth;
    const usageId = randomUUID();
    const reservation = await reserveAiQuota(deps.withTx, {
      id: usageId, uid: user.uid, projectId: projectId || null, limit,
    });
    if (!reservation.ok) {
      const planLabel = plan === "FREE"
        ? "upgrade to a paid plan"
        : `upgrade from ${plan} to access more generations`;
      return res.status(403).json({
        error: "quota_exceeded",
        plan,
        used: reservation.used,
        limit,
        message: `You've used all ${limit} AI generation${limit === 1 ? "" : "s"} available on your ${plan} plan this month. Please ${planLabel}.`,
      });
    }
    // Every exit below must settle the reservation; a failed attempt must not burn quota.
    const fail = async (status: number, body: Record<string, unknown>) => {
      await settleAiQuota(deps.db.query.bind(deps.db), usageId, "failed")
        .catch((e: any) => deps.logger.error({ err: e?.message }, "quota settle(failed) error"));
      return res.status(status).json(body);
    };
    // ─────────────────────────────────────────────────────────────────────────

    const body: Record<string, unknown> = {
      model: "music-3.0",
      prompt: String(style).slice(0, MAX_STYLE),
      audio_setting: { sample_rate: 44100, bitrate: 256000, format: "mp3" },
    };
    if (instrumental) body.is_instrumental = true;
    else body.lyrics = String(lyrics).slice(0, MAX_LYRICS);

    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8 * 60 * 1000);
    let mm: any;
    try {
      const resp = await (deps.providerFetch ?? fetch)("https://api.minimax.io/v1/music_generation", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      mm = await readProviderJson(resp);
    } catch (e: any) {
      deps.logger.error({ err: e?.message }, "minimax call failed");
      return fail(502, { error: "generation_failed", message: e?.message || "network error" });
    } finally { clearTimeout(t); }

    if (mm?.base_resp?.status_code !== 0 || typeof mm?.data?.audio !== "string" ||
        mm.data.audio.length === 0 || mm.data.audio.length > 40 * 1024 * 1024 ||
        mm.data.audio.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(mm.data.audio)) {
      return fail(502, { error: "generation_refused", message: mm?.base_resp?.status_msg || "no audio returned" });
    }

    const bytes = Buffer.from(mm.data.audio, "hex");
    const id = randomUUID();
    const title = (String(instrumental ? style : (String(lyrics || "").split("\n").find(l => l.trim() && !l.trim().startsWith("[")) || style)).slice(0, 80).trim()) || "AI Track";
    const rawDuration=mm?.extra_info?.music_duration;
    const durationMs=Number.isSafeInteger(rawDuration)&&rawDuration>=10&&rawDuration<=3600000?rawDuration:null;

    try {
      await deps.db.query(
        `INSERT INTO generated_tracks (id, project_id, user_id, title, style_prompt, instrumental, mime, bytes, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, 'audio/mpeg', $7, $8)`,
        [id, projectId || null, user.uid, title, String(style).slice(0, MAX_STYLE), !!instrumental, bytes, durationMs]
      );
    } catch (e: any) {
      deps.logger.error({ err: e?.message }, "generated_tracks insert failed");
      return fail(500, { error: "internal_error" });
    }

    // SW-015: the audio exists and is stored -> the reservation becomes a real use.
    await settleAiQuota(deps.db.query.bind(deps.db), usageId, "success", id)
      .catch((e: any) => deps.logger.error({ err: e?.message }, "quota settle(success) error"));

    const audioUrl = `/api/ai/audio/${id}`;
    let addedToProject = false;

    if (projectId) {
      try {
        // Append the clip to the DAW timeline. Optimistic concurrency: the UPDATE
        // only succeeds if nobody else bumped the version in between; on conflict
        // we re-read and retry, so a concurrent edit is never overwritten.
        // Clip schema = what the render pipeline reads (startTime in SECONDS, src
        // = /api/ai/audio/<id>, track gainDb). `startMs` / `volume` are kept for
        // existing UI code and are understood by audio/projectMix.ts.
        for (let attempt = 0; attempt < 5 && !addedToProject; attempt++) {
          const { rows } = await deps.db.query<{ state: any; version: number }>(
            "SELECT state, version FROM project_states WHERE project_id = $1", [projectId]
          );
          const cur = rows[0];
          if (!cur) break;
          const state = cur.state || { tracks: [] };
          if (!Array.isArray(state.tracks)) state.tracks = [];
          state.tracks.push({
            id: `ai_${id}`,
            name: title,
            type: "audio",
            source: "ai-generated",
            src: audioUrl,
            durationMs,
            volume: 1,
            gainDb: 0,
            muted: false,
            clips: [{ id: `clip_${id}`, src: audioUrl, startTime: 0, startMs: 0, offsetMs: 0, durationMs, ...(durationMs !== null ? { durationSec: durationMs / 1000 } : {}) }],
          });
          const upd = await deps.db.query(
            `UPDATE project_states SET state = $1::jsonb, version = version + 1, updated_at = now()
              WHERE project_id = $2 AND version = $3 RETURNING version`,
            [JSON.stringify(state), projectId, cur.version]
          );
          addedToProject = upd.rows.length > 0;
        }
      } catch (e: any) {
        deps.logger.error({ err: e?.message }, "timeline append failed (track still saved)");
      }
    }

    if (addedToProject && projectId) deps.onProjectChanged?.(projectId);
    deps.logger.info({ id, projectId: projectId || null, addedToProject }, "ai track generated");
    return res.json({ trackId: id, audioUrl, title, durationMs, addedToProject });
  });

  r.get("/api/ai/audio/:id", async (req: Request, res: Response) => {
    const user = await requireUser(req, res);
    if (!user) return;
    const { rows } = await deps.db.query<{ mime: string; bytes: Buffer; user_id: string; project_id: string | null }>(
      "SELECT mime, bytes, user_id, project_id FROM generated_tracks WHERE id = $1", [req.params.id]
    );
    const row = rows[0];
    // 404 (not 403) for non-members so track ids cannot be probed.
    if (!row) return res.status(404).json({ error: "not_found" });
    let allowed = row.user_id === user.uid;
    if (!allowed && row.project_id) {
      const owner = await deps.getProjectOwner(row.project_id);
      allowed = owner === user.uid || (await deps.isCollaborator(row.project_id, user.uid));
    }
    if (!allowed) return res.status(404).json({ error: "not_found" });
    res.setHeader("Content-Type", row.mime);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Accept-Ranges", "bytes");
    return res.end(row.bytes);
  });

  return r;
}
