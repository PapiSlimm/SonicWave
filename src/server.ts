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
import { createDb, applyStatePatch, makeWebhookStore, makeProjectAuthz } from "./db/pg.ts";
import { runMigrations } from "./db/migrate.ts";
import { checkReady, checkLive } from "./http/health.ts";
import { createRoutes } from "./http/routes.ts";
import { initCollaborationGateway } from "./realtime/wsServer.ts";
import { handleStripeEvent, defaultPlanForPrice } from "./billing/webhookHandler.ts";
import { createRenderWorker } from "./audio/renderWorker.ts";
import { createS3StorageFromEnv } from "./storage/s3.ts";
import { createFeedIntake } from "./ecosystem/v12-feed-intake.ts";
import { createMusicGen } from "./ai/musicGen.ts";
import { makeJwtVerify } from "./middleware/auth.ts";
import { createAuthRoutes } from "./auth/authRoutes.ts";

const config = loadConfig(process.env); // THROWS if misconfigured — intended.

async function main() {
  const db       = await createDb(config.databaseUrl!);
  await runMigrations(db);
  const redis    = new IORedis(config.redisUrl!, { maxRetriesPerRequest: null });
  const subRedis = redis.duplicate();

  // ── Self-hosted JWT auth (no Firebase/Google) ───────────────────────────────
  const jwtSecret = config.jwtSecret ?? process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error("[server] JWT_SECRET is not set. Add it to your environment variables.");
  }
  const verifyToken = makeJwtVerify(jwtSecret);

  const stripe = config.stripeSecretKey ? new Stripe(config.stripeSecretKey) : undefined;

  const app        = express();
  const httpServer = createServer(app);

  // ── Waitlist is public: open CORS for this one path, ahead of the allow-list ─
  app.use("/api/v1/waitlist", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // ── CORS ────────────────────────────────────────────────────────────────────
  app.use((req, res, next) => {
    const origin = req.headers.origin ?? "";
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
  app.post("/api/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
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
      await handleStripeEvent(event as any, {
        ...store,
        // SW-014/SW-015: use the canonical price-ID → plan map (no more hardcoded fragments).
        planForPrice: (priceId, nickname) => defaultPlanForPrice(priceId, nickname),
        logger,
      });
      res.json({ received: true });
    } catch (err: any) {
      logger.error({ err: err.message }, "Webhook handler error");
      res.status(500).json({ error: "handler_error" });
    }
  });

  // ── V12 ecosystem feed intake — raw-body HMAC, before express.json ─────────
  app.use("/api/ecosystem/feed", createFeedIntake({ serviceId: "sonicwave" }));

  app.use(express.json({ limit: "2mb" }));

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

  // ── Auth routes (register / login / me — no Google dependency) ─────────────
  app.use("/api/auth", createAuthRoutes({ db, jwtSecret, logger }));

  app.get("/", (_req, res) => res.json({
    service:  "SonicWave API",
    version:  process.env.npm_package_version ?? "1.0.0",
    status:   "ok",
    docs:     "/health/ready",
  }));

  // ── Health probes ───────────────────────────────────────────────────────────
  app.get("/health/live",  (_req, res) => { const r = checkLive(); res.status(r.status).json(r.body); });
  app.get("/health/ready", async (_req, res) => {
    const r = await checkReady({ pingDb: () => db.ping(), pingRedis: async () => { await redis.ping(); } });
    res.status(r.status).json(r.body);
  });

  // ── S3-compatible storage ───────────────────────────────────────────────────
  // Reads: STORAGE_BUCKET, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
  // Optional: AWS_ENDPOINT_URL (R2/MinIO), STORAGE_PUBLIC_URL (CDN prefix)
  const storage = createS3StorageFromEnv();

  // ── All REST routes ─────────────────────────────────────────────────────────
  const audioQueue = new Queue("audio-processing", { connection: redis });
  const authz      = makeProjectAuthz(db);

  app.use(createRoutes({
    db,
    storage,
    config,
    audioQueue,
    verifyToken,
    stripe,
    logger,
  }));

  // ── AI music generation ─────────────────────────────────────────────────────
  app.use(createMusicGen({
    db,
    verifyToken,
    getProjectOwner: authz.getProjectOwner,
    isCollaborator:  authz.isCollaborator,
    logger,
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

  // ── Socket.IO ───────────────────────────────────────────────────────────────
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigins, methods: ["GET", "POST"], credentials: true },
  });
  io.adapter(createAdapter(redis, subRedis));

  initCollaborationGateway(io, {
    verifyToken,
    getProjectOwner:  authz.getProjectOwner,
    isCollaborator:   authz.isCollaborator,
    logger,
    loadDocUpdate: async (pid) => {
      const { rows } = await db.query<{ ydoc: Buffer | null }>(
        "SELECT ydoc FROM project_states WHERE project_id = $1", [pid],
      );
      return rows[0]?.ydoc ? new Uint8Array(rows[0].ydoc) : null;
    },
    saveDocUpdate: async (pid, update) => {
      await db.query(
        "UPDATE project_states SET ydoc = $1, updated_at = now() WHERE project_id = $2",
        [Buffer.from(update), pid],
      );
    },
  });

  // ── Audio render worker ─────────────────────────────────────────────────────
  createRenderWorker(
    (await import("bullmq")).Worker,
    redis,
    {
      storage,
      loadProjectMix: async (pid) => {
        const { rows } = await db.query<{ state: any }>(
          "SELECT state FROM project_states WHERE project_id = $1", [pid],
        );
        return rows[0]?.state ?? { tracks: [] };
      },
    },
  );

  httpServer.listen(config.port, "0.0.0.0", () => {
    logger.info({ port: config.port, env: config.nodeEnv }, "SonicWave server listening");
    logger.info({
      routes:   "all wired",
      auth:     "self-hosted JWT (no Firebase)",
      stripe:   !!stripe,
      minimax:  !!(config.minimaxApiKey && config.minimaxApiKey !== "PENDING"),
      storage:  "s3-compatible",
      corsOrigins: config.corsOrigins,
    }, "Service ready");
  });
}

main().catch((err) => {
  logger.error({ err: err.message }, "Fatal boot error");
  process.exit(1);
});
