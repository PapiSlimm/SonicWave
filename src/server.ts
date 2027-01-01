/**
 * SonicWave — production server bootstrap.
 *
 * Auth:    Self-hosted JWT (jsonwebtoken + bcrypt) — no Firebase/Google dependency.
 * Storage: S3-compatible via createS3StorageFromEnv() — works with AWS S3,
 *          Cloudflare R2 (set AWS_ENDPOINT_URL), or MinIO. No GCS dependency.
 * AI:      MiniMax music generation (MINIMAX_API_KEY) — no Gemini/Google AI.
 */
import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import IORedis from "ioredis";
import Stripe from "stripe";
import { Queue } from "bullmq";
import { logger } from "./lib/logger.ts";
import { loadConfig } from "./config/index.ts";
import { createDb, makeWebhookStore, makeProjectAuthz, withTransaction } from "./db/pg.ts";
import { runMigrations, migrationManifest } from "./db/migrate.ts";
import { version as releaseVersion } from "../package.json";
import { createReadinessProbe, checkLive } from "./http/health.ts";
import { createRoutes } from "./http/routes.ts";
import { initCollaborationGateway } from "./realtime/wsServer.ts";
import { handleStripeEvent, defaultPlanForPrice } from "./billing/webhookHandler.ts";
import { createRenderWorker } from "./audio/renderWorker.ts";
import { RenderFailure } from "./audio/renderReliability.ts";
import { saveRenderReceipt } from "./db/renderReceipts.ts";
import { canUseProject } from "./db/projectAccess.ts";
import { createS3StorageFromEnv } from "./storage/s3.ts";
import { createFeedIntake } from "./ecosystem/v12-feed-intake.ts";
import { createLinkRoutes, logEcosystemCheck, notifyEcosystem } from "./ecosystem/links.ts";
import { createMusicGen } from "./ai/musicGen.ts";
import { createAceStep } from "./ai/aceStep.ts";
import { makeCreditStore } from "./billing/aiCredits.ts";
import { makeJwtVerify } from "./middleware/auth.ts";
import { createAuthRoutes } from "./auth/authRoutes.ts";
import { checkMail } from "./auth/mail.ts";
import { rateLimit, redisRateStore } from "./security/rateLimit.ts";
import { mergeAndSaveDoc } from "./realtime/docStore.ts";
import { buildProjectMix } from "./audio/projectMix.ts";
import { loadMixPolicy } from "./audio/projectPolicy.ts";
import { securityHeaders } from "./http/securityHeaders.ts";
import { mountStudio } from "./http/studio.ts";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

const config = loadConfig(process.env); // THROWS if misconfigured — intended.

