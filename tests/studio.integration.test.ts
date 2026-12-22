import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import express from "express";

/**
 * L100.2 studio backend against real Postgres + the real route factory
 * (skipped when `embedded-postgres` is missing: `npm i --no-save embedded-postgres`).
 * Covers: project CRUD + validated saves, owner-managed collaborators, authorized
 * media playback, render version pinning, and change notifications.
 */
let pg: any = null, db: any = null, server: http.Server | null = null, base = "", skip: string | false = false;
const changed: Array<[string, number]> = [];
const revoked: Array<[string, string]> = [];
const queued: any[] = [];
const objects = new Map<string, Buffer>();
const people: Record<string, { token: string; id: string; email: string }> = {};

const call = async (who: string | null, method: string, url: string, body?: any, raw?: Buffer) => {
  const headers: Record<string, string> = {};
  if (who) headers.authorization = `Bearer ${people[who]!.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + url, { method, headers, body: body === undefined ? raw : JSON.stringify(body) });
  const ct = res.headers.get("content-type") ?? "";
  return { status: res.status, json: ct.includes("json") ? await res.json() as any : null, buf: ct.includes("json") ? null : Buffer.from(await res.arrayBuffer()) };
};

before(async () => {
  try {
    const mod: any = await import("embedded-postgres");
    const Embedded = mod.default ?? mod;
    const dir = mkdtempSync(path.join(os.tmpdir(), "swpg2-"));
    pg = new Embedded({ databaseDir: dir, user: "t", password: "t", port: 54330, persistent: false, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start(); await pg.createDatabase("sw");
    const { createDb } = await import("../src/db/pg.ts");
    const { runMigrations } = await import("../src/db/migrate.ts");
    const { createRoutes } = await import("../src/http/routes.ts");
    const { createAuthRoutes } = await import("../src/auth/authRoutes.ts");
    const { makeJwtVerify } = await import("../src/middleware/auth.ts");
    db = await createDb("postgres://t:t@localhost:54330/sw");
    await runMigrations(db, "migrations");
    const secret = "s".repeat(40);
    const log: any = { info() {}, warn() {}, error() {} };
    const storage: any = {
      openAudio: async (key: string) => {
        const b = objects.get(key);
        if (!b) throw Object.assign(new Error("nope"), { name: "NoSuchKey" });
        return Readable.from([b]);
      },
    };
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use("/api/auth", createAuthRoutes({ db, jwtSecret: secret, logger: log }));
    app.use(createRoutes({
      db, storage, config: {}, logger: log, verifyToken: makeJwtVerify(secret),
      audioQueue: { add: async (_n: string, data: any) => { queued.push(data); return { id: "job1" }; } } as any,
      onProjectChanged: (pid, v) => changed.push([pid, v]),
      onCollaboratorRevoked: (pid, uid) => { revoked.push([pid, uid]); },
    }));
    server = http.createServer(app).listen(0);
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    for (const n of ["alice", "bob", "mallory"]) {
      const email = `${n}@example.com`;
      const r = await fetch(base + "/api/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "password-12345" }) });
      const j: any = await r.json();
      people[n] = { token: j.token, id: j.user.id, email };
    }
  } catch (e: any) { skip = `embedded-postgres unavailable: ${e?.code ?? e?.message}`; }
});
after(async () => { try { server?.close(); await db?.end(); await pg?.stop(); } catch {} });

const state = (...clips: any[]) => ({ name: "Studio mix", bpm: 128, masterGainDb: -3, sampleRate: 48000,
  tracks: [{ id: "t1", name: "Drums", gainDb: -2, pan: 0.25, muted: false, solo: false, clips }] });
const clip = (src: string, id = "c1") => ({ id, src, name: "Loop", startTime: 0, sourceOffsetSec: 0.25, durationSec: 1.5 });
let pid = "";

test("create -> list -> open -> validated save", async (t) => {
  if (skip) return t.skip(skip);
  const a = people.alice!.id;
  const made = await call("alice", "POST", "/api/projects", { name: "  Neon  " });
  assert.equal(made.status, 201); pid = made.json.id;
  assert.equal(made.json.name, "Neon");
  assert.equal((await call("alice", "POST", "/api/projects", { name: "" })).status, 400);
  assert.equal((await call("alice", "POST", "/api/projects", { name: "x".repeat(101) })).status, 400);

  const open = await call("alice", "GET", `/api/projects/${pid}`);
  assert.deepEqual([open.json.role, open.json.version, open.json.state], ["owner", 0, { tracks: [] }]);
  assert.equal((await call("alice", "GET", "/api/projects")).json[0].role, "owner");

  const own = `uploads/${a}/${"0".repeat(8)}-a.wav`;
  const bad = [
    [{ expectedVersion: 0 }, 400],                                                    // no state
    [{ op: { type: "STUDIO_SAVE", nextState: state(clip(own)) } }, 400],              // no version
    [{ expectedVersion: 0, op: { type: "STUDIO_SAVE", nextState: { tracks: "x" } } }, 400],
    [{ expectedVersion: 0, op: { type: "STUDIO_SAVE", nextState: state(clip(`uploads/${people.mallory!.id}/steal.wav`)) } }, 403],
    [{ expectedVersion: 0, op: { type: "STUDIO_SAVE", nextState: state(clip("https://evil.example/x.wav")) } }, 403],
  ] as const;
  for (const [body, code] of bad) assert.equal((await call("alice", "PATCH", `/api/projects/${pid}`, body)).status, code, JSON.stringify(body).slice(0, 80));
  assert.equal((await call("mallory", "PATCH", `/api/projects/${pid}`, { expectedVersion: 0, op: { nextState: state() } })).status, 403);

  const saved = await call("alice", "PATCH", `/api/projects/${pid}`, { expectedVersion: 0, op: { type: "STUDIO_SAVE", nextState: state(clip(own)) } });
  assert.deepEqual([saved.status, saved.json.version], [200, 1]);
  assert.deepEqual(changed.at(-1), [pid, 1]);
  assert.equal((await call("alice", "PATCH", `/api/projects/${pid}`, { expectedVersion: 0, op: { nextState: state() } })).status, 409);   // stale

  const again = await call("alice", "GET", `/api/projects/${pid}`);
  assert.equal(again.json.name, "Studio mix");           // saved name/bpm propagate to the project row
  assert.equal(again.json.bpm, 128);
  assert.deepEqual([again.json.state.tracks[0].clips[0].sourceOffsetSec, again.json.state.tracks[0].pan], [0.25, 0.25]);
  assert.equal((await call("mallory", "GET", `/api/projects/${pid}`)).status, 403);
});

test("owner-managed collaborators: grant, share edits, revoke", async (t) => {
  if (skip) return t.skip(skip);
  const base = `/api/projects/${pid}/collaborators`;
  assert.equal((await call("bob", "GET", base)).status, 403);
  assert.equal((await call("bob", "POST", base, { email: people.bob!.email })).status, 403);
  assert.equal((await call("alice", "POST", base, { email: "nobody@example.com" })).status, 404);
  assert.equal((await call("alice", "POST", base, { email: people.alice!.email })).status, 404);   // yourself
  assert.equal((await call("alice", "POST", base, { email: "not-an-email" })).status, 400);
  assert.equal((await call("alice", "POST", base, { email: people.bob!.email.toUpperCase() })).status, 201);
  assert.equal((await call("alice", "POST", base, { email: people.bob!.email })).status, 201);     // idempotent

  const list = await call("alice", "GET", base);
  assert.deepEqual(list.json.map((u: any) => u.email), [people.bob!.email]);

  const open = await call("bob", "GET", `/api/projects/${pid}`);
  assert.deepEqual([open.status, open.json.role], [200, "editor"]);
  assert.deepEqual((await call("bob", "GET", "/api/projects")).json.map((p: any) => [p.id, p.role]), [[pid, "editor"]]);
  const bobClip = clip(`uploads/${people.bob!.id}/${"1".repeat(8)}-b.wav`, "cb");
  const ver = open.json.version;
  const edit = await call("bob", "PATCH", `/api/projects/${pid}`, { expectedVersion: ver, op: { type: "STUDIO_SAVE", nextState: state(clip(`uploads/${people.alice!.id}/${"0".repeat(8)}-a.wav`), bobClip) } });
  assert.equal(edit.status, 200);
  assert.equal((await call("bob", "DELETE", `/api/projects/${pid}`)).status, 403);                 // editors cannot delete

  assert.equal((await call("bob", "DELETE", `${base}/${people.bob!.id}`)).status, 403);            // editor cannot revoke
  assert.equal((await call("alice", "DELETE", `${base}/${people.bob!.id}`)).status, 200);
  assert.deepEqual(revoked.at(-1), [pid, people.bob!.id]);
  assert.equal((await call("bob", "GET", `/api/projects/${pid}`)).status, 403);
  assert.equal((await call("bob", "PATCH", `/api/projects/${pid}`, { expectedVersion: 9, op: { nextState: state() } })).status, 403);
  assert.deepEqual((await call("bob", "GET", "/api/projects")).json, []);
});

test("authorized studio media playback", async (t) => {
  if (skip) return t.skip(skip);
  const a = people.alice!.id, b = people.bob!.id, m = people.mallory!.id;
  const bytes = Buffer.from("RIFFfake-audio-bytes");
  objects.set(`uploads/${a}/x.wav`, bytes); objects.set(`uploads/${m}/y.wav`, Buffer.from("private"));
  const url = (owner: string, file: string) => `/api/projects/${pid}/media/${owner}/${file}/content`;

  const ok = await call("alice", "GET", url(a, "x.wav"));
  assert.equal(ok.status, 200); assert.deepEqual(ok.buf, bytes);
  assert.equal((await call(null, "GET", url(a, "x.wav"))).status, 401);                  // anonymous
  assert.equal((await call("mallory", "GET", url(a, "x.wav"))).status, 404);             // not a member
  assert.equal((await call("bob", "GET", url(a, "x.wav"))).status, 404);                 // revoked
  assert.equal((await call("alice", "GET", url(m, "y.wav"))).status, 404);               // other user's file, not a member
  assert.equal((await call("alice", "GET", url(a, "missing.wav"))).status, 404);
  assert.equal((await call("alice", "GET", url(a, "..%2Fx.wav"))).status, 404);          // traversal
  assert.equal((await call("alice", "GET", url(a, "%2e%2e"))).status, 404);

  // a re-granted collaborator can play files; and a member's file plays for other members
  await call("alice", "POST", `/api/projects/${pid}/collaborators`, { email: people.bob!.email });
  objects.set(`uploads/${b}/z.wav`, Buffer.from("bobs"));
  assert.deepEqual((await call("alice", "GET", url(b, "z.wav"))).buf, Buffer.from("bobs"));
  assert.deepEqual((await call("bob", "GET", url(a, "x.wav"))).buf, bytes);
});

test("render is pinned to the saved version and re-checked for ownership", async (t) => {
  if (skip) return t.skip(skip);
  const cur = (await call("alice", "GET", `/api/projects/${pid}`)).json.version;
  assert.equal((await call("alice", "POST", "/api/jobs/render", { projectId: pid, expectedVersion: cur + 5 })).status, 409);
  assert.equal((await call("alice", "POST", "/api/jobs/render", { projectId: pid, expectedVersion: -1 })).status, 400);
  assert.equal((await call("mallory", "POST", "/api/jobs/render", { projectId: pid })).status, 403);
  const ok = await call("alice", "POST", "/api/jobs/render", { projectId: pid, expectedVersion: cur });
  assert.deepEqual([ok.status, ok.json.jobId], [202, "job1"]);
  assert.equal(queued.at(-1).expectedVersion, cur);
  const loose = await call("alice", "POST", "/api/jobs/render", { projectId: pid });
  assert.equal(loose.status, 202);
  assert.equal(queued.at(-1).expectedVersion, cur);   // always pinned server-side
});

test("render mix after revoke: a removed collaborator's upload no longer renders", async (t) => {
  if (skip) return t.skip(skip);
  const { loadMixPolicy } = await import("../src/audio/projectPolicy.ts");
  const { buildProjectMix, MediaOwnershipError } = await import("../src/audio/projectMix.ts");
  const st = (await call("alice", "GET", `/api/projects/${pid}`)).json.state;
  let policy = await loadMixPolicy(db, pid, st);
  assert.ok(policy!.memberIds.has(people.bob!.id));
  assert.ok(buildProjectMix(st, policy!).tracks[0]!.clips.length >= 1);
  await call("alice", "DELETE", `/api/projects/${pid}/collaborators/${people.bob!.id}`);
  policy = await loadMixPolicy(db, pid, st);
  assert.throws(() => buildProjectMix(st, policy!), MediaOwnershipError);
});
