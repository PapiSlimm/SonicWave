/**
 * authRoutes.ts — Self-hosted JWT auth endpoints (no Firebase/Google).
 *
 * POST /api/auth/register  — create account (email + password)
 * POST /api/auth/login     — returns a signed JWT
 * GET  /api/auth/me        — returns the current user (requires Bearer token)
 * GET  /api/auth/confirm-email         — the link in the welcome email
 * POST /api/auth/resend-confirmation   — sends that link again
 * POST /api/auth/forgot-password       — emails a link that works once, for an hour
 * POST /api/auth/reset-password        — sets the new password
 */
import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { Db } from "../db/pg.js";
import { claimFounderSeat } from "../billing/founders.js";
import { sendMail, type Mail } from "./mail.js";
import type { logger as _logger } from "../lib/logger.js";

export interface AuthRoutesDeps {
  db:        Db;
  jwtSecret: string;
  logger:    typeof _logger;
  /** Called after a new account is saved. */
  onRegistered?: () => void;
  /** Called after a password was replaced: every earlier sign-in of this account has just ended. */
  onSessionsEnded?: (uid: string) => void;
  /** Where this server is reached, for the links in emails. */
  publicUrl?: string;
  send?: (m: Mail) => Promise<void>;
}

const SALT_ROUNDS = 12;
// A real bcrypt hash of a random string; only used to equalise login timing.
const DUMMY_HASH = bcrypt.hashSync(`dummy-${Math.random()}-${Date.now()}`, SALT_ROUNDS);

