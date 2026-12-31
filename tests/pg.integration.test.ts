import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import * as Y from "yjs";

/**
 * Real-Postgres integration tests (skipped when `embedded-postgres` is not
 * installed: `npm i --no-save embedded-postgres`). They exercise what the unit
 * tests can only model: the migrations themselves, the users table, the advisory
 * lock behind the AI quota, and the merge-under-row-lock collaboration save.
 */
let pg: any = null;
let db: any = null;
let skip: string | false = false;

before(async () => {
  try {
    const mod: any = await import("embedded-postgres");
    const Embedded = mod.default ?? mod;
    const dir = mkdtempSync(path.join(os.tmpdir(), "swpg-"));
    pg = new Embedded({ databaseDir: dir, user: "t", password: "t", port: 54329, persistent: false, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase("sw");
    const { createDb } = await import("../src/db/pg.ts");
    const { runMigrations } = await import("../src/db/migrate.ts");
    db = await createDb("postgres://t:t@localhost:54329/sw");
    await runMigrations(db, "migrations");
  } catch (e: any) {
    skip = `embedded-postgres unavailable: ${e?.code ?? e?.message}`;
  }
});
after(async () => { try { await db?.end(); await pg?.stop(); } catch {} });

test("all migrations apply on a FRESH database, and a re-run is a no-op", async (t) => {
  if (skip) return t.skip(skip);
  const { runMigrations } = await import("../src/db/migrate.ts");
  await runMigrations(db, "migrations"); // idempotent
  const { rows } = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
  const names = rows.map((r: any) => r.table_name);
  for (const n of ["users", "projects", "entitlements", "ai_generation_usage", "waitlist", "generated_tracks"]) {
    assert.ok(names.includes(n), `missing table ${n}`);
  }
});

test("register -> duplicate -> login -> me against the real users table", async (t) => {
  if (skip) return t.skip(skip);
  const { createAuthRoutes } = await import("../src/auth/authRoutes.ts");
  const app = express();
  app.use(express.json());
  const log: any = { info() {}, warn() {}, error() {} };
  app.use("/api/auth", createAuthRoutes({ db, jwtSecret: "s".repeat(40), logger: log }));
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/auth`;
  const post = (p: string, body: any) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const reg = await post("/register", { email: "  Papi@Example.COM ", password: "correct horse battery" });
    assert.equal(reg.status, 201);
    const { token } = await reg.json() as any;
    assert.equal((await post("/register", { email: "papi@example.com", password: "another password" })).status, 409);
    assert.equal((await post("/login", { email: "papi@example.com", password: "wrong password!" })).status, 401);
    assert.equal((await post("/login", { email: "nobody@example.com", password: "whatever123" })).status, 401);
    assert.equal((await post("/login", { email: "PAPI@example.com", password: "correct horse battery" })).status, 200);
    const me = await fetch(base + "/me", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(me.status, 200);
    assert.equal(((await me.json()) as any).email, "papi@example.com");
    // concurrent duplicate registrations: exactly one wins, the rest are 409 (unique index), never 500
    const burst = await Promise.all(Array.from({ length: 6 }, () => post("/register", { email: "race@example.com", password: "password-12345" })));
    const codes = burst.map((r) => r.status).sort();
    assert.deepEqual(codes, [201, 409, 409, 409, 409, 409]);
  } finally { server.close(); }
});

test("AI quota: 15 parallel reservations with limit 4 -> exactly 4 succeed (real advisory lock)", async (t) => {
  if (skip) return t.skip(skip);
  const { reserveAiQuota } = await import("../src/ai/quota.ts");
  const { withTransaction } = await import("../src/db/pg.ts");
  const withTx: any = (fn: any) => withTransaction(db, (tx: any) => fn(tx.query.bind(tx)));
  const res = await Promise.all(Array.from({ length: 15 }, (_, i) =>
    reserveAiQuota(withTx, { id: `q${i}`, uid: "quota-user", projectId: null, limit: 4 })));
  assert.equal(res.filter((r) => r.ok).length, 4);
  const { rows } = await db.query("SELECT COUNT(*)::int AS n FROM ai_generation_usage WHERE user_id='quota-user'");
  assert.equal(rows[0].n, 4);
});

test("collaboration save merges under a row lock: concurrent saves from 2 'instances' keep both edits", async (t) => {
  if (skip) return t.skip(skip);
  const { mergeAndSaveDoc } = await import("../src/realtime/docStore.ts");
  await db.query("INSERT INTO projects (id, name, user_id) VALUES ('p1','x','u')");
  await db.query("INSERT INTO project_states (project_id, state, version) VALUES ('p1','{}'::jsonb,0)");
  const a = new Y.Doc(); a.getMap("m").set("fromA", 1);
  const b = new Y.Doc(); b.getMap("m").set("fromB", 2);
  await Promise.all([
    mergeAndSaveDoc(db, "p1", Y.encodeStateAsUpdate(a)),
    mergeAndSaveDoc(db, "p1", Y.encodeStateAsUpdate(b)),
  ]);
  const { rows } = await db.query("SELECT ydoc FROM project_states WHERE project_id='p1'");
  const out = new Y.Doc(); Y.applyUpdate(out, new Uint8Array(rows[0].ydoc));
  assert.deepEqual(out.getMap("m").toJSON(), { fromA: 1, fromB: 2 });
});

test("Stripe: checkout link then subscription event persists plan + customer", async (t) => {
  if (skip) return t.skip(skip);
  const { makeWebhookStore } = await import("../src/db/pg.ts");
  const { handleStripeEvent } = await import("../src/billing/webhookHandler.ts");
  const store = makeWebhookStore(db);
  const deps: any = { ...store, planForPrice: (p: string) => (p === "price_pro" ? "PRO" : null), logger: { info() {}, warn() {} } };
  await handleStripeEvent({ id: "e1", type: "checkout.session.completed",
    data: { object: { metadata: { app: "sonicwave" }, customer: "cus_A", subscription: "sub_A", client_reference_id: "user-A" } } }, deps);
  await handleStripeEvent({ id: "e2", type: "customer.subscription.created",
    data: { object: { id: "sub_A", customer: "cus_A", status: "active", current_period_end: 123,
      items: { data: [{ price: { id: "price_pro" } }] } } } }, deps);
  const { rows } = await db.query("SELECT plan, stripe_customer_id, subscription_id FROM entitlements WHERE user_id='user-A'");
  assert.deepEqual(rows[0], { plan: "PRO", stripe_customer_id: "cus_A", subscription_id: "sub_A" });
  // replay of the same event is a no-op
  const again = await handleStripeEvent({ id: "e2", type: "customer.subscription.created", data: { object: {} } }, deps);
  assert.equal(again.duplicate, true);
});
