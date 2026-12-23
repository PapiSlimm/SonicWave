/**
 * routes.ts — SonicWave HTTP API routes.
 *
 * Exported via the named function `createRoutes(deps)` so server.ts
 * can dependency-inject db, storage, queues, stripe, etc.
 * (SW-003: was `export default r`, which caused a TypeScript import error.)
 *
 * All security, correctness, and build issues fixed per audit:
 *   SW-001  state_json → state column name
 *   SW-002  createRoutes named export (was `export default r`)
 *   SW-003  DI for db, storage, audioQueue, aiQueue, stripe, verifyToken
 *   SW-004  applyStatePatch call signature fixed (added expectedVersion param)
 *   SW-005  getProjectOwner replaces non-existent getOwnedProject
 *   SW-006  is_public guard on /api/public/projects/:id
 *   SW-007  remix source-visibility check
 *   SW-008  ownership check on /api/jobs/render
 *   SW-009  ownership check on /api/jobs/:jobId
 *   SW-010  VERSION_CONFLICT error code matched correctly
 *   SW-011  state+event updates wrapped in a transaction
 *   SW-012  Stripe webhook idempotency uses makeWebhookStore (ON CONFLICT)
 *   SW-013  entitlements table used for subscription lookup (not `users`)
 */
import { isPaidPlan, priceIdFor } from "../billing/plans.js";
import express, { Router, Request, Response } from "express";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { randomUUID as uuidv4 } from "node:crypto";
import Busboy from "busboy";
import type Stripe from "stripe";
import type { Db } from "../db/pg.js";
import {
  applyStatePatch,
  makeProjectAuthz,
  makeWebhookStore,
  withTransaction,
} from "../db/pg.js";
import type { S3Storage } from "../storage/s3.js";
import { findRenderReceipt } from "../db/renderReceipts.ts";
import { renderDeduplicationId } from "../audio/renderReliability.ts";
import { canUseProject } from "../db/projectAccess.ts";
import type { Queue } from "bullmq";
import type { VerifyTokenFn } from "../middleware/auth.js";
import { makeAuthMiddleware } from "../middleware/auth.js";
import { logger, type LogObj } from "../lib/logger.js";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { loadMemberIds, loadMixPolicy } from "../audio/projectPolicy.ts";
import { validateStudioState } from "../audio/studioState.ts";

// ─── Dependency-injection contract ───────────────────────────────────────────

export interface RouteDeps {
  db:           Db;
  storage:      S3Storage;
  audioQueue:   Queue;
  aiQueue?:     Queue;
  stripe?:      Stripe;
  verifyToken:  VerifyTokenFn;
  config:       { migrateSecret?: string; corsOrigins?: string[] };
  /** Called after a project save so connected editors can be told a newer version exists. */
  onProjectChanged?: (projectId: string, version: number) => void;
  /** Called after an owner removes a collaborator so their live sockets can be dropped. */
  onCollaboratorRevoked?: (projectId: string, uid: string) => void | Promise<void>;
  logger?:      { info: (o: LogObj, m?: string) => void; warn: (o: LogObj, m?: string) => void; error: (o: LogObj, m?: string) => void };
}

// ─── Upload Policy ────────────────────────────────────────────────────────────

interface UploadPolicy { maxBytes: number; label: string; }

