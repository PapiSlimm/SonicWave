/**
 * Pay-per-song AI music with ACE-Step 1.5 (L103.0).
 *
 *   GET  /api/ai/options            what this server offers, prices and the caller's credit
 *   POST /api/ai/ace/generate       { projectId, style, lyrics?, instrumental?, seconds, highQuality?, priceMicros }
 *   POST /api/billing/ai-credits    { amountCents } -> Stripe Checkout for a prepaid credit pack
 *
 * The member sees the exact price first and sends it back; if it no longer matches, nothing is
 * charged. A failed song is refunded in full. Off until FAL_KEY is set; credit is only sold when
 * songs can be made and Stripe can confirm the payment.
 */
import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Stripe from "stripe";
import type { MusicGenDeps } from "./musicGen.js";
import { appendAiTrack } from "./timeline.js";
import { generateAce } from "./falAce.js";
import { acePrice, ACE_MAX_SECONDS, ACE_MIN_SECONDS, CREDIT_PACKS_CENTS } from "../billing/aiPricing.js";
import { creditBalance, holdCredit, settleHoldFailed, settleHoldSuccess, type Hold } from "../billing/aiCredits.js";

export interface AceDeps extends Pick<MusicGenDeps, "db" | "verifyToken" | "getProjectOwner" | "isCollaborator" | "logger" | "withTx" | "onProjectChanged"> {
  stripe?: Pick<Stripe, "checkout">;
  /** Stripe can confirm payments (webhook secret present). */
  paymentsReady: boolean;
  corsOrigins: string[];
  falKey?: string;
  minimaxReady: boolean;
  providerFetch?: typeof fetch;
  pollMs?: number;
  timeoutMs?: number;
}
export const ACE_MAX_STYLE = 512;
export const ACE_MAX_LYRICS = 4096;
const run = promisify(execFile);

/** Re-encode to MP3. This also proves the download really is audio, and keeps stored tracks small. */
export async function toMp3(input: Buffer): Promise<{ bytes: Buffer; durationMs: number }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sw-ace-"));
  try {
    const src = path.join(dir, "in"), out = path.join(dir, "out.mp3");
    await fs.writeFile(src, input);
    await run(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-protocol_whitelist", "file,pipe", "-format_whitelist", "wav,mp3,flac,ogg,mov,aac",
      "-i", src, "-map", "0:a:0", "-vn", "-map_metadata", "-1", "-t", String(ACE_MAX_SECONDS + 5), "-ar", "48000", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "256k", "-y", out], { timeout: 120_000 });
    const { stdout } = await run(process.env.FFPROBE_PATH || "ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", out], { timeout: 20_000 });
    const durationMs = Math.round(Number(stdout) * 1000);
    if (!Number.isSafeInteger(durationMs) || durationMs < 1000) throw new Error("Generated audio is empty");
    return { bytes: await fs.readFile(out), durationMs };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

