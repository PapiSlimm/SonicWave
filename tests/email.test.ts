import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import { createAuthRoutes } from "../src/auth/authRoutes.ts";
import { checkMail, sendMail, type Mail } from "../src/auth/mail.ts";

const ID = "11111111-1111-4111-8111-111111111111", SECRET = "s".repeat(40);
function world() {
  const user: any = { id: ID, email: "ck@example.com", password_hash: "", display_name: null, email_verified_at: null };
  let exists = false;
  const db: any = { query: async (sql: string, a: any[]) => {
    if (sql.startsWith("INSERT INTO users")) { exists = true; user.password_hash = a[1]; return { rows: [user] }; }
    if (sql.startsWith("INSERT INTO entitlements")) return { rows: [] };
    if (sql.startsWith("UPDATE users SET email_verified_at")) { if (a[0] !== ID || a[1] !== user.email) return { rows: [] }; user.email_verified_at = "now"; return { rows: [user] }; }
    if (sql.startsWith("UPDATE users SET password_hash")) { if (a[2] !== user.password_hash) return { rows: [] }; user.password_hash = a[1]; return { rows: [user] }; }
    return { rows: exists && (a[0] === user.email || a[0] === ID) ? [user] : [] };
  } };
  const sent: Mail[] = [];
  const logger: any = { info() {}, warn() {}, error() {} };
  const app = express().use(express.json()).use("/api/auth", createAuthRoutes({ db, jwtSecret: SECRET, logger, publicUrl: "https://sw.test/", send: async (m) => { sent.push(m); } }));
  const server = app.listen(0), at = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = async (path: string, body: any, token = "") => { const r = await fetch(at + path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const open = async (path: string) => (await fetch(at + path, { redirect: "manual" })).headers.get("location");
  return { user, sent, post, open, close: () => server.close() };
}
const wait = () => new Promise((r) => setTimeout(r, 20));

test("joining sends a link that confirms the address, and that link is never a sign-in", async () => {
  const w = world();
  try {
    const { body } = await w.post("/api/auth/register", { email: "ck@example.com", password: "correct horse" });
    await wait();
    assert.equal(w.sent.length, 1);
    const link = new URL(w.sent[0]!.url);
    assert.equal(link.origin, "https://sw.test");
    const token = link.searchParams.get("token")!;
    assert.throws(() => jwt.verify(token, SECRET));
    assert.equal(await w.open("/api/auth/confirm-email?token=nonsense"), "/studio/#confirm-failed");
    assert.equal(await w.open(`/api/auth/confirm-email?token=${body.token}`), "/studio/#confirm-failed");
    assert.equal(w.user.email_verified_at, null);
    assert.equal(await w.open(link.pathname + link.search), "/studio/#confirmed");
    assert.equal(w.user.email_verified_at, "now");
    assert.deepEqual((await w.post("/api/auth/resend-confirmation", {}, body.token)).body, { sent: false, confirmed: true });
  } finally { w.close(); }
});

test("a forgotten password can be replaced once, and nobody learns who has an account", async () => {
  const w = world();
  try {
    await w.post("/api/auth/register", { email: "ck@example.com", password: "correct horse" }); await wait(); w.sent.length = 0;
    assert.deepEqual(await w.post("/api/auth/forgot-password", { email: "stranger@example.com" }), { status: 200, body: { ok: true } });
    assert.deepEqual(await w.post("/api/auth/forgot-password", { email: "CK@example.com" }), { status: 200, body: { ok: true } });
    await wait();
    assert.equal(w.sent.length, 1);
    const token = decodeURIComponent(w.sent[0]!.url.split("#reset=")[1]!);
    assert.equal((await w.post("/api/auth/reset-password", { token, password: "short" })).status, 400);
    assert.equal((await w.post("/api/auth/reset-password", { token, password: "a new password" })).status, 200);
    assert.equal((await w.post("/api/auth/reset-password", { token, password: "another password" })).status, 400);
    assert.equal((await w.post("/api/auth/login", { email: "ck@example.com", password: "a new password" })).status, 200);
    assert.equal((await w.post("/api/auth/login", { email: "ck@example.com", password: "correct horse" })).status, 401);
  } finally { w.close(); }
});

test("mail is signed for the relay, and the check sends nothing", async () => {
  const key = "k".repeat(40), seen: any[] = [];
  const server = express().use(express.text({ type: "*/*" })).post("/mail", (req, res) => {
    const [t, v1] = String(req.headers["v12-signature"]).split(",").map((x) => x.split("=")[1]);
    assert.equal(v1, createHmac("sha256", key).update(`${t}.${req.body}`).digest("hex"));
    assert.equal(req.headers["x-v12-service"], "sonicwave");
    const m = JSON.parse(req.body); if (!m.to) return res.status(400).json({}); seen.push(m); return res.json({ delivered: true });
  }).listen(0);
  try {
    const env = { V12_MAIL_URL: `http://127.0.0.1:${(server.address() as any).port}/mail`, V12_MAIL_KEY: key };
    await sendMail({ to: "a@example.com", subject: "S", text: "<b>hi</b>", button: "Go", url: "https://sw.test/x" }, env);
    assert.equal(seen.length, 1); assert.ok(!seen[0].html.includes("<b>hi"));
    assert.equal(await checkMail(env), "OK"); assert.equal(seen.length, 1);
    assert.match(await checkMail({}), /NOT WORKING/);
  } finally { server.close(); }
});