/** Lower-case, trimmed, length-capped, shape-checked; null if not a plausible email. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
}
const TOKEN_TTL   = "7d";

export function createAuthRoutes({ db, jwtSecret, logger, onRegistered, onSessionsEnded, publicUrl = "", send = sendMail }: AuthRoutesDeps): Router {
  const router = Router();
  const base = publicUrl.replace(/\/+$/, "");
  // Secrets of their own, so a link from an email can never be used as a sign-in.
  const confirmSecret = `${jwtSecret}:confirm-email`;
  /** Changes with the password, which is what makes a reset link work only once. */
  const resetSecret = (passwordHash: string) => `${jwtSecret}:reset-password:${passwordHash}`;

  async function sendConfirmation(user: { id: string; email: string }) {
    const token = jwt.sign({ sub: user.id, email: user.email }, confirmSecret, { expiresIn: "7d" });
    await send({ to: user.email, subject: "Confirm your email for SonicWave", button: "Confirm my email",
      text: "Welcome to SonicWave. Press the button to confirm this is your email address.", url: `${base}/api/auth/confirm-email?token=${encodeURIComponent(token)}` });
  }

  // ── POST /register ──────────────────────────────────────────────────────────
  router.post("/register", async (req: Request, res: Response) => {
    const { password, displayName } = req.body ?? {};
    const email = normalizeEmail(req.body?.email);
    if (!email || !password) {
      return res.status(400).json({ error: "email_and_password_required" });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ error: "password_too_short" });
    }
    // bcrypt only reads the first 72 bytes; reject rather than silently truncate.
    if (Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "password_too_long" });
    }

    try {
      const { rows: existing } = await db.query<{ id: string }>(
        "SELECT id FROM users WHERE lower(email) = $1",
        [email],
      );
      if (existing.length > 0) {
        return res.status(409).json({ error: "email_already_registered" });
      }

      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
      const { rows } = await db.query<{ id: string; email: string; display_name: string | null; session_version?: number }>(
        `INSERT INTO users (email, password_hash, display_name, created_at)
         VALUES ($1, $2, $3, now())
         RETURNING id, email, display_name, session_version`,
        [email, passwordHash, typeof displayName === "string" ? displayName.slice(0, 80) : null],
      );
      const user = rows[0]!;

      const token = jwt.sign({ uid: user.id, email: user.email, sv: user.session_version ?? 0 }, jwtSecret, { expiresIn: TOKEN_TTL });

      logger.info({ uid: user.id }, "auth: new user registered");
      onRegistered?.();
      // The account is already saved, so a failure here must not turn into a failed sign-up.
      const founder = await claimFounderSeat(db, user.id).catch((err: any) => { logger.error({ err: err?.message }, "founder seat failed"); return false; });
      // Not waited for: a slow mail server must not hold up a sign-up.
      void sendConfirmation(user).catch((err: any) => logger.error({ err: err?.message, uid: user.id }, "confirmation email not sent"));
      return res.status(201).json({ token, founder, user: { id: user.id, email: user.email, displayName: user.display_name } });
    } catch (err: any) {
      // Unique index users_email_lower_uidx: a concurrent duplicate registration.
      if (err?.code === "23505") return res.status(409).json({ error: "email_already_registered" });
      logger.error({ err: err.message }, "auth: register error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  // ── POST /login ─────────────────────────────────────────────────────────────
  router.post("/login", async (req: Request, res: Response) => {
    const { password } = req.body ?? {};
    const email = normalizeEmail(req.body?.email);
    if (!email || typeof password !== "string" || !password) {
      return res.status(400).json({ error: "email_and_password_required" });
    }

    try {
      const { rows } = await db.query<{ id: string; email: string; password_hash: string; display_name: string | null; session_version?: number }>(
        "SELECT id, email, password_hash, display_name, session_version FROM users WHERE lower(email) = $1",
        [email],
      );
      const user = rows[0];
      if (!user) {
        // Spend the same time as a real check so response time does not reveal which emails exist.
        await bcrypt.compare(password, DUMMY_HASH);
        return res.status(401).json({ error: "invalid_credentials" });
      }

      const valid = await bcrypt.compare(password, user.password_hash);
      if (!valid) {
        return res.status(401).json({ error: "invalid_credentials" });
      }

      const token = jwt.sign({ uid: user.id, email: user.email, sv: user.session_version ?? 0 }, jwtSecret, { expiresIn: TOKEN_TTL });

      logger.info({ uid: user.id }, "auth: user logged in");
      return res.json({ token, user: { id: user.id, email: user.email, displayName: user.display_name } });
    } catch (err: any) {
      logger.error({ err: err.message }, "auth: login error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  // ── Email confirmation ──────────────────────────────────────────────────────
  router.get("/confirm-email", async (req: Request, res: Response) => {
    let ok = false;
    try {
      const p = jwt.verify(String(req.query.token ?? ""), confirmSecret, { algorithms: ["HS256"] }) as { sub: string; email: string };
      const { rows } = await db.query<{ id: string }>(
        "UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 AND lower(email) = lower($2) RETURNING id", [p.sub, p.email]);
      ok = rows.length > 0;
    } catch (err: any) { logger.info({ err: err?.message }, "auth: confirmation link refused"); }
    return res.redirect(302, `/studio/#${ok ? "confirmed" : "confirm-failed"}`);
  });

  router.post("/resend-confirmation", async (req: Request, res: Response) => {
    try {
      const p = jwt.verify(String(req.headers.authorization ?? "").replace(/^Bearer /, ""), jwtSecret, { algorithms: ["HS256"] }) as { uid: string; sv?: number };
      const { rows } = await db.query<{ id: string; email: string; email_verified_at: string | null; session_version?: number }>("SELECT id, email, email_verified_at, session_version FROM users WHERE id = $1", [p.uid]);
      if (!rows[0]) return res.status(404).json({ error: "user_not_found" });
      if ((p.sv ?? 0) !== (rows[0].session_version ?? 0)) return res.status(401).json({ error: "invalid_token" });
      if (rows[0].email_verified_at) return res.json({ sent: false, confirmed: true });
      await sendConfirmation(rows[0]);
      return res.json({ sent: true });
    } catch (err: any) {
      if (err instanceof jwt.JsonWebTokenError) return res.status(401).json({ error: "invalid_token" });
      logger.error({ err: err?.message }, "auth: confirmation not resent");
      return res.status(502).json({ error: "email_not_sent" });
    }
  });

  // ── Forgotten password ──────────────────────────────────────────────────────
  router.post("/forgot-password", (req: Request, res: Response) => {
    const email = normalizeEmail(req.body?.email);
    // The same answer, at the same speed, whether or not there is such an account.
    res.json({ ok: true });
    if (!email) return;
    void (async () => {
      const { rows } = await db.query<{ id: string; email: string; password_hash: string }>("SELECT id, email, password_hash FROM users WHERE lower(email) = $1", [email]);
      const user = rows[0];
      if (!user) return;
      const token = jwt.sign({ sub: user.id }, resetSecret(user.password_hash), { expiresIn: "1h" });
      await send({ to: user.email, subject: "Choose a new SonicWave password", button: "Choose a new password",
        text: "Press the button to choose a new password. The link works once, for one hour.", url: `${base}/studio/#reset=${encodeURIComponent(token)}` });
    })().catch((err: any) => logger.error({ err: err?.message }, "reset email not sent"));
  });

  router.post("/reset-password", async (req: Request, res: Response) => {
    const { token, password } = req.body ?? {};
    if (typeof password !== "string" || password.length < 8) return res.status(400).json({ error: "password_too_short" });
    if (Buffer.byteLength(password, "utf8") > 72) return res.status(400).json({ error: "password_too_long" });
    try {
      const uid = (jwt.decode(String(token ?? "")) as { sub?: string } | null)?.sub;
      const { rows } = uid && /^[0-9a-f-]{36}$/i.test(uid) ? await db.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE id = $1", [uid]) : { rows: [] };
      try { if (!rows[0]) throw new Error("no account"); jwt.verify(token, resetSecret(rows[0].password_hash), { algorithms: ["HS256"] }); }
      catch { return res.status(400).json({ error: "reset_link_expired" }); }
      // The link came by email, so using it also proves the address. The old hash in WHERE keeps it to one use.
      const done = await db.query("UPDATE users SET password_hash = $2, session_version = session_version + 1, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 AND password_hash = $3 RETURNING id",
        [rows[0]!.id, await bcrypt.hash(password, SALT_ROUNDS), rows[0]!.password_hash]);
      if (done.rows.length) onSessionsEnded?.(rows[0]!.id);
      return done.rows.length ? res.json({ ok: true }) : res.status(400).json({ error: "reset_link_expired" });
    } catch (err: any) {
      logger.error({ err: err?.message }, "auth: reset error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  // ── GET /me ─────────────────────────────────────────────────────────────────
  router.get("/me", async (req: Request, res: Response) => {
    const header = req.headers.authorization ?? "";
    const token  = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: "missing_token" });
    }

    let payload: { uid: string; email?: string; sv?: number };
    try {
      payload = jwt.verify(token, jwtSecret, { algorithms: ["HS256"] }) as { uid: string; email?: string; sv?: number };
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }

    try {
      const { rows } = await db.query<{ id: string; email: string; display_name: string | null; created_at: string; email_verified_at: string | null; session_version?: number }>(
        "SELECT id, email, display_name, created_at, email_verified_at, session_version FROM users WHERE id = $1",
        [payload.uid],
      );
      const user = rows[0];
      if (!user) {
        return res.status(404).json({ error: "user_not_found" });
      }
      if ((payload.sv ?? 0) !== (user.session_version ?? 0)) return res.status(401).json({ error: "invalid_token" });
      return res.json({ id: user.id, email: user.email, displayName: user.display_name, createdAt: user.created_at, emailConfirmed: !!user.email_verified_at });
    } catch (err: any) {
      logger.error({ err: err.message }, "auth: me error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  return router;
}
