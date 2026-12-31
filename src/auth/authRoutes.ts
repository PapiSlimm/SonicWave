/**
 * authRoutes.ts — Self-hosted JWT auth endpoints (no Firebase/Google).
 *
 * POST /api/auth/register  — create account (email + password)
 * POST /api/auth/login     — returns a signed JWT
 * GET  /api/auth/me        — returns the current user (requires Bearer token)
 */
import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { Db } from "../db/pg.js";
import { claimFounderSeat } from "../billing/founders.js";
import type { logger as _logger } from "../lib/logger.js";

export interface AuthRoutesDeps {
  db:        Db;
  jwtSecret: string;
  logger:    typeof _logger;
  /** Called after a new account is saved. */
  onRegistered?: () => void;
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

export function createAuthRoutes({ db, jwtSecret, logger, onRegistered }: AuthRoutesDeps): Router {
  const router = Router();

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
      const { rows } = await db.query<{ id: string; email: string; display_name: string | null }>(
        `INSERT INTO users (email, password_hash, display_name, created_at)
         VALUES ($1, $2, $3, now())
         RETURNING id, email, display_name`,
        [email, passwordHash, typeof displayName === "string" ? displayName.slice(0, 80) : null],
      );
      const user = rows[0]!;

      const token = jwt.sign({ uid: user.id, email: user.email }, jwtSecret, { expiresIn: TOKEN_TTL });

      logger.info({ uid: user.id }, "auth: new user registered");
      onRegistered?.();
      // The account is already saved, so a failure here must not turn into a failed sign-up.
      const founder = await claimFounderSeat(db, user.id).catch((err: any) => { logger.error({ err: err?.message }, "founder seat failed"); return false; });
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
      const { rows } = await db.query<{ id: string; email: string; password_hash: string; display_name: string | null }>(
        "SELECT id, email, password_hash, display_name FROM users WHERE lower(email) = $1",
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

      const token = jwt.sign({ uid: user.id, email: user.email }, jwtSecret, { expiresIn: TOKEN_TTL });

      logger.info({ uid: user.id }, "auth: user logged in");
      return res.json({ token, user: { id: user.id, email: user.email, displayName: user.display_name } });
    } catch (err: any) {
      logger.error({ err: err.message }, "auth: login error");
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

    let payload: { uid: string; email?: string };
    try {
      payload = jwt.verify(token, jwtSecret) as { uid: string; email?: string };
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }

    try {
      const { rows } = await db.query<{ id: string; email: string; display_name: string | null; created_at: string }>(
        "SELECT id, email, display_name, created_at FROM users WHERE id = $1",
        [payload.uid],
      );
      const user = rows[0];
      if (!user) {
        return res.status(404).json({ error: "user_not_found" });
      }
      return res.json({ id: user.id, email: user.email, displayName: user.display_name, createdAt: user.created_at });
    } catch (err: any) {
      logger.error({ err: err.message }, "auth: me error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  return router;
}
