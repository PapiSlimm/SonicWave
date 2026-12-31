import { test } from "node:test";
import assert from "node:assert/strict";
import { handleStripeEvent, type WebhookDeps, type StripeEventLike } from "../src/billing/webhookHandler.ts";

function makeDeps(overrides: Partial<WebhookDeps> = {}) {
  const processed = new Set<string>();
  const entitlements = new Map<string, string>();
  const deps: WebhookDeps = {
    alreadyProcessed: async (id) => processed.has(id),
    markProcessed: async (id) => void processed.add(id),
    setEntitlement: async (uid, plan) => void entitlements.set(uid, plan),
    resolveUid: async ({ customerId, clientReferenceId }) =>
      clientReferenceId ?? (customerId === "cus_1" ? "user-1" : null),
    planForPrice: (price) => (price === "price_pro" ? "PRO" : null),
    logger: { info: () => {}, warn: () => {} },
    ...overrides,
  };
  return { deps, processed, entitlements };
}

const subEvent = (status: string): StripeEventLike => ({
  id: "evt_1",
  type: "customer.subscription.updated",
  data: { object: { id: "sub_1", customer: "cus_1", status, current_period_end: 111, items: { data: [{ price: { id: "price_pro" } }] } } },
});

test("subscription.updated (active) persists PRO entitlement", async () => {
  const { deps, entitlements } = makeDeps();
  const r = await handleStripeEvent(subEvent("active"), deps);
  assert.equal(r.handled, true);
  assert.equal(r.duplicate, false);
  assert.equal(entitlements.get("user-1"), "PRO");
});

test("inactive subscription downgrades to FREE", async () => {
  const { deps, entitlements } = makeDeps();
  await handleStripeEvent(subEvent("past_due"), deps);
  assert.equal(entitlements.get("user-1"), "FREE");
});

test("subscription.deleted revokes to FREE", async () => {
  const { deps, entitlements } = makeDeps();
  await handleStripeEvent(
    { id: "evt_del", type: "customer.subscription.deleted", data: { object: { id: "sub_1", customer: "cus_1" } } },
    deps,
  );
  assert.equal(entitlements.get("user-1"), "FREE");
});

test("IDEMPOTENT: a duplicate event id is a no-op (Stripe retries safely)", async () => {
  const { deps, entitlements } = makeDeps();
  await handleStripeEvent(subEvent("active"), deps);
  entitlements.set("user-1", "TAMPERED"); // simulate drift
  const second = await handleStripeEvent(subEvent("active"), deps);
  assert.equal(second.duplicate, true);
  assert.equal(entitlements.get("user-1"), "TAMPERED"); // not re-processed
});

test("unknown event types are acknowledged, not crashed", async () => {
  const { deps } = makeDeps();
  const r = await handleStripeEvent({ id: "evt_x", type: "invoice.paid", data: { object: {} } }, deps);
  assert.equal(r.handled, true);
  assert.equal(r.action, "ignored");
});

test("an unmapped price never downgrades a paying customer", async () => {
  const unmapped = {
    id: "evt_unmapped", type: "customer.subscription.updated",
    data: { object: { id: "sub_9", customer: "cus_1", status: "active", items: { data: [{ price: { id: "price_1Unknown" } }] } } },
  };
  const entitlements: string[] = [];
  const processed: string[] = [];
  await assert.rejects(handleStripeEvent(unmapped as any, {
    alreadyProcessed: async () => false,
    markProcessed: async (id) => { processed.push(id); },
    setEntitlement: async (_uid, plan) => { entitlements.push(plan); },
    resolveUid: async () => "uid_1",
    planForPrice: () => null,
    logger: { info: () => {}, warn: () => {} },
  }));
  assert.deepEqual(entitlements, []);
  assert.deepEqual(processed, []);
});

