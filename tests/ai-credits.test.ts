import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { withMarkup, acePrice, AI_MARKUP_PERCENT } from "../src/billing/aiPricing.ts";
import { generateAce } from "../src/ai/falAce.ts";
import { handleStripeEvent } from "../src/billing/webhookHandler.ts";

test("price is provider cost plus 60%, in whole micro-dollars, never rounded below 60%", () => {
  assert.equal(AI_MARKUP_PERCENT, 60);
  assert.deepEqual(acePrice(180, false), { costMicros: 54_000, priceMicros: 86_400 });   // 5.4c -> 8.64c
  assert.deepEqual(acePrice(180, true), { costMicros: 108_000, priceMicros: 172_800 });
  for (let c = 1; c < 500; c++) assert.ok(withMarkup(c) * 100 >= c * 160 && withMarkup(c) * 100 < c * 160 + 100);
  for (const bad of [9, 241, 10.5, NaN, "60" as any, undefined as any]) assert.throws(() => acePrice(bad, false));
  for (const bad of [0, -1, 1.5]) assert.throws(() => withMarkup(bad));
});

const fal = (over: Partial<Record<"submit" | "status" | "result", any>> = {}, audio: Buffer = Buffer.from("x")) => {
  const calls: { url: string; init: any }[] = []; let polls = 0;
  const f = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    const u = "https://queue.fal.run/fal-ai/ace-step-1.5/requests/r1";
    if (url === "https://queue.fal.run/fal-ai/ace-step-1.5") return Response.json(over.submit ?? { request_id: "r1", status_url: u + "/status", response_url: u, cancel_url: u + "/cancel" });
    if (url === u + "/status") return Response.json(over.status ?? { status: polls++ ? "COMPLETED" : "IN_PROGRESS" });
    if (url === u) return Response.json(over.result ?? { audio: { url: "https://v3.fal.media/files/a.wav" } });
    if (url === u + "/cancel") return new Response("{}");
    if (url === "https://v3.fal.media/files/a.wav") return new Response(new Uint8Array(audio));
    throw new Error("unexpected url " + url);
  }) as typeof fetch;
  return { f, calls };
};
const req = { prompt: "warm soul", lyrics: "", seconds: 60, highQuality: false };
const opt = (f: typeof fetch, ms = 5000) => ({ fetch: f, signal: AbortSignal.timeout(ms), pollMs: 1 });

test("provider client: request shape, key never sent to the audio host, no untrusted addresses followed", async () => {
  const ok = fal({}, Buffer.from("audio!"));
  assert.equal((await generateAce("k", req, opt(ok.f))).toString(), "audio!");
  assert.deepEqual(JSON.parse(ok.calls[0]!.init.body), { prompt: "warm soul", lyrics: "[Instrumental]", duration: 60, thinking: false, num_outputs: 1, enable_safety_checker: true });
  assert.equal(ok.calls[0]!.init.headers.Authorization, "Key k");
  assert.equal(ok.calls.at(-1)!.init.headers, undefined);
  for (const url of ["http://v3.fal.media/a", "https://evil.example/a", "https://fal.media.evil.example/a", "https://169.254.169.254/x", "https://u:p@v3.fal.media/a", undefined])
    await assert.rejects(generateAce("k", req, opt(fal({ result: { audio: { url } } }).f)));
  await assert.rejects(generateAce("k", req, opt(fal({ submit: { status_url: "https://evil.example/s", response_url: "https://queue.fal.run/x" } }).f)), /address/);
  await assert.rejects(generateAce("k", req, opt(fal({ status: { status: "COMPLETED", error: "boom" } }).f)), /could not generate/);
  const slow = fal({ status: { status: "IN_QUEUE" } });
  await assert.rejects(generateAce("k", req, opt(slow.f, 40)));
  assert.ok(slow.calls.some((c) => c.url.endsWith("/cancel") && c.init.method === "PUT"), "a timed-out job is cancelled");
});

test("webhook: unpaid credit sessions add nothing, unrecordable ones retry, and plans are never touched", async () => {
  const bought: any[] = []; let plan = 0;
  const deps: any = { alreadyProcessed: async () => false, markProcessed: async () => {}, setEntitlement: async () => { plan++; }, linkCustomer: async () => { plan++; }, resolveUid: async () => "u", planForPrice: () => null,
    credits: { purchase: async (p: any) => void bought.push(p), reverse: async () => false }, logger: { info() {}, warn() {} } };
  const s = (o: any, type = "checkout.session.completed") => ({ id: "e", type, data: { object: { id: "cs_1", customer: "cus", currency: "usd", amount_total: 500, payment_status: "paid", payment_intent: "pi", metadata: { app: "sonicwave", kind: "ai_credits", uid: "u" }, ...o } } });
  assert.equal((await handleStripeEvent(s({ payment_status: "unpaid" }), deps)).action, "credit_awaiting_payment"); assert.equal(bought.length, 0);
  assert.equal((await handleStripeEvent(s({}, "checkout.session.async_payment_succeeded"), deps)).action, "credit_added");
  assert.deepEqual(bought, [{ sessionId: "cs_1", uid: "u", amountCents: 500, paymentIntent: "pi" }]);
  await assert.rejects(handleStripeEvent(s({ currency: "eur" }), deps), /not_recordable/);
  assert.equal((await handleStripeEvent(s({ metadata: { app: "sonicstream", kind: "ai_credits", uid: "x" } }, "checkout.session.async_payment_succeeded"), deps)).action, "ignored");
  assert.equal(plan, 0); assert.equal(bought.length, 1);
});

