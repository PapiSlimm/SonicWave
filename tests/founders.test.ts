import { test } from "node:test";
import assert from "node:assert/strict";
import { claimFounderSeat, FOUNDER_SEATS } from "../src/billing/founders.ts";

test("a founder seat is claimed once, capped, and never replaces an existing plan", async () => {
  const calls: any[] = [];
  const db = (rows: any[]) => ({ query: async (sql: string, args: any[]) => { calls.push({ sql, args }); return { rows } as any; } });
  assert.equal(await claimFounderSeat(db([{ plan: "CREATOR" }]), "u1"), true);
  assert.equal(await claimFounderSeat(db([]), "u201"), false);
  assert.deepEqual(calls[0].args, ["u1", FOUNDER_SEATS]);
  assert.match(calls[0].sql, /ON CONFLICT \(user_id\) DO NOTHING/);
});