// ── L100.1: customer linkage ────────────────────────────────────────────────
test("checkout.session.completed links the Stripe customer to the uid", async () => {
  const links: Array<[string, string, string | undefined]> = [];
  const { deps } = makeDeps({ linkCustomer: async (u, c, s) => void links.push([u, c, s]) });
  const r = await handleStripeEvent(
    { id: "evt_co", type: "checkout.session.completed",
      data: { object: { metadata: { app: "sonicwave" }, customer: "cus_77", subscription: "sub_77", client_reference_id: "user-77" } } },
    deps,
  );
  assert.equal(r.action, "checkout_linked");
  assert.deepEqual(links, [["user-77", "cus_77", "sub_77"]]);
});

test("subscription event resolves the uid from subscription metadata (arrives before checkout)", async () => {
  const seen: Array<[string, string, any]> = [];
  const { deps } = makeDeps({
    resolveUid: async () => null, // customer not linked yet
    setEntitlement: async (u, p, o) => void seen.push([u, p, o]),
  });
  const ev = subEvent("active");
  (ev.data.object as any).customer = "cus_new";
  (ev.data.object as any).metadata = { uid: "user-meta", app: "sonicwave" };
  await handleStripeEvent(ev, deps);
  assert.equal(seen[0]![0], "user-meta");
  assert.equal(seen[0]![1], "PRO");
  assert.equal(seen[0]![2].customerId, "cus_new"); // customer persisted with the entitlement
});

test("another V12 app's subscription (no metadata, unknown customer) is ignored, not retried forever", async () => {
  const { deps, processed } = makeDeps({ resolveUid: async () => null });
  const ev = subEvent("active");
  (ev.data.object as any).customer = "cus_other_app";
  const r = await handleStripeEvent(ev, deps);
  assert.equal(r.action, "not_ours");
  assert.ok(processed.has("evt_1"));
});

test("OUR subscription whose customer cannot be resolved yet throws so Stripe retries", async () => {
  const { deps, processed } = makeDeps({ resolveUid: async () => null });
  const ev = subEvent("active");
  (ev.data.object as any).customer = "cus_early";
  (ev.data.object as any).metadata = { app: "sonicwave" }; // no uid, not linked
  await assert.rejects(handleStripeEvent(ev, deps), /unresolved_customer/);
  assert.equal(processed.size, 0); // not marked processed -> retry is possible
});

test("shared Stripe account: another V12 app's sale never touches a SonicWave member and never errors", async () => {
  const linked: string[] = [];
  const { deps, entitlements } = makeDeps({ linkCustomer: async (uid) => void linked.push(uid) });
  entitlements.set("user-1", "PRO");
  const other = { customer: "cus_1", client_reference_id: "user-1", metadata: { app: "sonicstream", uid: "user-1" } };
  const items = { data: [{ price: { id: "price_other_app" } }] };
  for (const [i, e] of ([
    ["checkout.session.completed", { id: "cs", ...other }],
    ["checkout.session.completed", { id: "cs", ...other, metadata: {} }],
    ["customer.subscription.created", { id: "s", status: "active", items, ...other }],
    ["customer.subscription.updated", { id: "s", status: "active", items, ...other }],
    ["customer.subscription.deleted", { id: "s", ...other }],
    ["customer.subscription.updated", { id: "s", status: "active", items, customer: "cus_unknown", metadata: { uid: "user-1" } }],
  ] as [string, any][]).entries()) {
    assert.equal((await handleStripeEvent({ id: "o" + i, type: e[0], data: { object: e[1] } }, deps)).action, "not_ours", e[0]);
  }
  assert.equal(entitlements.get("user-1"), "PRO"); assert.deepEqual(linked, []);
  const mine = { ...other, metadata: { app: "sonicwave", uid: "user-1" } };
  assert.equal((await handleStripeEvent({ id: "m1", type: "checkout.session.completed", data: { object: { id: "cs", ...mine } } }, deps)).action, "checkout_linked");
  await assert.rejects(handleStripeEvent({ id: "m2", type: "customer.subscription.updated", data: { object: { id: "s", status: "active", items, ...mine } } }, deps), /unmapped_price/);
});
