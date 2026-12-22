import { test } from "node:test";
import assert from "node:assert/strict";
import { reserveAiQuota, settleAiQuota, type WithTx, type Query } from "../src/ai/quota.ts";

/**
 * A tiny in-memory stand-in for Postgres that models the ONE property the fix
 * relies on: pg_advisory_xact_lock serialises transactions for the same key.
 * (The real lock is exercised in prod; this checks the algorithm.)
 */
function fakeDb() {
  const rows: Array<{ id: string; user_id: string; status: string }> = [];
  const locks = new Map<string, Promise<void>>();
  const withTx: WithTx = async (fn) => {
    let release: () => void = () => {};
    let myKey = "";
    const q: Query = async (text, params = []) => {
      if (text.includes("pg_advisory_xact_lock")) {
        myKey = String(params[0]);
        const prev = locks.get(myKey) ?? Promise.resolve();
        const mine = new Promise<void>((r) => (release = r));
        locks.set(myKey, prev.then(() => mine));
        await prev;
        return { rows: [] };
      }
      if (text.includes("COUNT(*)")) {
        const cnt = rows.filter((r) => r.user_id === params[0] && (r.status === "success" || r.status === "pending")).length;
        await new Promise((r) => setTimeout(r, 5)); // widen the race window
        return { rows: [{ cnt: String(cnt) }] };
      }
      if (text.includes("INSERT INTO ai_generation_usage")) {
        rows.push({ id: params[0], user_id: params[1], status: "pending" });
        return { rows: [] };
      }
      throw new Error("unexpected sql: " + text);
    };
    try { return await fn(q); } finally { release(); }
  };
  const update: Query = async (_t, p = []) => {
    const r = rows.find((x) => x.id === p[0])!;
    r.status = p[1];
    return { rows: [] };
  };
  return { rows, withTx, update };
}

test("20 concurrent requests with 5 generations left -> exactly 5 reserved", async () => {
  const { rows, withTx } = fakeDb();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => reserveAiQuota(withTx, { id: `r${i}`, uid: "u1", projectId: null, limit: 5 })),
  );
  assert.equal(results.filter((r) => r.ok).length, 5);
  assert.equal(rows.length, 5);
});

test("different users do not block or consume each other's quota", async () => {
  const { withTx } = fakeDb();
  const a = await reserveAiQuota(withTx, { id: "a", uid: "u1", projectId: null, limit: 1 });
  const b = await reserveAiQuota(withTx, { id: "b", uid: "u2", projectId: null, limit: 1 });
  assert.ok(a.ok && b.ok);
});

test("a failed generation releases its reservation", async () => {
  const { withTx, update } = fakeDb();
  assert.ok((await reserveAiQuota(withTx, { id: "x", uid: "u", projectId: null, limit: 1 })).ok);
  assert.equal((await reserveAiQuota(withTx, { id: "y", uid: "u", projectId: null, limit: 1 })).ok, false);
  await settleAiQuota(update, "x", "failed");
  assert.ok((await reserveAiQuota(withTx, { id: "z", uid: "u", projectId: null, limit: 1 })).ok);
});

test("unlimited plans (limit null) always reserve", async () => {
  const { withTx } = fakeDb();
  for (let i = 0; i < 3; i++) assert.ok((await reserveAiQuota(withTx, { id: `e${i}`, uid: "ent", projectId: null, limit: null })).ok);
});

test("FREE plan (limit 0) is refused immediately", async () => {
  const { withTx } = fakeDb();
  const r = await reserveAiQuota(withTx, { id: "f", uid: "free", projectId: null, limit: 0 });
  assert.equal(r.ok, false);
});
