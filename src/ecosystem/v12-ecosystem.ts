/**
 * v12-ecosystem.ts — SonicWave's node in V12 Ecosystem Connect (2026-12).
 *
 * SonicWave already verifies self-hosted HS256 JWTs via makeJwtVerify(jwtSecret)
 * with NO database lookup, so once SonicWave's JWT_SECRET equals the ecosystem's
 * shared secret, a handoff token minted by SonicStream's /api/ecosystem/sso
 * verifies here directly and req.user is populated — that IS the SSO. This router
 * only adds the symmetric, read-only ecosystem surface:
 *
 *   GET /api/ecosystem/apps    — the shared V12 app registry (public).
 *   GET /api/ecosystem/whoami  — confirm an ecosystem token resolves here
 *                                (Bearer, verified with the shared secret).
 *
 * Purely additive: it mounts alongside the existing /api/ecosystem/feed intake
 * and changes nothing about SonicWave's own auth or routes.
 */
import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";

export interface V12App {
  slug: string;
  name: string;
  category: string;
  url: string;
  blurb: string;
}

// Keep slugs identical across the ecosystem — they are the shared entitlement key.
export const V12_APPS: V12App[] = [
  { slug: "sonicstream", name: "SonicStream",         category: "Creator",      url: "https://v12sonicstream.com",                  blurb: "Music, marketplace & creator business OS." },
  { slug: "sonicwave",   name: "SonicWave",           category: "Studio",       url: "https://sonicwave.onrender.com",              blurb: "AI music production DAW." },
  { slug: "sonicvisual", name: "Sonic Visual",        category: "Studio",       url: "https://v12-sonicvisual.onrender.com",        blurb: "AI video & visual generation." },
  { slug: "sonicdesign", name: "Sonic Design Studio", category: "Studio",       url: "https://v12-sonicdesign-studio.onrender.com", blurb: "Design & brand studio." },
  { slug: "datavist",    name: "DataVist",            category: "Intelligence", url: "https://datavist.onrender.com",               blurb: "Data & analytics intelligence." },
  { slug: "sociofy",     name: "Sociofy",             category: "Social",       url: "https://sociofy.onrender.com",                blurb: "Social growth platform." },
  { slug: "nexion",      name: "Nexion",              category: "Platform",     url: "https://nexion-platform.onrender.com",        blurb: "Nexion platform." },
  { slug: "ceos",        name: "CEOS",                category: "Business",     url: "https://ceos.onrender.com",                   blurb: "Executive operations suite." },
  { slug: "orion",       name: "Orion Prime",         category: "AIOS",         url: "https://orion-prime.onrender.com",            blurb: "Governed AI agent operating system." },
  { slug: "v12os",       name: "V12 OS",              category: "Core",         url: "https://v12-os.onrender.com",                 blurb: "The V12 operating core." },
  { slug: "apexatlas",   name: "V12 Apex Atlas",      category: "Intelligence", url: "https://v12-apex-atlas.onrender.com",         blurb: "Market intelligence atlas." },
  { slug: "nrgos",       name: "NRG-OS",              category: "Core",         url: "https://nrg-os.onrender.com",                 blurb: "Operations OS." },
  { slug: "bstagent",    name: "BST Agent",           category: "Finance",      url: "https://bst-agent-of-v12.onrender.com",       blurb: "Automated trading agent." },
  { slug: "imperium",    name: "Imperium",            category: "Game",         url: "https://imperium-client.onrender.com",        blurb: "Strategy game." },
  { slug: "radiusiq",    name: "RadiusIQ",            category: "Marketing",    url: "https://radiusiq-staging.onrender.com",       blurb: "Proximity marketing." },
  { slug: "rbgrand",     name: "R&B Grand Event Center", category: "Events",    url: "https://rbgrand-web.onrender.com",            blurb: "Event center & bookings." },
  { slug: "showcasehub", name: "Showcase Hub",        category: "Showcase",     url: "https://showcasehub.onrender.com",            blurb: "Ecosystem showcase hub." },
];

export interface EcosystemDeps {
  /** The shared ecosystem JWT secret (same value across all SSO apps). */
  jwtSecret: string;
}

export function createEcosystemRoutes({ jwtSecret }: EcosystemDeps): Router {
  const router = Router();

  router.get("/apps", (_req: Request, res: Response) => {
    res.json({ apps: V12_APPS });
  });

  router.get("/whoami", (req: Request, res: Response) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: "missing_token" });
    try {
      const payload = jwt.verify(token, jwtSecret) as { uid: string; email?: string };
      if (!payload?.uid) return res.status(401).json({ error: "invalid_token" });
      return res.json({ uid: payload.uid, email: payload.email ?? null, app: "sonicwave" });
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }
  });

  return router;
}