export function createAceStep(deps: AceDeps): Router {
  const r = Router();
  const key = deps.falKey && deps.falKey !== "PENDING" ? deps.falKey : null;
  const canBuy = !!(key && deps.stripe && deps.paymentsReady);

  async function requireUser(req: Request, res: Response): Promise<{ uid: string; email?: string } | null> {
    const h = req.headers.authorization || "", token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token) { res.status(401).json({ error: "missing_token" }); return null; }
    try { return await deps.verifyToken(token); } catch { res.status(401).json({ error: "invalid_token" }); return null; }
  }

  r.get("/api/ai/options", async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    try {
      const balanceMicros = await creditBalance(deps.withTx, user.uid);
      res.setHeader("Cache-Control", "no-store");
      res.json({ minimax: { available: deps.minimaxReady }, ace: { available: !!key, minSeconds: ACE_MIN_SECONDS, maxSeconds: ACE_MAX_SECONDS,
        priceMicrosPerSecond: acePrice(100, false).priceMicros / 100, highQualityMultiplier: 2 }, credit: { balanceMicros, canBuy, packsCents: canBuy ? CREDIT_PACKS_CENTS : [] } });
    } catch (e: any) { deps.logger.error({ err: e?.message }, "ai options failed"); res.status(500).json({ error: "internal_error" }); }
  });

  r.post("/api/billing/ai-credits", async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    if (!canBuy) return res.status(503).json({ error: "credits_not_available" });
    const amountCents = req.body?.amountCents;
    if (!CREDIT_PACKS_CENTS.includes(amountCents)) return res.status(400).json({ error: "invalid_credit_pack" });
    // Return address: only a configured origin or this service's own.
    const origin = String(req.headers.origin ?? "");
    let own = false; try { const u = new URL(origin); own = u.host === req.headers.host && u.origin === origin; } catch { /* refused below */ }
    if (!own && !deps.corsOrigins.includes(origin)) return res.status(400).json({ error: "origin_not_allowed" });
    const metadata = { app: "sonicwave", kind: "ai_credits", uid: user.uid };
    try {
      const session = await deps.stripe!.checkout.sessions.create({
        mode: "payment", payment_method_types: ["card"], client_reference_id: user.uid,
        line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: amountCents, product_data: { name: "SonicWave AI music credit" } } }],
        ...(user.email ? { customer_email: user.email } : {}), metadata, payment_intent_data: { metadata },
        success_url: `${origin}/studio/?credit=added`, cancel_url: `${origin}/studio/?credit=cancelled`,
      });
      return res.json({ url: session.url });
    } catch (e: any) { deps.logger.error({ err: e?.message }, "credit checkout failed"); return res.status(502).json({ error: "checkout_failed" }); }
  });

  r.post("/api/ai/ace/generate", async (req, res) => {
    const user = await requireUser(req, res); if (!user) return;
    if (!key) return res.status(503).json({ error: "not_configured" });
    const { projectId, style, lyrics = "", instrumental = true, seconds, highQuality = false, priceMicros } = req.body || {};
    if (typeof projectId !== "string" || !projectId) return res.status(400).json({ error: "invalid_project_id" });
    if (typeof style !== "string" || !style.trim() || style.length > ACE_MAX_STYLE) return res.status(400).json({ error: "invalid_style" });
    if (typeof lyrics !== "string" || lyrics.length > ACE_MAX_LYRICS || typeof instrumental !== "boolean" || typeof highQuality !== "boolean") return res.status(400).json({ error: "invalid_request" });
    if (!instrumental && !lyrics.trim()) return res.status(400).json({ error: "lyrics_required_or_instrumental" });
    let price: ReturnType<typeof acePrice>;
    try { price = acePrice(seconds, highQuality); } catch { return res.status(400).json({ error: "invalid_length" }); }
    if (priceMicros !== price.priceMicros) return res.status(409).json({ error: "price_changed" });

    let hold: Hold | null = null;
    const refund = async () => { if (hold) await settleHoldFailed(deps.withTx, hold).catch((e: any) => deps.logger.error({ err: e?.message, usageId: hold?.id }, "ai credit refund failed; it is retried automatically")); };
    try {
      const owner = await deps.getProjectOwner(projectId);
      if (!owner) return res.status(404).json({ error: "project_not_found" });
      if (owner !== user.uid && !(await deps.isCollaborator(projectId, user.uid))) return res.status(403).json({ error: "not_project_member" });

      const wanted: Hold = { id: randomUUID(), uid: user.uid, projectId, ...price };
      const held = await holdCredit(deps.withTx, wanted);
      if (!held.ok) return res.status(402).json({ error: "not_enough_credit", balanceMicros: held.balanceMicros, priceMicros: price.priceMicros });
      hold = wanted;

      const raw = await generateAce(key, { prompt: style.trim(), lyrics: instrumental ? "" : lyrics, seconds, highQuality },
        { fetch: deps.providerFetch, pollMs: deps.pollMs, signal: AbortSignal.timeout(deps.timeoutMs ?? 8 * 60 * 1000) });
      const { bytes, durationMs } = await toMp3(raw);
      const id = randomUUID(), title = style.trim().slice(0, 80).trim() || "AI Track", audioUrl = `/api/ai/audio/${id}`;
      await settleHoldSuccess(deps.withTx, hold, id, async (q) => {
        await q(`INSERT INTO generated_tracks (id, project_id, user_id, title, style_prompt, instrumental, mime, bytes, duration_ms)
                 VALUES ($1, $2, $3, $4, $5, $6, 'audio/mpeg', $7, $8)`, [id, projectId, user.uid, title, style.trim(), instrumental, bytes, durationMs]);
      });
      hold = null; // delivered: from here on the charge stands
      let addedToProject = false;
      try { addedToProject = await appendAiTrack(deps.db.query.bind(deps.db), projectId, { id, title, audioUrl, durationMs }); }
      catch (e: any) { deps.logger.error({ err: e?.message }, "timeline append failed (track still saved)"); }
      if (addedToProject) deps.onProjectChanged?.(projectId);
      deps.logger.info({ id, projectId, addedToProject, priceMicros: price.priceMicros, costMicros: price.costMicros }, "ace-step track generated");
      return res.json({ trackId: id, audioUrl, title, durationMs, addedToProject, priceMicros: price.priceMicros, balanceMicros: held.balanceMicros });
    } catch (e: any) {
      deps.logger.error({ err: e?.message }, "ace-step generation failed");
      const charged = !!hold; await refund();
      return res.status(charged ? 502 : 500).json({ error: charged ? "generation_failed_refunded" : "internal_error" });
    }
  });
  return r;
}
