/**
 * SonicWave Studio static hosting (L100.2).
 *
 * The studio is served from the API origin so it needs no CORS, and the strict
 * CSP below keeps it to its own scripts: no inline script, no third-party hosts.
 * `ws:`/`wss:` are allowed for the live project-update socket (Socket.IO).
 */
import express, { type Express } from "express";
import path from "node:path";

export const STUDIO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "connect-src 'self' ws: wss:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'self'";

export function mountStudio(app: Express, dir = path.join(process.cwd(), "studio")): void {
  app.use("/studio", (_req, res, next) => {
    res.setHeader("Content-Security-Policy", STUDIO_CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  }, express.static(dir));
}
