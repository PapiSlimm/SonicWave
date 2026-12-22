import { test } from "node:test";
import assert from "node:assert/strict";
import { rateLimit, memoryRateStore, type RateStore } from "../src/security/rateLimit.ts";

function run(mw: any, ip = "1.2.3.4", extra: any = {}) {
  return new Promise<{ status: number; body: any; nexted: boolean; headers: Record<string, string> }>((resolve) => {
    const headers: Record<string, string> = {};
    let status = 200;
    const res: any = {
      setHeader: (k: string, v: string) => void (headers[k] = v),
      status: (s: number) => { status = s; return res; },
      json: (b: any) => resolve({ status, body: b, nexted: false, headers }),
    };
    mw({ ip, ...extra }, res, () => resolve({ status, body: null, nexted: true, headers }));
  });
}

test("allows up to max, then 429 with Retry-After", async () => {
  const mw = rateLimit(memoryRateStore(), { name: "t", windowSec: 60, max: 3 });
  for (let i = 0; i < 3; i++) assert.equal((await run(mw)).nexted, true);
  const blocked = await run(mw);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error, "rate_limited");
  assert.ok(Number(blocked.headers["Retry-After"]) >= 1);
});

test("limits are per client IP", async () => {
  const mw = rateLimit(memoryRateStore(), { name: "t", windowSec: 60, max: 1 });
  assert.equal((await run(mw, "9.9.9.9")).nexted, true);
  assert.equal((await run(mw, "9.9.9.9")).status, 429);
  assert.equal((await run(mw, "8.8.8.8")).nexted, true);
});

test("per-account key throttles one email across many IPs", async () => {
  const mw = rateLimit(memoryRateStore(), { name: "acct", windowSec: 60, max: 2, key: (r: any) => r.body.email, perIp: false });
  const body = { body: { email: "a@b.co" } };
  assert.equal((await run(mw, "1.1.1.1", body)).nexted, true);
  assert.equal((await run(mw, "2.2.2.2", body)).nexted, true);
  // different IP, same account — still blocked
  assert.equal((await run(mw, "3.3.3.3", body)).status, 429);
});

test("window resets after it expires", async () => {
  let t = 0;
  const mw = rateLimit(memoryRateStore(() => t), { name: "t", windowSec: 10, max: 1 });
  assert.equal((await run(mw)).nexted, true);
  assert.equal((await run(mw)).status, 429);
  t += 11_000;
  assert.equal((await run(mw)).nexted, true);
});

test("store outage fails OPEN (login must not die with Redis) and is logged", async () => {
  const broken: RateStore = { hit: async () => { throw new Error("redis down"); } };
  const logged: string[] = [];
  const mw = rateLimit(broken, { name: "t", windowSec: 60, max: 1 }, { warn: (_o, m) => void logged.push(String(m)) });
  assert.equal((await run(mw)).nexted, true);
  assert.equal(logged.length, 1);
});