// ── Real PostgreSQL (skipped when embedded-postgres is not installed) ─────────
let pg: any, db: any, withTx: any, skip: string | false = false;
before(async () => {
  try {
    const mod: any = await import("embedded-postgres");
    pg = new (mod.default ?? mod)({ databaseDir: mkdtempSync(path.join(os.tmpdir(), "swcredit-")), user: "t", password: "t", port: 54337, persistent: false, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start(); await pg.createDatabase("sw");
    const { createDb, withTransaction } = await import("../src/db/pg.ts"); const { runMigrations } = await import("../src/db/migrate.ts");
    db = await createDb("postgres://t:t@localhost:54337/sw"); await runMigrations(db);
    withTx = (fn: any) => withTransaction(db, (tx: any) => fn(tx.query.bind(tx)));
  } catch (e: any) { skip = `embedded-postgres unavailable: ${e?.code ?? e?.message}`; }
});
after(async () => { try { await db?.end(); await pg?.stop(); } catch {} });

test("ledger: repeated purchases, parallel spending, single refunds, stale holds and Stripe refunds", async (t) => {
  if (skip) return t.skip(skip);
  const c = await import("../src/billing/aiCredits.ts"); const store = c.makeCreditStore(withTx), bal = () => c.creditBalance(withTx, "m");
  const hold = (id: string, uid = "m") => ({ id, uid, projectId: null, costMicros: 1_000_000, priceMicros: 1_600_000 });
  await Promise.all(Array.from({ length: 5 }, () => store.purchase({ sessionId: "cs", uid: "m", amountCents: 500, paymentIntent: "pi" })));
  assert.equal(await bal(), 5_000_000, "one payment is credited once");
  const res = await Promise.all(Array.from({ length: 12 }, (_, i) => c.holdCredit(withTx, hold("h" + i))));
  assert.equal(res.filter((r) => r.ok).length, 3, "$5.00 buys exactly three $1.60 songs, even in parallel"); assert.equal(await bal(), 200_000);
  const ids = res.map((r, i) => (r.ok ? "h" + i : "")).filter(Boolean);
  await Promise.all(Array.from({ length: 4 }, () => c.settleHoldFailed(withTx, hold(ids[0]!)))); assert.equal(await bal(), 1_800_000, "refunded once");
  await c.settleHoldSuccess(withTx, hold(ids[1]!), "t1", async () => {});
  await c.settleHoldFailed(withTx, hold(ids[1]!)); assert.equal(await bal(), 1_800_000, "a delivered song is not refunded");
  await assert.rejects(c.settleHoldSuccess(withTx, hold(ids[0]!), "t0", async () => {}), /no_longer_pending/);
  await assert.rejects(c.settleHoldSuccess(withTx, hold(ids[2]!), "t2", async () => { throw new Error("disk"); }), /disk/);
  assert.equal((await db.query("SELECT status FROM ai_generation_usage WHERE id=$1", [ids[2]])).rows[0].status, "pending", "a failed save does not count as delivered");
  await db.query("UPDATE ai_generation_usage SET created_at = now() - interval '21 minutes' WHERE id=$1", [ids[2]]);
  assert.equal(await bal(), 3_400_000, "an abandoned hold comes back"); assert.equal(await bal(), 3_400_000);
  assert.equal(await store.reverse({ paymentIntent: "other-app", refundedCents: 500 }), false);
  await store.reverse({ paymentIntent: "pi", refundedCents: 200 }); await store.reverse({ paymentIntent: "pi", refundedCents: 200 }); assert.equal(await bal(), 1_400_000);
  await Promise.all([1, 2, 3].map(() => store.reverse({ paymentIntent: "pi", refundedCents: 500 }))); assert.equal(await bal(), -1_600_000, "money refunded after spending leaves a debt");
  assert.equal((await c.holdCredit(withTx, hold("late"))).ok, false);
  const { reserveAiQuota } = await import("../src/ai/quota.ts");
  assert.equal((await reserveAiQuota(withTx, { id: "mm", uid: "m", projectId: null, limit: 1 })).ok, true, "pay-per-song use does not eat plan songs");
});

test("end to end: price check, access, charge, playable MP3 in the timeline, refund on failure, checkout", async (t) => {
  if (skip) return t.skip(skip);
  let wav: Buffer; try { wav = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=10", "-f", "wav", "-"], { maxBuffer: 8e6 }); } catch { return t.skip("FFmpeg unavailable"); }
  const { createAceStep } = await import("../src/ai/aceStep.ts"); const { makeProjectAuthz } = await import("../src/db/pg.ts"); const { makeCreditStore, creditBalance } = await import("../src/billing/aiCredits.ts");
  await db.query("INSERT INTO users(id,email,password_hash) VALUES('own','own@example.test','x'),('out','out@example.test','x') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO projects(id,name,user_id) VALUES('ap','A','own')"); await db.query("INSERT INTO project_states(project_id,state) VALUES('ap','{\"tracks\":[]}'::jsonb)");
  let audio: Buffer = wav, calls = 0, checkout: any;
  const make = (over: any = {}) => { const app = express(); app.use(express.json()); app.use(createAceStep({ db, ...makeProjectAuthz(db), withTx, logger: { info() {}, error() {} }, verifyToken: async (tok: string) => ({ uid: tok }),
    falKey: "k", paymentsReady: true, minimaxReady: true, corsOrigins: ["https://ok.example"], pollMs: 1, stripe: { checkout: { sessions: { create: async (p: any) => { checkout = p; return { url: "https://checkout.stripe.com/x" }; } } } } as any,
    providerFetch: ((u: any, i: any) => { calls++; return pf(u, i); }) as any, ...over })); return app.listen(0, "127.0.0.1"); };
  let pf = fal({}, audio).f;
  const server = make(); await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const post = (p: string, uid: string, body: any, h: any = {}) => fetch(base + p, { method: "POST", headers: { authorization: "Bearer " + uid, "content-type": "application/json", ...h }, body: JSON.stringify(body) });
  const song = { projectId: "ap", style: "Night drive", instrumental: true, seconds: 10, priceMicros: 4_800 };
  try {
    assert.equal((await fetch(base + "/api/ai/options")).status, 401);
    assert.equal((await post("/api/ai/ace/generate", "own", { ...song, priceMicros: 1 })).status, 409);
    assert.equal((await post("/api/ai/ace/generate", "own", { ...song, seconds: 100000 })).status, 400);
    assert.equal((await post("/api/ai/ace/generate", "out", song)).status, 403);
    assert.equal((await post("/api/ai/ace/generate", "own", song)).status, 402); assert.equal(calls, 0, "nothing is bought before the member can pay");
    await makeCreditStore(withTx).purchase({ sessionId: "cs2", uid: "own", amountCents: 500, paymentIntent: "pi2" });
    const r = await post("/api/ai/ace/generate", "own", song), body: any = await r.json(); assert.equal(r.status, 200, JSON.stringify(body)); assert.equal(body.addedToProject, true); assert.equal(body.balanceMicros, 4_995_200);
    const track = (await db.query("SELECT mime, bytes FROM generated_tracks WHERE id=$1", [body.trackId])).rows[0]; assert.equal(track.mime, "audio/mpeg"); assert.ok(Math.abs(body.durationMs - 10_000) < 100);
    const st = (await db.query("SELECT state, version FROM project_states WHERE project_id='ap'")).rows[0]; assert.equal(st.state.tracks[0].clips[0].src, body.audioUrl); assert.equal(st.version, 1);
    const use = (await db.query("SELECT provider, cost_micros::int c, price_micros::int p FROM ai_generation_usage WHERE track_id=$1", [body.trackId])).rows[0]; assert.deepEqual(use, { provider: "ace-step", c: 3_000, p: 4_800 });
    audio = Buffer.from("<html>not audio</html>"); pf = fal({}, audio).f;
    const bad = await post("/api/ai/ace/generate", "own", song); assert.equal(bad.status, 502); assert.equal(((await bad.json()) as any).error, "generation_failed_refunded");
    assert.equal(await creditBalance(withTx, "own"), 4_995_200, "failure costs the member nothing");
    assert.equal((await post("/api/billing/ai-credits", "own", { amountCents: 1 }, { origin: base })).status, 400);
    assert.equal((await post("/api/billing/ai-credits", "own", { amountCents: 500 }, { origin: "https://evil.example" })).status, 400);
    assert.equal((await post("/api/billing/ai-credits", "own", { amountCents: 500 }, { origin: base })).status, 200);
    assert.equal(checkout.mode, "payment"); assert.equal(checkout.line_items[0].price_data.unit_amount, 500); assert.deepEqual(checkout.metadata, { app: "sonicwave", kind: "ai_credits", uid: "own" });
    const off = make({ falKey: undefined }); await new Promise<void>((r) => off.once("listening", () => r())); const o = `http://127.0.0.1:${(off.address() as any).port}`, h = { authorization: "Bearer own", origin: o, "content-type": "application/json" };
    const opts: any = await (await fetch(o + "/api/ai/options", { headers: h })).json(); assert.equal(opts.ace.available, false); assert.deepEqual(opts.credit.packsCents, []);
    assert.equal((await fetch(o + "/api/billing/ai-credits", { method: "POST", headers: h, body: '{"amountCents":500}' })).status, 503); off.close();
  } finally { server.close(); }
});
