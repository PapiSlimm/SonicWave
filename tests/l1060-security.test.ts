import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import { makeAuthMiddleware, makeJwtVerify } from "../src/middleware/auth.ts";
import { createAuthRoutes } from "../src/auth/authRoutes.ts";
import { createFeedIntake } from "../src/ecosystem/v12-feed-intake.ts";
import { securityHeaders } from "../src/http/securityHeaders.ts";
import { mountStudio } from "../src/http/studio.ts";
// @ts-expect-error plain script without types
import { findSecret } from "../scripts/scan-secrets.mjs";

const SECRET = "s".repeat(40), ID = "11111111-1111-4111-8111-111111111111";
async function serve(app: express.Express, fn: (at: string) => Promise<void>) {
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${(server.address() as any).port}`); } finally { server.close(); }
}

test("a password reset ends every earlier sign-in, and the update itself signs nobody out", async () => {
  const user: any = { id: ID, email: "ck@example.com", password_hash: "", session_version: 0 };
  const db: any = { query: async (sql: string, a: any[]) => {
    if (sql.startsWith("INSERT INTO users")) user.password_hash = a[1];
    else if (sql.startsWith("UPDATE users SET password_hash")) { if (a[2] !== user.password_hash) return { rows: [] }; user.password_hash = a[1]; user.session_version++; }
    else if (!user.password_hash || sql.startsWith("INSERT INTO entitlements")) return { rows: [] };
    return { rows: [{ ...user }] };
  } };
  const sent: any[] = [], ended: string[] = [], log: any = { info() {}, warn() {}, error() {} };
  const verify = makeJwtVerify(SECRET, async () => user.session_version);
  const app = express().use(express.json())
    .use("/api/auth", createAuthRoutes({ db, jwtSecret: SECRET, logger: log, publicUrl: "https://sw.test", send: async (m) => { sent.push(m); }, onSessionsEnded: (u) => ended.push(u) }))
    .get("/private", makeAuthMiddleware(verify), (_q, r) => { r.json({ ok: true }); });
  await serve(app, async (at) => {
    const post = async (p: string, b: unknown) => (await (await fetch(at + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()) as any;
    const get = async (p: string, t: string) => (await fetch(at + p, { headers: { authorization: `Bearer ${t}` } })).status;
    const first = (await post("/api/auth/register", { email: user.email, password: "correct horse" })).token;
    const beforeUpdate = jwt.sign({ uid: ID }, SECRET);
    for (const t of [first, beforeUpdate]) assert.equal(await get("/private", t), 200);
    await post("/api/auth/forgot-password", { email: user.email }); await new Promise((r) => setTimeout(r, 20));
    await post("/api/auth/reset-password", { token: decodeURIComponent(sent.at(-1).url.split("#reset=")[1]), password: "a new password" });
    assert.deepEqual(ended, [ID]);
    for (const t of [first, beforeUpdate]) { assert.equal(await get("/private", t), 401); assert.equal(await get("/api/auth/me", t), 401); }
    const second = (await post("/api/auth/login", { email: user.email, password: "a new password" })).token;
    assert.equal(await get("/private", second), 200); assert.equal(await get("/api/auth/me", second), 200);
  });
});

test("a deleted account is refused; a database outage is a retry, not a sign-out", async () => {
  const t = jwt.sign({ uid: ID }, SECRET);
  const status = async (session: () => Promise<number | null>) => {
    let code = 0;
    await serve(express().get("/", makeAuthMiddleware(makeJwtVerify(SECRET, session)), (_q, r) => { r.json({}); }),
      async (at) => { code = (await fetch(at, { headers: { authorization: `Bearer ${t}` } })).status; });
    return code;
  };
  assert.equal(await status(async () => null), 401);
  assert.equal(await status(async () => { throw new Error("down"); }), 503);
});

test("messages from other V12 apps cannot be read by the public", async () => {
  await serve(express().use("/feed", createFeedIntake({ serviceId: "sonicwave", inboxFile: "/nonexistent/inbox" })), async (at) => {
    assert.equal((await fetch(at + "/feed/inbox")).status, 404);
  });
});

test("every answer carries browser protections, and the studio keeps its own policy", async () => {
  const app = express().use(securityHeaders); mountStudio(app); app.get("/", (_q, r) => { r.json({}); });
  await serve(app, async (at) => {
    const api = (await fetch(at)).headers, studio = (await fetch(at + "/studio/")).headers;
    for (const h of [api, studio]) { assert.match(h.get("strict-transport-security")!, /max-age=\d+/); assert.equal(h.get("x-frame-options"), "DENY"); assert.equal(h.get("x-content-type-options"), "nosniff"); }
    assert.match(api.get("content-security-policy")!, /default-src 'none'/);
    assert.match(studio.get("content-security-policy")!, /script-src 'self'/);
  });
});

test("the key scan catches live keys and ignores test placeholders", () => {
  assert.equal(findSecret("+KEY=" + "sk_" + "live_" + "a1".repeat(12)), "Stripe live key");
  assert.equal(findSecret("+" + "-----BEGIN " + "PRIVATE KEY-----"), "Private key");
  for (const ok of ["sk_test_placeholder", "whsec_placeholder", "postgres://sonicwave:sonicwave@localhost:5432/x"]) assert.equal(findSecret("+" + ok), null);
});