async function main() {
  const db       = await createDb(config.databaseUrl!);
  await runMigrations(db);
  const release = Object.freeze({ service: "SonicWave API", version: releaseVersion, migrationDigest: migrationManifest().digest });
  const redis    = new IORedis(config.redisUrl!, { maxRetriesPerRequest: null });
  const subRedis = redis.duplicate();
  // Job API commands use a bounded connection so an outage fails fast; the worker keeps the unlimited-retry one.
  const apiRedis = redis.duplicate({ maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 2500 } as any);
  const renderShutdown = new AbortController();
  let stopping = false;
  for (const client of [redis, subRedis, apiRedis]) client.on("error", () => logger.warn({ component: "redis" }, "Redis connection error"));

  // ── Self-hosted JWT auth (no Firebase/Google) ───────────────────────────────
  const jwtSecret = config.jwtSecret ?? process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error("[server] JWT_SECRET is not set. Add it to your environment variables.");
  }
  const verifyToken = makeJwtVerify(jwtSecret, async (uid) => {
    const { rows } = await db.query<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [uid]);
    return rows[0] ? Number(rows[0].session_version) : null;
  });

  const stripe = config.stripeSecretKey ? new Stripe(config.stripeSecretKey) : undefined;

  const app        = express();
  const httpServer = createServer(app);

  // Behind Render's proxy: without this req.ip is the proxy for everyone and
  // every rate limit would be shared by all users.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(securityHeaders);
  const rlStore = redisRateStore(redis as any);
  const limit = (name: string, windowSec: number, max: number, key?: (r: any) => string, perIp = true) =>
    rateLimit(rlStore, { name, windowSec, max, key, perIp }, logger);

  // ── Waitlist is public: open CORS for this one path, ahead of the allow-list ─
  app.use("/api/v1/waitlist", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // Draining: refuse new work once shutdown starts (probes stay answerable).
  app.use((req, res, next) => {
    if (stopping && req.path !== "/health/live" && req.path !== "/health/ready" && req.path !== "/health/release") return res.status(503).json({ error: "service_draining" });
    next();
  });

  // ── CORS ────────────────────────────────────────────────────────────────────
  app.use((req, res, next) => {
    const origin = req.headers.origin ?? "";
    res.vary("Origin");
    // L100.7: a browser Origin that is neither allow-listed nor this service's own
    // origin (Studio and /launch are served from here) is refused. The public
    // waitlist keeps its own open CORS above. No Origin header (curl, Stripe) passes.
    if (origin && config.corsOrigins.length > 0 && !config.corsOrigins.includes(origin) && !req.path.startsWith("/api/v1/waitlist")) {
      let sameOrigin = false;
      try { sameOrigin = new URL(origin).host === req.headers.host; } catch { /* malformed Origin is refused below */ }
      if (!sameOrigin) return res.status(403).json({ error: "origin_not_allowed" });
    }
    if (config.corsOrigins.length === 0 || config.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin",  origin || "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-V12-App-Id");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // ── Stripe webhook — RAW BODY before express.json ──────────────────────────
  // Canonical path + the legacy one (routes.ts used to serve it behind express.json,
  // where the raw body was already gone and every signature check failed).
  app.post(["/api/webhooks/stripe", "/api/billing/webhook"], express.raw({ type: "application/json" }), async (req, res) => {
    if (!stripe || !config.stripeWebhookSecret) return res.status(503).json({ error: "not_configured" });
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"] as string,
        config.stripeWebhookSecret,
      );
    } catch (err: any) {
      return res.status(400).send(`Webhook signature failed: ${err.message}`);
    }
    try {
      const store = makeWebhookStore(db);
      const result = await handleStripeEvent(event as any, {
        ...store,
        // Exact price-ID -> plan map. Unknown price => null => handler throws => Stripe retries.
        planForPrice: (priceId, nickname) => defaultPlanForPrice(priceId, nickname),
        credits: makeCreditStore((fn) => withTransaction(db, (tx) => fn(tx.query.bind(tx)))),
        logger,
      });
      if (!result.duplicate && event.type === "customer.subscription.created" && result.action?.startsWith("entitlement:") && result.action !== "entitlement:FREE") {
        notifyEcosystem(logger, "sonicwave.subscription.started", { plan: result.action.slice(12) });
      }
      res.json({ received: true });
    } catch (err: any) {
      logger.error({ err: err.message }, "Webhook handler error");
      res.status(500).json({ error: "handler_error" });
    }
  });

  // ── V12 ecosystem feed intake — raw-body HMAC, before express.json ─────────
  app.use("/api/ecosystem/feed", createFeedIntake({ serviceId: "sonicwave" }));

  app.use(express.json({ limit: "2mb" }));

  // ── Rate limits (Redis-backed, shared across instances) ─────────────────────
  const acct = (r: any) => String(r.body?.email ?? "").trim().toLowerCase().slice(0, 254);
  app.use("/api/auth/login",    limit("login-ip",    60,   20));
  app.use("/api/auth/login",    limit("login-acct",  900,  8, acct, false));   // per-account brute-force guard
  app.use("/api/auth/register", limit("register-ip", 3600, 10));
  app.use(["/api/auth/forgot-password", "/api/auth/resend-confirmation"], limit("auth-mail", 3600, 6)); // each one sends an email
  app.use("/api/auth/reset-password", limit("auth-reset", 900, 10));
  app.use("/api/auth",          limit("auth-all",    60,   60));
  app.use("/api/ai",            limit("ai",          60,   10));
  app.use("/api/upload",        limit("upload",      60,   30));
  app.use("/api/upload",        limit("upload-day",  86400, 300));  // stops one visitor filling the paid storage
  app.use("/api/jobs",          limit("jobs",        60,   30));
  app.use("/api/billing/create-checkout", limit("checkout", 60, 10));
  app.use("/api/billing/ai-credits", limit("ai-credits", 60, 10));
  app.use("/api/v1/waitlist",   limit("waitlist",    60,   10));

  // ── Launch-page waitlist (public, idempotent per email) ─────────────────────
  app.post("/api/v1/waitlist", async (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ error: "invalid_email" });
    }
    const source = String(req.body?.source ?? "launch-page").slice(0, 40);
    try {
      await db.query(
        "INSERT INTO waitlist (email, source) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING",
        [email, source],
      );
      res.status(201).json({ ok: true });
    } catch (err: any) {
      logger.error({ err: err?.message }, "waitlist insert failed");
      res.status(500).json({ error: "server_error" });
    }
  });

  // Socket.IO is created further down; routes reach it through this late-bound reference.
  let ioRef: Server | null = null;

  // ── Auth routes (register / login / me — no Google dependency) ─────────────
  app.use("/api/auth", createAuthRoutes({ db, jwtSecret, logger, publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${config.port}`, onRegistered: () => notifyEcosystem(logger, "sonicwave.member.joined", { via: "sonicwave" }),
    // A live editing connection outlives the token check, so it is closed as well.
    onSessionsEnded: (uid) => { void (async () => { for (const s of (await ioRef?.fetchSockets()) ?? []) if (s.data?.uid === uid) s.disconnect(true); })().catch((err: any) => logger.error({ err: err?.message }, "live connections not closed after password reset")); } }));

  // ── V12 links: sign-in from SonicStream, and V12 OS totals ──────────────────
  app.use("/api/ecosystem/handoff", limit("handoff", 60, 20));
  app.use("/api/ecosystem", createLinkRoutes({
    db, jwtSecret, logger,
    claimOnce: async (id, ttlSec) => (await apiRedis.set(id, "1", "EX", ttlSec, "NX")) === "OK",
  }));

  // ── SonicWave Studio (L100.2) — same origin as the API: no CORS, no token in URLs ──
  mountStudio(app);

  app.get("/", (_req, res) => res.json({
    service:  "SonicWave API",
    version:  release.version,
    status:   "ok",
    docs:     "/health/ready",
  }));

  // ── Health probes ───────────────────────────────────────────────────────────
  app.get("/health/release", (_req, res) => { res.setHeader("Cache-Control", "no-store"); res.json(release); });
  app.get("/health/live",  (_req, res) => { const r = checkLive(); res.status(r.status).json(r.body); });
  // /health/ready is registered after the render worker exists (it reports worker state).

  // ── S3-compatible storage ───────────────────────────────────────────────────
  // Reads: STORAGE_BUCKET, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
  // Optional: AWS_ENDPOINT_URL (R2/MinIO), STORAGE_PUBLIC_URL (CDN prefix)
  const storage = createS3StorageFromEnv();

  // ── All REST routes ─────────────────────────────────────────────────────────
  const audioQueue = new Queue("audio-processing", { connection: apiRedis, defaultJobOptions: { attempts: 3, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: { age: 86400, count: 500 }, removeOnFail: { age: 604800, count: 1000 } } });
  await audioQueue.waitUntilReady();
  await audioQueue.setGlobalConcurrency(config.renderGlobalConcurrency);
  const authz      = makeProjectAuthz(db);


  app.use(createRoutes({
    db,
    storage,
    config,
    audioQueue,
    verifyToken,
    stripe,
    logger,
    // Tell connected editors a newer saved version exists; drop a revoked collaborator's sockets.
    onProjectChanged: (pid, version) => { ioRef?.to(pid).emit("project_saved", { version }); },
    onCollaboratorRevoked: async (pid, uid) => {
      if (!ioRef) return;
      for (const s of await ioRef.in(pid).fetchSockets()) if (s.data?.uid === uid) s.disconnect(true);
    },
  }));

  // ── AI music generation ─────────────────────────────────────────────────────
  app.use(createMusicGen({
    db,
    verifyToken,
    getProjectOwner: authz.getProjectOwner,
    isCollaborator:  authz.isCollaborator,
    logger,
    onProjectChanged: (pid) => { ioRef?.to(pid).emit("project_saved", {}); },
    withTx: (fn) => withTransaction(db, (tx) => fn(tx.query.bind(tx))),
    // SW-015: resolve the user's current plan from the entitlements table.
    getUserPlan: async (uid) => {
      const { rows: [ent] } = await db.query<{ plan: string }>(
        "SELECT plan FROM entitlements WHERE user_id = $1",
        [uid],
      );
      // If no entitlement row exists the user has never subscribed — treat as FREE.
      const p = ent?.plan ?? "FREE";
      return p as import("./billing/webhookHandler.ts").Plan;
    },
  }));

  // ── Pay-per-song AI music (ACE-Step, L103.0) — off until FAL_KEY is set ─────
  app.use(createAceStep({
    db, verifyToken, logger, stripe,
    getProjectOwner: authz.getProjectOwner,
    isCollaborator:  authz.isCollaborator,
    onProjectChanged: (pid) => { ioRef?.to(pid).emit("project_saved", {}); },
    withTx: (fn) => withTransaction(db, (tx) => fn(tx.query.bind(tx))),
    paymentsReady: !!config.stripeWebhookSecret,
    corsOrigins: config.corsOrigins,
    falKey: config.falKey,
    minimaxReady: !!(config.minimaxApiKey && config.minimaxApiKey !== "PENDING"),
  }));

  // ── Socket.IO ───────────────────────────────────────────────────────────────
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigins, methods: ["GET", "POST"], credentials: true },
  });
  io.adapter(createAdapter(redis, subRedis));
  ioRef = io;

  initCollaborationGateway(io, {
    verifyToken,
    getProjectOwner:  authz.getProjectOwner,
    isCollaborator:   authz.isCollaborator,
    logger,
    loadDocUpdate: async (pid) => {
      const { rows } = await db.query<{ ydoc: Buffer | null }>(
        "SELECT ydoc FROM project_states WHERE project_id = $1", [pid],
      );
      return rows[0]?.ydoc && rows[0].ydoc.length > 0 ? new Uint8Array(rows[0].ydoc) : null;
    },
    // MERGE under a row lock (never overwrite) — safe with several instances.
    saveDocUpdate: (pid, update) => mergeAndSaveDoc(db, pid, update),
  });

  // ── Audio render worker ─────────────────────────────────────────────────────
  // Storage port for the worker: uploads come from S3; AI tracks live in Postgres.
  const storagePort = {
    upload: (localPath: string, key: string) => storage.upload(localPath, key),
    fetchToLocal: async (src: string): Promise<string> => {
      if (!src.startsWith("ai:")) return storage.fetchToLocal(src);
      const id = src.slice(3);
      const { rows } = await db.query<{ bytes: Buffer }>("SELECT bytes FROM generated_tracks WHERE id = $1", [id]);
      if (!rows[0]) throw new Error(`ai track not found: ${id}`);
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sw-ai-"));
      const file = path.join(dir, `${id}.mp3`);
      await fsp.writeFile(file, rows[0].bytes);
      return file;
    },
  };

  const worker = createRenderWorker(
    (await import("bullmq")).Worker,
    redis,
    {
      storage: storagePort,
      concurrency: Math.min(2, config.renderGlobalConcurrency),
      timeoutMs: config.renderTimeoutMs,
      signal: renderShutdown.signal,
      authorizePublish: (pid, uid) => canUseProject(db, pid, uid),
      persistResult: (pid, uid, id, version, result) => saveRenderReceipt(db, pid, uid, id, version, result),
      // L100.1: the mix is built under an ownership policy — every clip must be a
      // member's upload or an AI track of this project's members, else the render fails.
      loadProjectMix: async (pid, expectedVersion) => {
        const { rows } = await db.query<{ state: any; version: number }>(
          "SELECT state, version FROM project_states WHERE project_id = $1", [pid],
        );
        // The studio renders the exact saved version it shows; a newer save aborts the job.
        if (expectedVersion !== undefined && rows[0] && Number(rows[0].version) !== expectedVersion)
          throw new RenderFailure("render_version_changed");
        const state = rows[0]?.state ?? { tracks: [] };
        const policy = await loadMixPolicy(db, pid, state);
        if (!policy) throw new RenderFailure("project_not_found");
        return buildProjectMix(state, policy);
      },
    },
  );
  worker.on("error", () => logger.error({ component: "render_worker" }, "Render worker error"));

  // One authoritative readiness route: PostgreSQL, Redis, object storage (HeadBucket) and the worker.
  const readiness = createReadinessProbe({
    pingDb: () => db.ping(),
    pingRedis: async () => { await apiRedis.ping(); },
    pingStorage: () => storage.ping(),
    pingWorker: async () => { if (!worker.isRunning()) throw new Error("worker unavailable"); },
  }, 1000, 3000, (f) => logger.warn({ component: "readiness", check: f.check, reason: f.reason }, "Readiness check failing"));
  app.get("/health/ready", async (_req, res) => {
    if (stopping) return res.status(503).json({ ready: false, checks: { draining: "fail" } });
    const r = await readiness();
    res.status(r.status).json(r.body);
  });

  // Graceful stop: refuse new work, stop taking jobs, interrupt after 20 s (job retries), exit within 35 s.
  const stop = async () => {
    const abortTimer = setTimeout(() => renderShutdown.abort(new RenderFailure("render_interrupted", true)), 20000);
    abortTimer.unref();
    try {
      await Promise.allSettled([worker.close(), new Promise<void>((resolve) => io.close(() => resolve()))]);
      await audioQueue.close();
      await Promise.allSettled([redis.quit(), subRedis.quit(), apiRedis.quit(), db.end()]);
    } finally { clearTimeout(abortTimer); }
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    const timer = setTimeout(() => { renderShutdown.abort(new RenderFailure("render_interrupted", true)); process.exit(1); }, 35000);
    timer.unref();
    stop().then(() => { clearTimeout(timer); process.exit(0); }, () => process.exit(1));
  });

  httpServer.listen(config.port, process.env.SONICWAVE_BIND_LOOPBACK === "1" ? "127.0.0.1" : "0.0.0.0", () => {
    logger.info({ port: config.port, env: config.nodeEnv }, "SonicWave server listening");
    logger.info({
      routes:   "all wired",
      auth:     "self-hosted JWT (no Firebase)",
      stripe:   !!stripe,
      minimax:  !!(config.minimaxApiKey && config.minimaxApiKey !== "PENDING"),
      aceStep:  !!(config.falKey && config.falKey !== "PENDING"),
      storage:  "s3-compatible",
      corsOrigins: config.corsOrigins,
    }, "Service ready");
    void logEcosystemCheck(logger);
    void checkMail().then((state) => (state === "OK" ? logger.info : logger.error).call(logger, {}, `[email] ${state}`));
  });
}

main().catch((err) => {
  logger.error({ err: err.message }, "Fatal boot error");
  process.exit(1);
});
