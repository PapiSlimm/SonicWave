/**
 * Local end-to-end rig for SonicWave Studio (NOT part of `npm test`).
 *
 * Starts the REAL routes, auth, collaboration gateway and studio hosting (same
 * CSP as production) on a throwaway Postgres, with in-memory object storage and
 * a no-op render queue. Drive it with a browser:
 *
 *   npm i --no-save embedded-postgres
 *   npm run e2e:studio          # prints  READY http://127.0.0.1:<port>/studio/
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import { Server } from "socket.io";

const objects = new Map<string, Buffer>();
const storage: any = {
  createUploadStream(key: string) {
    const stream = new PassThrough(); const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(c));
    const done = new Promise<string>((res) => stream.on("end", () => { objects.set(key, Buffer.concat(chunks)); res("mem://" + key); }));
    return { stream, done, abort: async () => stream.destroy() };
  },
  openAudio: async (key: string) => {
    const b = objects.get(key);
    if (!b) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return Readable.from([b]);
  },
  delete: async (key: string) => { objects.delete(key); },
  exists: async (key: string) => objects.has(key),
  presignGet: async (key: string) => `${publicBase}/__render/${key}`,
};

const mod: any = await import("embedded-postgres");
const Embedded = mod.default ?? mod;
const pg = new Embedded({ databaseDir: mkdtempSync(path.join(os.tmpdir(), "swe2e-")), user: "t", password: "t", port: 54331, persistent: false, onLog: () => {}, onError: () => {} });
await pg.initialise(); await pg.start(); await pg.createDatabase("sw");

const { createDb, makeProjectAuthz } = await import("../../src/db/pg.ts");
const { runMigrations } = await import("../../src/db/migrate.ts");
const { saveRenderReceipt } = await import("../../src/db/renderReceipts.ts");
const { createRoutes } = await import("../../src/http/routes.ts");
const { createAuthRoutes } = await import("../../src/auth/authRoutes.ts");
const { makeJwtVerify } = await import("../../src/middleware/auth.ts");
const { initCollaborationGateway } = await import("../../src/realtime/wsServer.ts");
const { mountStudio } = await import("../../src/http/studio.ts");

const db = await createDb("postgres://t:t@localhost:54331/sw");
await runMigrations(db, "migrations");
const secret = "e".repeat(40);
const verifyToken = makeJwtVerify(secret);
const log: any = { info() {}, warn() {}, error: (...a: any[]) => console.error("[server error]", ...a) };
const authz = makeProjectAuthz(db);

// Real render worker (ffmpeg) over in-memory storage, run inline when a job is queued.
const { runRender } = await import("../../src/audio/renderWorker.ts");
const { buildProjectMix } = await import("../../src/audio/projectMix.ts");
const { loadMixPolicy } = await import("../../src/audio/projectPolicy.ts");
const jobs = new Map<string, any>();
const audioQueue: any = {
  add: async (_n: string, data: any) => {
    const id = "job-" + jobs.size;
    const job: any = { id, data, progress: 0, state: "active", returnvalue: undefined };
    jobs.set(id, job);
    const fsp = await import("node:fs/promises");
    runRender(data.projectId, id, {
      onProgress: (p: number) => { job.progress = p; },
      persistResult: (pid: string, uid: string, id2: string, v: number | undefined, r: any) => saveRenderReceipt(db, pid, uid, id2, v, r),
      loadProjectMix: async (pid: string, v?: number) => {
        const { rows } = await db.query("SELECT state, version FROM project_states WHERE project_id = $1", [pid]);
        if (v !== undefined && Number(rows[0].version) !== v) throw new Error("project_version_changed");
        const policy = await loadMixPolicy(db, pid, rows[0].state);
        return buildProjectMix(rows[0].state, policy!);
      },
      storage: {
        fetchToLocal: async (key: string) => {
          const b = objects.get(key); if (!b) throw new Error("missing " + key);
          const f = path.join(mkdtempSync(path.join(os.tmpdir(), "swf-")), "in"); await fsp.writeFile(f, b); return f;
        },
        upload: async (local: string, key: string) => { objects.set(key, await fsp.readFile(local)); return `${publicBase}/__render/${key}`; },
      },
    } as any, data.expectedVersion, data.uid).then((r) => { job.state = "completed"; job.returnvalue = r; job.progress = 100; })
      .catch((e) => { job.state = "failed"; job.failedReason = String(e?.message ?? e); console.error("[render failed]", e); });
    return job;
  },
  getJob: async (id: string) => { const j = jobs.get(id); return j && { ...j, getState: async () => j.state }; },
};
let publicBase = "";

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer);
app.use(express.json({ limit: "2mb" }));
app.use("/api/auth", createAuthRoutes({ db, jwtSecret: secret, logger: log }));
mountStudio(app);
app.get("/__render/*key", (req, res) => { const b = objects.get(String((req.params as any).key.join("/"))); if (!b) return res.sendStatus(404); res.type("audio/wav").send(b); });
app.use(createRoutes({
  db, storage, config: {}, logger: log, verifyToken,
  audioQueue,
  onProjectChanged: (pid, version) => { io.to(pid).emit("project_saved", { version }); },
  onCollaboratorRevoked: async (pid, uid) => { for (const s of await io.in(pid).fetchSockets()) if (s.data?.uid === uid) s.disconnect(true); },
}));
initCollaborationGateway(io, { verifyToken, getProjectOwner: authz.getProjectOwner, isCollaborator: authz.isCollaborator, logger: log, loadDocUpdate: async () => null, saveDocUpdate: async () => {} });

httpServer.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  publicBase = `http://127.0.0.1:${(httpServer.address() as any).port}`;
  console.log(`READY http://127.0.0.1:${(httpServer.address() as any).port}/studio/`);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, async () => { try { await pg.stop(); } catch {} process.exit(0); });
