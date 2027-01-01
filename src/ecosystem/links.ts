/**
 * SonicWave's links to the rest of V12: the V12 Multimedia hub, V12 OS and SonicStream.
 *
 *   V12_V12_MULTIMEDIA_URL / V12_V12_MULTIMEDIA_WEBHOOK_SECRET   hub (V12-Signature)
 *   V12_V12_OS_URL         / V12_V12_OS_WEBHOOK_SECRET           V12 OS (signed transit; V12_APP_SONICWAVE_SECRET there)
 *   V12_SONICSTREAM_URL    / V12_SONICSTREAM_WEBHOOK_SECRET      SonicStream (V12-Signature; V12_SONICWAVE_WEBHOOK_SECRET there)
 *   V12_SONICSTREAM_HANDOFF_SECRET                               lets SonicStream sign its members in here
 *
 * A link with either value missing is off. Messages carry types and counts, never a name or email.
 */
import { claimFounderSeat } from "../billing/founders.js";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import type { Db } from "../db/pg.ts";
import type { LogObj } from "../lib/logger.ts";

type Env = Record<string, string | undefined>;
type Logger = { info: (o: LogObj, m?: string) => void; warn: (o: LogObj, m?: string) => void; error: (o: LogObj, m?: string) => void };
export interface SendResult { sent: boolean; status?: number; reason?: string }

const SELF = "sonicwave";
const SKEW_MS = 5 * 60 * 1000;

async function post(url: string, headers: Record<string, string>, body: string): Promise<SendResult> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(10_000) });
    return { sent: r.ok, status: r.status, ...(r.ok ? {} : { reason: (await r.text()).slice(0, 200) }) };
  } catch (e: any) {
    return { sent: false, reason: e?.name === "TimeoutError" ? "timeout" : "network error" };
  }
}
const at = (url: string, path: string) => url.trim().replace(/\/+$/, "") + path;

/** The hub and SonicStream both take `V12-Signature: t=<unix>,v1=<hmac of "t.body">`. */
function signedEvent(prefix: string) {
  return async (type: string, data: Record<string, unknown>, env: Env): Promise<SendResult> => {
    const url = env[`${prefix}_URL`], secret = env[`${prefix}_WEBHOOK_SECRET`];
    if (!url || !secret) return { sent: false, reason: "not_configured" };
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type, source: SELF, createdAt: new Date().toISOString(), data });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
    return post(at(url, "/api/ecosystem/webhook"), { "V12-Signature": `t=${t},v1=${v1}` }, body);
  };
}

/** V12 OS signs over a key-sorted body (its backend/src/core/transit.js). */
function stable(o: any): string {
  if (Array.isArray(o)) return `[${o.map(stable).join(",")}]`;
  if (o && typeof o === "object") return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  return JSON.stringify(o === undefined ? null : o);
}
export function signTransit(secret: string, p: { ts: number; nonce: string; tenant: string; correlation: string; body: unknown }): string {
  return "sha256=" + createHmac("sha256", secret).update(`v1:${p.ts}:${p.nonce}:${p.tenant}:${p.correlation}:${stable(p.body || {})}`).digest("hex");
}
async function toV12OS(type: string, data: Record<string, unknown>, env: Env): Promise<SendResult> {
  const url = env.V12_V12_OS_URL, secret = env.V12_V12_OS_WEBHOOK_SECRET;
  if (!url || !secret) return { sent: false, reason: "not_configured" };
  const body = JSON.stringify({ action: { type, data }, rationale: `SonicWave reports ${type} for the ecosystem record.` });
  const p = { ts: Date.now(), nonce: randomBytes(12).toString("hex"), tenant: SELF, correlation: `cor_${randomBytes(8).toString("hex")}`, body: JSON.parse(body) };
  return post(at(url, `/api/v1/transit/inbound/${SELF}`), {
    "x-v12-origin": SELF, "x-v12-tenant": SELF, "x-v12-correlation": p.correlation, "x-v12-timestamp": String(p.ts),
    "x-v12-nonce": p.nonce, "x-v12-signature": signTransit(secret, p),
  }, body);
}

export const LINKS: [string, (type: string, data: Record<string, unknown>, env: Env) => Promise<SendResult>][] = [
  ["V12 Multimedia", signedEvent("V12_V12_MULTIMEDIA")],
  ["V12 OS", toV12OS],
  ["SonicStream", signedEvent("V12_SONICSTREAM")],
];

/** Fire and forget: a peer being down must never slow or break a sign-up or a payment. */
export function notifyEcosystem(logger: Logger, type: string, data: Record<string, unknown> = {}, env: Env = process.env): void {
  for (const [name, send] of LINKS) void send(type, data, env).then((r) => {
    if (!r.sent && r.reason !== "not_configured") logger.warn({ peer: name, type, status: r.status, reason: r.reason }, "ecosystem event not delivered");
  });
}

/** Proves at boot that both sides really share a key, instead of merely both having one. */
export async function logEcosystemCheck(logger: Logger, env: Env = process.env): Promise<void> {
  for (const [name, send] of LINKS) {
    const r = await send("sonicwave.online", {}, env);
    if (r.sent) logger.info(`[ecosystem] ${name} link: OK (${r.status})`);
    else logger.error(`[ecosystem] ${name} link: NOT WORKING ${r.status ?? ""} ${r.reason ?? ""}`);
  }
}

