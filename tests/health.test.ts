import { test } from "node:test";
import assert from "node:assert/strict";
import { checkReady } from "../src/http/health.ts";

test("ready returns 200 only when all deps are up", async () => {
  const r = await checkReady({ pingDb: async () => {}, pingRedis: async () => {} });
  assert.equal(r.status, 200);
  assert.equal(r.body.ready, true);
});

test("ready returns 503 when the DB is down (probe can actually fail)", async () => {
  const r = await checkReady({ pingDb: async () => { throw new Error("down"); }, pingRedis: async () => {} });
  assert.equal(r.status, 503);
  assert.equal(r.body.checks.database, "fail");
  assert.equal(r.body.checks.redis, "ok");
});

import { createReadinessProbe, describeProbeFailure } from "../src/http/health.ts";

test("readiness failures are logged once per window with a secret-free reason", async () => {
  const logs: Array<{ check: string; reason: string }> = [];
  const denied = Object.assign(new Error("User arn:aws:iam::123:user/x is not authorized on bucket secret-bucket"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  const probe = createReadinessProbe({ pingDb: async () => {}, pingRedis: async () => {}, pingStorage: async () => { throw denied; } }, 0, 50, (f) => logs.push(f), 60000);
  await probe(); await probe(); await probe();
  assert.deepEqual(logs, [{ check: "storage", reason: "AccessDenied/403" }]);
  assert.ok(!JSON.stringify(logs).includes("arn:") && !JSON.stringify(logs).includes("secret-bucket"));
  assert.equal(describeProbeFailure(new Error("x")), "Error");
  assert.equal(describeProbeFailure(undefined), "unknown");
  const throwing = createReadinessProbe({ pingDb: async () => { throw new Error("d"); }, pingRedis: async () => {} }, 0, 50, () => { throw new Error("logger broke"); });
  assert.equal((await throwing()).status, 503);
});
