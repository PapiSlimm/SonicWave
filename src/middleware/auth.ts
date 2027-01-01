/**
 * auth.ts — Bearer-token middleware + self-hosted HS256 JWT verification.
 *
 * Expects a Bearer token in the Authorization header. Attaches
 * req.user = { uid, email } on success; responds 401 on failure.
 *
 * Designed for dependency-injection: makeAuthMiddleware accepts any
 * verifyFn so tests can swap in a fake. server.ts passes makeJwtVerify(secret).
 * (Firebase / firebase-admin was removed in L100.1 — no Google dependency.)
 */
import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { logger } from "../lib/logger.js";

export interface AuthUser {
  uid: string;
  email?: string;
}

// Augment Express so downstream handlers see req.user without casts.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export type VerifyTokenFn = (token: string) => Promise<AuthUser>;

/**
 * Factory: create an Express middleware that uses `verify` to validate
 * the Bearer token. Attaches req.user on success.
 */
export function makeAuthMiddleware(verify: VerifyTokenFn) {
  return async function authMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const header = req.headers.authorization ?? "";
    const token  = header.startsWith("Bearer ") ? header.slice(7) : null;

    if (!token) {
      res.status(401).json({ error: "missing_token" });
      return;
    }

    try {
      req.user = await verify(token);
      next();
    } catch (err: any) {
      // A database outage is not a bad token: 503 keeps the member signed in and lets the client retry.
      if (err?.code === "SESSION_CHECK_UNAVAILABLE") {
        logger.error({ component: "auth" }, "auth: session check unavailable");
        res.status(503).json({ error: "auth_unavailable" });
        return;
      }
      logger.warn({ err: err?.message }, "auth: token verification failed");
      res.status(401).json({ error: "invalid_token" });
    }
  };
}

/**
 * makeJwtVerify — factory for self-hosted HS256 JWT verification.
 * Returns a VerifyTokenFn compatible with makeAuthMiddleware.
 *
 * `currentSession` returns the account's session number, or null when the account is gone.
 * A password reset raises it, which ends every earlier sign-in (L106.0).
 *
 * Usage:
 *   const verifyToken = makeJwtVerify(process.env.JWT_SECRET!);
 *   app.use('/api', makeAuthMiddleware(verifyToken));
 */
export function makeJwtVerify(secret: string, currentSession?: (uid: string) => Promise<number | null>): VerifyTokenFn {
  return async function verifyJwtToken(token: string): Promise<AuthUser> {
    // Pin the algorithm: never let the token choose how it is verified.
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] }) as { uid: string; email?: string; sv?: number };
    if (!payload?.uid) throw new Error("invalid_jwt_payload");
    if (currentSession) {
      let current: number | null;
      try { current = await currentSession(payload.uid); }
      catch { throw Object.assign(new Error("session check unavailable"), { code: "SESSION_CHECK_UNAVAILABLE" }); }
      if (current === null || (payload.sv ?? 0) !== current) throw new Error("session_revoked");
    }
    return { uid: payload.uid, email: payload.email };
  };
}