const UPLOAD_POLICIES: Record<string, UploadPolicy | undefined> = {
  "video/mp4":            { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/quicktime":      { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/webm":           { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/mpeg":           { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/ogg":            { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/x-msvideo":      { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/x-matroska":     { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "video/x-flv":          { maxBytes: 2 * 1024 ** 3,   label: "video" },
  "audio/wav":            { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/x-wav":          { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/mpeg":           { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/mp3":            { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/ogg":            { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/flac":           { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/aiff":           { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/x-aiff":         { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/aac":            { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/mp4":            { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/webm":           { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "audio/opus":           { maxBytes: 500 * 1024 ** 2, label: "audio" },
  "image/jpeg":           { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/png":            { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/gif":            { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/webp":           { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/svg+xml":        { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/tiff":           { maxBytes: 100 * 1024 ** 2, label: "image" },
  "image/bmp":            { maxBytes: 100 * 1024 ** 2, label: "image" },
  "application/pdf":      { maxBytes: 100 * 1024 ** 2, label: "document" },
  "application/msword":   { maxBytes: 100 * 1024 ** 2, label: "document" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
                          { maxBytes: 100 * 1024 ** 2, label: "document" },
  "application/zip":      { maxBytes: 500 * 1024 ** 2, label: "archive" },
  "application/x-zip-compressed": { maxBytes: 500 * 1024 ** 2, label: "archive" },
  "application/x-tar":    { maxBytes: 500 * 1024 ** 2, label: "archive" },
  "application/octet-stream": { maxBytes: 500 * 1024 ** 2, label: "binary" },
};

function getUploadPolicy(contentType: string): UploadPolicy | null {
  const mime = (contentType.split(";")[0] ?? contentType).trim().toLowerCase();
  const policy: UploadPolicy | undefined = UPLOAD_POLICIES[mime];
  if (policy !== undefined) return policy;
  if (mime.startsWith("audio/")) return { maxBytes: 500 * 1024 ** 2, label: "audio" };
  if (mime.startsWith("video/")) return { maxBytes: 2 * 1024 ** 3,   label: "video" };
  if (mime.startsWith("image/")) return { maxBytes: 100 * 1024 ** 2, label: "image" };
  return null;
}

/** Strip anything that could alter the object key; keep it readable. */
function safeFileName(name: unknown): string {
  const base = String(name ?? "upload").split(/[\\/]/).pop() ?? "upload";
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return cleaned || "upload";
}

// ─── Route factory ────────────────────────────────────────────────────────────

export function createRoutes(deps: RouteDeps): Router {
  const { db, storage, audioQueue, aiQueue, stripe, verifyToken, config } = deps;

  // Per-route auth middleware wired to the injected verifyToken function.
  const authenticate = makeAuthMiddleware(verifyToken);

  const r: Router = Router();

  // Health endpoints are owned exclusively by the server bootstrap (single authoritative /health/ready).

  // ── Projects ────────────────────────────────────────────────────────────────

  r.get("/api/projects", authenticate, async (req: Request, res: Response) => {
    try {
      const uid = req.user!.uid;
      const { rows } = await db.query(
        `SELECT p.id, p.name, p.bpm, p.is_public, p.created_at, p.updated_at,
                CASE WHEN p.user_id = $1 THEN 'owner' ELSE 'editor' END AS role
           FROM projects p
          WHERE p.user_id = $1
             OR EXISTS (SELECT 1 FROM project_collaborators c WHERE c.project_id = p.id AND c.user_id = $1)
          ORDER BY p.updated_at DESC`,
        [uid],
      );
      res.json(rows);
    } catch (err: any) {
      logger.error({ err }, "GET /api/projects failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  r.post("/api/projects", authenticate, async (req: Request, res: Response) => {
    try {
      const uid  = req.user!.uid;
      const rawName = req.body?.name ?? "Untitled Project";
      if (typeof rawName !== "string" || !rawName.trim() || rawName.trim().length > 100)
        return res.status(400).json({ error: "invalid_project_name" });
      const name = rawName.trim();
      const id   = uuidv4();
      await withTransaction(db, async (tx) => {
        await tx.query("INSERT INTO projects (id, name, user_id) VALUES ($1, $2, $3)", [id, name, uid]);
        await tx.query(
          "INSERT INTO project_states (project_id, state, ydoc, version) VALUES ($1, $2::jsonb, $3, 0)",
          [id, JSON.stringify({ tracks: [] }), Buffer.alloc(0)],
        );
      });
      res.status(201).json({ id, name, user_id: uid });
    } catch (err: any) {
      logger.error({ err }, "POST /api/projects failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  r.get("/api/projects/:id", authenticate, async (req: Request, res: Response) => {
    try {
      const uid   = req.user!.uid;
      const authz = makeProjectAuthz(db);
      const owner = await authz.getProjectOwner((req.params["id"] as string));
      if (!owner) return res.status(404).json({ error: "not_found" });
      const isOwner = owner === uid;
      const isCollab = !isOwner && await authz.isCollaborator((req.params["id"] as string), uid);
      if (!isOwner && !isCollab) return res.status(403).json({ error: "forbidden" });
      const { rows: [state] } = await db.query(
        "SELECT version, state FROM project_states WHERE project_id = $1",
        [(req.params["id"] as string)],
      );
      const { rows: [project] } = await db.query(
        "SELECT id, name, bpm, is_public, created_at, updated_at FROM projects WHERE id = $1",
        [(req.params["id"] as string)],
      );
      res.json({ ...project, role: isOwner ? "owner" : "editor", state: state?.state ?? null, version: state?.version ?? 0 });
    } catch (err: any) {
      logger.error({ err }, "GET /api/projects/:id failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  r.patch(
    "/api/projects/:id",
    express.json({ limit: "2mb" }),
    authenticate,
    async (req: Request, res: Response) => {
      const projectId = (req.params["id"] as string);
      const uid       = req.user!.uid;
      try {
        const authz = makeProjectAuthz(db);
        const owner = await authz.getProjectOwner(projectId);
        if (!owner) return res.status(404).json({ error: "not_found" });
        const isOwner  = owner === uid;
        const isCollab = !isOwner && await authz.isCollaborator(projectId, uid);
        if (!isOwner && !isCollab) return res.status(403).json({ error: "forbidden" });

        const { op }             = req.body ?? {};
        const expectedVersion    = req.body?.expectedVersion;
        const nextState          = op?.nextState;
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
            !nextState || typeof nextState !== "object" || Array.isArray(nextState)) {
          return res.status(400).json({ error: "invalid_project_state" });
        }

        // L100.2: validate shape + limits, and reject any clip whose media is not
        // a project member's upload or AI track. Stored in canonical form.
        const policy = await loadMixPolicy(db, projectId, nextState);
        if (!policy) return res.status(404).json({ error: "not_found" });
        const checked = validateStudioState(nextState, policy);
        if (!checked.ok) return res.status(checked.error === "ungranted_media" ? 403 : 400).json({ error: checked.error });
        const safeState = checked.state as { name?: string; bpm?: number };

        // SW-011: wrap state update + event insert in a single transaction.
        const result = await withTransaction(db, async (txDb) => {
          const r = await applyStatePatch(
            txDb,
            projectId,
            expectedVersion,
            safeState,
          );
          await txDb.query(
            "UPDATE projects SET updated_at = now(), bpm = COALESCE($2, bpm), name = COALESCE($3, name) WHERE id = $1",
            [projectId, safeState.bpm ?? null, safeState.name ?? null],
          );
          await txDb.query(
            `INSERT INTO project_events (project_id, user_id, event_type, payload, version)
             VALUES ($1, $2, $3, $4, $5)`,
            [projectId, uid, op?.type ?? "GENERAL_UPDATE", JSON.stringify(op?.payload ?? {}), r.version],
          );
          return r;
        });
        deps.onProjectChanged?.(projectId, result.version);
        res.json({ success: true, version: result.version });
      } catch (err: any) {
        // SW-010: pg.ts throws { code: "VERSION_CONFLICT" }
        if (err.code === "VERSION_CONFLICT") {
          return res.status(409).json({ error: "version_conflict" });
        }
        logger.error({ err }, "PATCH /api/projects/:id failed");
        res.status(500).json({ error: "internal_error" });
      }
    },
  );

  r.delete("/api/projects/:id", authenticate, async (req: Request, res: Response) => {
    try {
      const uid   = req.user!.uid;
      const authz = makeProjectAuthz(db);
      const owner = await authz.getProjectOwner((req.params["id"] as string));
      if (!owner) return res.status(404).json({ error: "not_found" });
      if (owner !== uid) return res.status(403).json({ error: "forbidden" });
      await db.query("DELETE FROM projects WHERE id = $1", [(req.params["id"] as string)]);
      res.json({ success: true });
    } catch (err: any) {
      logger.error({ err }, "DELETE /api/projects/:id failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // ── Owner-managed collaborators (L100.2) ────────────────────────────────────
  // Only the project owner can list, add or remove collaborators. Grants go to
  // existing SonicWave accounts, looked up by e-mail.
  const isProjectOwner = async (projectId: string, uid: string) =>
    (await makeProjectAuthz(db).getProjectOwner(projectId)) === uid;

  r.get("/api/projects/:id/collaborators", authenticate, async (req: Request, res: Response) => {
    try {
      const pid = String(req.params["id"]);
      if (!await isProjectOwner(pid, req.user!.uid)) return res.status(403).json({ error: "owner_required" });
      const { rows } = await db.query(
        `SELECT u.id, u.email, u.display_name, c.role
           FROM project_collaborators c JOIN users u ON u.id = c.user_id
          WHERE c.project_id = $1 ORDER BY u.email`,
        [pid],
      );
      res.json(rows);
    } catch (err: any) {
      logger.error({ err }, "GET collaborators failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  r.post("/api/projects/:id/collaborators", authenticate, async (req: Request, res: Response) => {
    try {
      const pid = String(req.params["id"]);
      const uid = req.user!.uid;
      if (!await isProjectOwner(pid, uid)) return res.status(403).json({ error: "owner_required" });
      const email = req.body?.email;
      if (typeof email !== "string" || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email.trim()))
        return res.status(400).json({ error: "invalid_email" });
      const { rows: [user] } = await db.query<{ id: string }>(
        "SELECT id FROM users WHERE lower(email) = lower($1)", [email.trim()],
      );
      // Same answer for "no such account" and "that's you": no account enumeration.
      if (!user || user.id === uid) return res.status(404).json({ error: "collaborator_not_available" });
      await db.query(
        "INSERT INTO project_collaborators (project_id, user_id, role) VALUES ($1, $2, 'editor') ON CONFLICT (project_id, user_id) DO NOTHING",
        [pid, user.id],
      );
      res.status(201).json({ id: user.id, role: "editor" });
    } catch (err: any) {
      logger.error({ err }, "POST collaborators failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  r.delete("/api/projects/:id/collaborators/:uid", authenticate, async (req: Request, res: Response) => {
    try {
      const pid = String(req.params["id"]);
      const target = String(req.params["uid"]);
      if (!await isProjectOwner(pid, req.user!.uid)) return res.status(403).json({ error: "owner_required" });
      await db.query("DELETE FROM project_collaborators WHERE project_id = $1 AND user_id = $2", [pid, target]);
      await deps.onCollaboratorRevoked?.(pid, target);
      res.json({ success: true });
    } catch (err: any) {
      logger.error({ err }, "DELETE collaborator failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // ── Authorized studio media playback (L100.2) ───────────────────────────────
  // The studio decodes audio in the browser, so uploads are streamed through the
  // API after a membership check instead of exposing bucket URLs. The uploader
  // must be a current project member (same rule the render uses).
  r.get("/api/projects/:id/media/:owner/:file/content", authenticate, async (req: Request, res: Response) => {
    try {
      const pid = String(req.params["id"]);
      const owner = String(req.params["owner"]);
      const file = String(req.params["file"]);
      if (!file || file === "." || file === ".." || /[\/\\\u0000-\u001f]/.test(file) || /[\/\\\u0000-\u001f]/.test(owner))
        return res.status(404).json({ error: "not_found" });
      const members = await loadMemberIds(db, pid);
      if (!members || !members.has(req.user!.uid) || !members.has(owner))
        return res.status(404).json({ error: "not_found" });
      const body = await storage.openAudio(`uploads/${owner}/${file}`);
      let n = 0;
      const bound = new Transform({
        transform(chunk: Buffer, _enc, cb) { n += chunk.length; cb(n > 100 * 1024 ** 2 ? new Error("media limit") : null, chunk); },
      });
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Cache-Control", "private, no-store");
      await pipeline(body, bound, res);
    } catch (err: any) {
      if (res.headersSent) { res.destroy(); return; }
      if (err?.name === "NoSuchKey") return res.status(404).json({ error: "not_found" });
      logger.error({ err: err?.message }, "studio media stream failed");
      res.status(503).json({ error: "media_unavailable" });
    }
  });

  // ── Public / Remix ──────────────────────────────────────────────────────────

  // SW-006: guard on is_public — anonymous callers may only read public projects.
  r.get("/api/public/projects/:id", async (req: Request, res: Response) => {
    try {
      const { rows: [project] } = await db.query(
        "SELECT id, name, bpm, is_public FROM projects WHERE id = $1",
        [(req.params["id"] as string)],
      );
      if (!project) return res.status(404).json({ error: "not_found" });
      if (!project.is_public) return res.status(403).json({ error: "forbidden" });
      const { rows: [state] } = await db.query(
        "SELECT state FROM project_states WHERE project_id = $1",
        [(req.params["id"] as string)],
      );
      res.json({ ...project, state: state?.state ?? null });
    } catch (err: any) {
      logger.error({ err }, "GET /api/public/projects/:id failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // SW-007: remix only allowed if source is public OR requester is owner/collaborator.
  r.post("/api/projects/:id/remix", authenticate, async (req: Request, res: Response) => {
    try {
      const uid  = req.user!.uid;
      const { rows: [src] } = await db.query(
        "SELECT id, name, bpm, is_public, user_id FROM projects WHERE id = $1",
        [(req.params["id"] as string)],
      );
      if (!src) return res.status(404).json({ error: "not_found" });

      // Visibility check: source must be public or requester must be owner/collab.
      const authz    = makeProjectAuthz(db);
      const isOwner  = src.user_id === uid;
      const isCollab = !isOwner && await authz.isCollaborator((req.params["id"] as string), uid);
      if (!src.is_public && !isOwner && !isCollab) {
        return res.status(403).json({ error: "forbidden" });
      }

      const { rows: [srcState] } = await db.query(
        "SELECT state, ydoc FROM project_states WHERE project_id = $1",
        [(req.params["id"] as string)],
      );
      const newId = uuidv4();
      await db.query(
        "INSERT INTO projects (id, name, user_id, bpm) VALUES ($1, $2, $3, $4)",
        [newId, `Remix of ${src.name}`, uid, src.bpm],
      );
      await db.query(
        "INSERT INTO project_states (project_id, state, ydoc, version) VALUES ($1, $2::jsonb, $3, 0)",
        [newId, JSON.stringify(srcState?.state ?? {}), srcState?.ydoc ?? Buffer.alloc(0)],
      );
      res.status(201).json({ id: newId });
    } catch (err: any) {
      logger.error({ err }, "POST /api/projects/:id/remix failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // ── Media Upload ─────────────────────────────────────────────────────────────

  r.post("/api/upload", authenticate, (req: Request, res: Response) => {
    const contentType = req.headers["content-type"] ?? "";

    if (contentType.includes("multipart/form-data")) {
      const bb = Busboy({ headers: req.headers, limits: { fileSize: 2 * 1024 ** 3 } });
      let responded = false;

      bb.on("file", (fieldname, stream, info) => {
        const { filename, mimeType } = info;
        const policy = getUploadPolicy(mimeType);
        if (!policy) {
          stream.resume();
          if (!responded) {
            responded = true;
            res.status(415).json({ error: "unsupported_media_type", mimeType });
          }
          return;
        }
        const objectName = `uploads/${req.user!.uid}/${uuidv4()}-${safeFileName(filename)}`;
        const { stream: s3Stream, done } = storage.createUploadStream(objectName, mimeType);

        let bytes = 0;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > policy.maxBytes) {
            stream.destroy();
            s3Stream.destroy();
            if (!responded) {
              responded = true;
              res.status(413).json({ error: "file_too_large", maxBytes: policy.maxBytes });
            }
          }
        });
        stream.pipe(s3Stream);

        done
          .then((fileUrl) => {
            if (!responded) {
              responded = true;
              res.json({ fileUrl, fileName: filename, mimeType, label: policy.label, objectName });
            }
          })
          .catch((err: Error) => {
            logger.error({ err }, "S3 multipart upload error");
            if (!responded) { responded = true; res.status(500).json({ error: "upload_failed" }); }
          });
      });

      bb.on("finish", () => {
        if (!responded) { responded = true; res.status(400).json({ error: "no_file_received" }); }
      });
      req.pipe(bb);
      return;
    }

    // Raw binary upload
    const policy = getUploadPolicy(contentType);
    if (!policy) return res.status(415).json({ error: "unsupported_media_type", contentType });
    const filename   = safeFileName(req.headers["x-file-name"]);
    const objectName = `uploads/${req.user!.uid}/${uuidv4()}-${filename}`;
    const { stream: s3Stream, done } = storage.createUploadStream(objectName, contentType);

    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > policy.maxBytes) {
        req.destroy();
        s3Stream.destroy();
        if (!res.headersSent) res.status(413).json({ error: "file_too_large", maxBytes: policy.maxBytes });
      }
    });
    req.pipe(s3Stream);

    done
      .then((fileUrl) => {
        if (!res.headersSent)
          res.json({ fileUrl, fileName: filename, mimeType: contentType, label: policy.label, objectName });
      })
      .catch((err: Error) => {
        logger.error({ err }, "S3 raw upload error");
        if (!res.headersSent) res.status(500).json({ error: "upload_failed" });
      });
  });

  // ── Job Queues ──────────────────────────────────────────────────────────────

  // SW-008: verify projectId ownership before queuing a render job.
  r.post("/api/jobs/render", authenticate, async (req: Request, res: Response) => {
    try {
      const uid = req.user!.uid;
      const { projectId, format = "wav", quality = "high", expectedVersion } = req.body ?? {};
      if (!projectId) return res.status(400).json({ error: "projectId required" });
      if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0))
        return res.status(400).json({ error: "invalid_version" });

      const authz = makeProjectAuthz(db);
      const owner = await authz.getProjectOwner(projectId);
      if (!owner) return res.status(404).json({ error: "not_found" });
      const isCollab = owner !== uid && await authz.isCollaborator(projectId, uid);
      if (owner !== uid && !isCollab) return res.status(403).json({ error: "forbidden" });

      // Render exactly the saved version the studio is showing (409 if it moved on).
      const { rows: [cur] } = await db.query<{ version: number }>(
        "SELECT version FROM project_states WHERE project_id = $1", [projectId],
      );
      if (!cur) return res.status(404).json({ error: "not_found" });
      const version = Number(cur.version);
      if (expectedVersion !== undefined && expectedVersion !== version)
        return res.status(409).json({ error: "version_conflict" });

      // Random UUID job ids (no Redis counter dependency); identical active requests share one job.
      const job = await audioQueue.add("render", { projectId, uid, format, quality, expectedVersion: version },
        { jobId: uuidv4(), deduplication: { id: renderDeduplicationId(uid, projectId, version, String(format), String(quality)) } });
      res.status(202).json({ jobId: job.id });
    } catch (err: any) {
      logger.error({ err }, "POST /api/jobs/render failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // SW-009: only the job owner may poll job status.
  r.get("/api/jobs/:jobId", authenticate, async (req: Request, res: Response) => {
    try {
      const uid = req.user!.uid;
      res.setHeader("Cache-Control", "private, no-store");
      const id = String(req.params["jobId"]);
      const job = await audioQueue.getJob(id);
      if (!job) {
        // A completed receipt remains readable after queue retention or Redis replacement.
        const receipt = await findRenderReceipt(db, id);
        if (!receipt) return res.status(404).json({ error: "not_found" });
        if (receipt.user_id !== uid || !await canUseProject(db, receipt.project_id, uid)) return res.status(403).json({ error: "forbidden" });
        if (!await storage.exists(receipt.output_key)) return res.status(410).json({ error: "render_artifact_unavailable" });
        return res.json({
          jobId: id, state: "completed", progress: 100, recovered: true,
          result: { key: receipt.output_key, bytes: Number(receipt.bytes), quality: receipt.quality, url: await storage.presignGet(receipt.output_key) },
        });
      }
      if (job.data?.uid !== uid || !await canUseProject(db, job.data.projectId, uid)) return res.status(403).json({ error: "forbidden" });
      const state = await job.getState();
      res.json({
        jobId:    job.id,
        state,
        progress: job.progress,
        result:   state === "completed" && job.returnvalue?.key
          ? { ...job.returnvalue, url: await storage.presignGet(job.returnvalue.key) } : null,
      });
    } catch (err: any) {
      logger.error({ err }, "GET /api/jobs/:jobId failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // Completed render history (the requester's own, latest 50) stays discoverable after Redis retention.
  r.get("/api/projects/:id/renders", authenticate, async (req: Request, res: Response) => {
    try {
      const pid = String(req.params["id"]), uid = req.user!.uid;
      if (!await canUseProject(db, pid, uid)) return res.status(403).json({ error: "forbidden" });
      const { rows } = await db.query<{ id: string; project_version: number | null; bytes: string; quality: unknown; updated_at: string }>(
        `SELECT id, project_version, bytes, quality, updated_at FROM render_jobs
          WHERE project_id = $1 AND user_id = $2 AND status = 'completed' AND output_key IS NOT NULL
          ORDER BY updated_at DESC, id DESC LIMIT 50`, [pid, uid]);
      res.setHeader("Cache-Control", "private, no-store");
      return res.json(rows.map((row) => ({ jobId: row.id, version: row.project_version, bytes: Number(row.bytes), quality: row.quality, completedAt: row.updated_at })));
    } catch { return res.status(503).json({ error: "render_history_unavailable" }); }
  });

  r.post("/api/jobs/ai", authenticate, async (req: Request, res: Response) => {
    const _aiQueue = aiQueue;
    if (!_aiQueue) return res.status(503).json({ error: "ai_queue_not_configured" });
    try {
      const uid = req.user!.uid;
      const job = await _aiQueue.add("ai-generate", { uid, ...req.body });
      res.status(202).json({ jobId: job.id });
    } catch (err: any) {
      logger.error({ err }, "POST /api/jobs/ai failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // ── Stripe Billing ────────────────────────────────────────────────────────

  r.post("/api/billing/create-checkout", authenticate, async (req: Request, res: Response) => {
    try {
      const _stripe = stripe;
      if (!_stripe) return res.status(503).json({ error: "stripe_not_configured" });
      // The server picks the price. A client may name a plan, never an amount.
      const { plan, interval = "MONTHLY" } = req.body ?? {};
      if (!isPaidPlan(plan) || (interval !== "MONTHLY" && interval !== "ANNUAL")) {
        return res.status(400).json({ error: "invalid_plan" });
      }
      const priceId = priceIdFor(plan, interval);
      if (!priceId) return res.status(503).json({ error: "price_not_configured" });
      // success/cancel URLs must come from a configured origin, never a raw header.
      const allowed = deps.config.corsOrigins ?? [];
      const origin  = (req.headers["origin"] as string | undefined) ?? "";
      if (allowed.length > 0 && !allowed.includes(origin)) {
        return res.status(400).json({ error: "origin_not_allowed" });
      }
      const uid = req.user!.uid;
      const session = await _stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        mode: "subscription",
        success_url: `${origin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url:  `${origin}/billing/cancel`,
        client_reference_id: uid,
        ...(req.user!.email ? { customer_email: req.user!.email } : {}),
        // The uid rides on the subscription so subscription.* webhooks can be
        // matched to a user even before checkout.session.completed arrives.
        metadata: { uid, app: "sonicwave" },
        subscription_data: { metadata: { uid, app: "sonicwave" } },
      });
      res.json({ url: session.url });
    } catch (err: any) {
      logger.error({ err }, "POST /api/billing/create-checkout failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // SW-013: use the entitlements table (not the non-existent `users` table).
  r.get("/api/billing/subscription", authenticate, async (req: Request, res: Response) => {
    try {
      const uid = req.user!.uid;
      const { rows: [ent] } = await db.query(
        "SELECT plan, stripe_customer_id, subscription_id, current_period_end FROM entitlements WHERE user_id = $1",
        [uid],
      );
      if (!ent?.stripe_customer_id) return res.json({ plan: ent?.plan ?? "FREE" });
      const _stripe = stripe;
      if (!_stripe) return res.status(503).json({ error: "stripe_not_configured" });
      const subs = await _stripe.subscriptions.list({
        customer: ent.stripe_customer_id, status: "active", limit: 1,
      });
      res.json(subs.data[0] ?? { plan: "FREE" });
    } catch (err: any) {
      logger.error({ err }, "GET /api/billing/subscription failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  // The Stripe webhook is NOT served from this router. It is mounted in server.ts
  // (at /api/webhooks/stripe and the legacy /api/billing/webhook) BEFORE
  // express.json(); behind the JSON parser the raw body is gone and every
  // signature check fails. One handler, one place.

  // ── Admin: Run Migrations ─────────────────────────────────────────────────

  r.post("/api/admin/migrate", async (req: Request, res: Response) => {
    const secret = config.migrateSecret;
    if (!secret) return res.status(404).json({ error: "not_found" });
    if (req.headers["x-migrate-secret"] !== secret)
      return res.status(403).json({ error: "forbidden" });
    const { migration } = req.body ?? {};
    if (!migration) return res.status(400).json({ error: "migration name required" });
    const migrationsDir = join(process.cwd(), "migrations");
    let matchFile: string | undefined;
    try {
      matchFile = readdirSync(migrationsDir).find(
        (f) => f.startsWith(`${migration}_`) && f.endsWith(".sql"),
      );
    } catch {
      return res.status(500).json({ error: "migrations directory not readable" });
    }
    if (!matchFile) return res.status(404).json({ error: `migration not found: ${migration}` });
    try {
      const sql = readFileSync(join(migrationsDir, matchFile), "utf8");
      await db.query(sql);
      logger.info({ migration, file: matchFile }, "Migration applied");
      res.json({ success: true, file: matchFile });
    } catch (err: any) {
      logger.error({ err, migration }, "Migration failed");
      res.status(500).json({ error: "internal_error" });
    }
  });

  return r;
}
