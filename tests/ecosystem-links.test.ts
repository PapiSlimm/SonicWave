import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import { createLinkRoutes, LINKS, signTransit } from "../src/ecosystem/links.ts";

const HANDOFF = "h".repeat(40), OS = "o".repeat(40), log: any = { info() {}, warn() {}, error() {} };

/** Enough of the users table to run the handoff's own SQL paths. */
function fakeDb(users: any[]) {
  return { query: async (sql: string, a: any[] = []) => {
    if (sql.startsWith("SELECT id, email")) return { rows: users.filter((u) => u.v12_subject === a[0]) };
    if (sql.startsWith("INSERT INTO users")) {
      if (users.some((u) => u.email === a[0] || u.v12_subject === a[2])) return { rows: [] };
      const u = { id: `u${users.length + 1}`, email: a[0], display_name: a[1], v12_subject: a[2] }; users.push(u); return { rows: [u] };
    }
    if (sql.includes("AS members")) return { rows: [{ members: users.length, projects: 0, paidPlans: 0 }] };
    throw new Error(`unexpected SQL ${sql}`);
  } } as any;
}
const users: any[] = [{ id: "own", email: "taken@example.com", display_name: null, v12_subject: null }];
let base = "", srv: any;
before(() => {
  const used = new Set<string>(); const app = express(); app.use(express.json());
  app.use("/api/ecosystem", createLinkRoutes({ db: fakeDb(users), jwtSecret: "s".repeat(40), logger: log,
    claimOnce: async (id) => !used.has(id) && !!used.add(id), env: { V12_SONICSTREAM_HANDOFF_SECRET: HANDOFF, V12_V12_OS_WEBHOOK_SECRET: OS } }));
  srv = app.listen(0); base = `http://127.0.0.1:${srv.address().port}/api/ecosystem`;
});
after(() => srv.close());
const post = async (path: string, body: any, headers = {}) => {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
let n = 0;
const pass = (claims: any = {}, secret = HANDOFF, opts: any = {}) => jwt.sign({ email: "fan@example.com", email_verified: true, name: "Fan", ...claims }, secret,
  { subject: "ss_1", audience: "sonicwave", issuer: "sonicstream", jwtid: `j${++n}`, expiresIn: "2m", ...opts });

test("a SonicStream member is signed in, and returns to the same account", async () => {
  const a = await post("/handoff", { token: pass() });
  assert.equal(a.status, 200);
  assert.equal((jwt.verify(a.body.token, "s".repeat(40)) as any).uid, a.body.user.id);
  const b = await post("/handoff", { token: pass({ email: "new-address@example.com" }) });
  assert.equal(b.body.user.id, a.body.user.id);
});
test("a pass works once", async () => {
  const token = pass();
  assert.equal((await post("/handoff", { token })).status, 200);
  assert.equal((await post("/handoff", { token })).status, 401);
});
test("refuses forged, expired, misdirected and unverified passes", async () => {
  assert.equal((await post("/handoff", { token: pass({}, "x".repeat(40)) })).status, 401);
  assert.equal((await post("/handoff", { token: pass({}, HANDOFF, { expiresIn: -10 }) })).status, 401);
  assert.equal((await post("/handoff", { token: pass({}, HANDOFF, { audience: "sociofy" }) })).status, 401);
  assert.equal((await post("/handoff", { token: pass({ email_verified: false }) })).status, 400);
  assert.equal((await post("/handoff", {})).status, 401);
});
test("never takes over an existing SonicWave account by email", async () => {
  const r = await post("/handoff", { token: pass({ email: "taken@example.com" }, HANDOFF, { subject: "ss_other" }) });
  assert.equal(r.status, 409);
  assert.equal(users[0].v12_subject, null);
});
test("V12 OS reads totals only with a genuine, unreplayed signature", async () => {
  const p = { ts: Date.now(), nonce: "n1", tenant: "sonicwave", correlation: "c1", body: { ask: "totals" } };
  const h = { "x-v12-timestamp": String(p.ts), "x-v12-nonce": p.nonce, "x-v12-tenant": p.tenant, "x-v12-correlation": p.correlation };
  assert.equal((await post("/v12-os", p.body, { ...h, "x-v12-signature": "sha256=00" })).body.reason, "bad-signature");
  const ok = await post("/v12-os", p.body, { ...h, "x-v12-signature": signTransit(OS, p) });
  assert.equal(ok.body.totals.members, users.length);
  assert.equal((await post("/v12-os", p.body, { ...h, "x-v12-signature": signTransit(OS, p) })).body.reason, "replay");
});
test("events are signed for each peer, and an unconfigured link stays silent", async () => {
  const seen: any[] = []; const app = express(); app.use(express.raw({ type: "*/*" }));
  app.post("/*path", (req, res) => { seen.push({ path: req.path, sig: req.headers["v12-signature"], body: req.body.toString() }); res.json({}); });
  const s: any = app.listen(0); const url = `http://127.0.0.1:${s.address().port}/`;
  try {
    for (const [name, send] of LINKS) {
      assert.equal((await send("sonicwave.online", {}, {})).reason, "not_configured", name);
      const env = Object.fromEntries(["V12_V12_MULTIMEDIA", "V12_V12_OS", "V12_SONICSTREAM"].flatMap((k) => [[`${k}_URL`, url], [`${k}_WEBHOOK_SECRET`, "k".repeat(40)]]));
      assert.equal((await send("sonicwave.online", {}, env)).sent, true, name);
    }
  } finally { s.close(); }
  assert.deepEqual(seen.map((x) => x.path), ["/api/ecosystem/webhook", "/api/v1/transit/inbound/sonicwave", "/api/ecosystem/webhook"]);
  const [t, v1] = String(seen[0].sig).split(",").map((x) => x.split("=")[1]);
  assert.equal(v1, createHmac("sha256", "k".repeat(40)).update(`${t}.${seen[0].body}`).digest("hex"));
});