const HANDOFF_ERRORS = {
  link: "You already have a SonicWave account with this email. Sign in with your SonicWave password.",
  bad: "This sign-in link has expired. Open SonicWave from SonicStream again.",
};

export interface LinkRouteDeps {
  db: Db;
  jwtSecret: string;
  logger: Logger;
  /** Record a one-time id; false when it was already used. Must be shared between instances. */
  claimOnce: (id: string, ttlSec: number) => Promise<boolean>;
  env?: Env;
}

/** Mount after express.json(). */
export function createLinkRoutes({ db, jwtSecret, logger, claimOnce, env = process.env }: LinkRouteDeps): Router {
  const router = Router();

  // A member arriving from SonicStream, already signed in there.
  router.post("/handoff", async (req: Request, res: Response) => {
    const secret = env.V12_SONICSTREAM_HANDOFF_SECRET;
    if (!secret || secret.length < 32) return res.status(503).json({ error: "handoff_unconfigured" });
    let c: any;
    try {
      c = jwt.verify(String(req.body?.token ?? ""), secret, { algorithms: ["HS256"], audience: SELF, issuer: "sonicstream", maxAge: "3m" });
    } catch { return res.status(401).json({ error: HANDOFF_ERRORS.bad }); }
    const email = typeof c.email === "string" ? c.email.trim().toLowerCase() : "";
    if (typeof c.sub !== "string" || !c.sub || typeof c.jti !== "string" || !email || c.email_verified !== true) return res.status(400).json({ error: "handoff_incomplete" });
    try {
      if (!(await claimOnce(`v12:handoff:${c.jti}`, 600))) return res.status(401).json({ error: HANDOFF_ERRORS.bad });
      const find = async () => (await db.query<{ id: string; email: string; display_name: string | null; session_version?: number }>(
        "SELECT id, email, display_name, session_version FROM users WHERE v12_subject = $1", [c.sub])).rows[0];
      let user = await find();
      if (!user) {
        // SonicWave never verifies the emails typed at its own sign-up. Joining an existing account by email alone
        // would let someone register a stranger's address here first and wait for them to arrive.
        const name = typeof c.name === "string" ? c.name.slice(0, 80) : null;
        const { rows } = await db.query<{ id: string; email: string; display_name: string | null; session_version?: number }>(
          `INSERT INTO users (email, password_hash, display_name, v12_subject, email_verified_at) VALUES ($1, '!opened-from-sonicstream', $2, $3, now())
           ON CONFLICT DO NOTHING RETURNING id, email, display_name, session_version`, [email, name, c.sub]);
        user = rows[0] ?? await find(); // a second tab may have created it first
        if (!user) return res.status(409).json({ error: HANDOFF_ERRORS.link });
        if (rows[0]) await claimFounderSeat(db, user.id).catch(() => false);
        if (rows[0]) notifyEcosystem(logger, "sonicwave.member.joined", { via: "sonicstream" }, env);
      }
      const token = jwt.sign({ uid: user.id, email: user.email, sv: user.session_version ?? 0 }, jwtSecret, { expiresIn: "7d" });
      return res.json({ token, user: { id: user.id, email: user.email, displayName: user.display_name } });
    } catch (err: any) {
      logger.error({ err: err?.message }, "handoff failed");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  // V12 OS asking for totals over its signed bus. Read-only.
  router.post(["/v12-os", "/v12-os/*path"], async (req: Request, res: Response) => {
    const secret = env.V12_V12_OS_WEBHOOK_SECRET;
    if (!secret) return res.status(503).json({ dropped: true, reason: "channel-not-established" });
    const h = (k: string) => { const v = req.headers[`x-v12-${k}`]; return typeof v === "string" ? v : ""; };
    const ts = Number(h("timestamp"));
    const p = { ts, nonce: h("nonce"), tenant: h("tenant"), correlation: h("correlation"), body: req.body || {} };
    const drop = (reason: string) => res.status(401).json({ dropped: true, reason });
    if (!ts || !p.nonce || !p.tenant || !p.correlation) return drop("missing-signature-headers");
    if (Math.abs(Date.now() - ts) > SKEW_MS) return drop("stale-timestamp");
    const a = Buffer.from(signTransit(secret, p)), b = Buffer.from(h("signature"));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return drop("bad-signature");
    try {
      if (!(await claimOnce(`v12:transit:${p.nonce}`, 600))) return drop("replay");
      const { rows: [t] } = await db.query<Record<string, number>>(
        `SELECT (SELECT count(*)::int FROM users) AS members, (SELECT count(*)::int FROM projects) AS projects,
                (SELECT count(*)::int FROM entitlements WHERE plan <> 'FREE') AS "paidPlans"`);
      return res.json({ ok: true, app: SELF, correlation: p.correlation, time: new Date().toISOString(), totals: t });
    } catch (err: any) {
      logger.error({ err: err?.message }, "v12-os totals failed");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  return router;
}
