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
import type { logger as _logger } from "../lib/logger.js";

export interface AuthRoutesDeps {
  db:        Db;
  jwtSecret: string;
  logger:    typeof _logger;
}

const SALT_ROUNDS = 12;
const TOKEN_TTL   = "7d";

export function createAuthRoutes({ db, jwtSecret, logger }: AuthRoutesDeps): Router {
  const router = Router();

  // ── POST /register ──────────────────────────────────────────────────────────
  router.post("/register", async (req: Request, res: Response) => {
    const { email, password, displayName } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: "email_and_password_required" });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ error: "password_too_short" });
    }

    try {
      const { rows: existing } = await db.query<{ id: string }>(
        "SELECT id FROM users WHERE email = $1",
        [email.toLowerCase()],
      );
      if (existing.length > 0) {
        return res.status(409).json({ error: "email_already_registered" });
      }

      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
      const { rows } = await db.query<{ id: string; email: string; display_name: string | null }>(
        `INSERT INTO users (email, password_hash, display_name, created_at)
         VALUES ($1, $2, $3, now())
         RETURNING id, email, display_name`,
        [email.toLowerCase(), passwordHash, displayName ?? null],
      );
      const user = rows[0]!;

      const token = jwt.sign({ uid: user.id, email: user.email }, jwtSecret, { expiresIn: TOKEN_TTL });

      logger.info({ uid: user.id }, "auth: new user registered");
      return res.status(201).json({ token, user: { id: user.id, email: user.email, displayName: user.display_name } });
    } catch (err: any) {
      logger.error({ err: err.message }, "auth: register error");
      return res.status(500).json({ error: "internal_error" });
    }
  });

  // ── POST /login ─────────────────────────────────────────────────────────────
  router.post("/login", async (req: Request, res: Response) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: "email_and_password_required" });
    }

    try {
      const { rows } = await db.query<{ id: string; email: string; password_hash: string; display_name: string | null }>(
        "SELECT id, email, password_hash, display_name FROM users WHERE email = $1",
        [email.toLowerCase()],
      );
      const user = rows[0];
      if (!user) {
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
