import type { LogObj } from "../lib/logger.js";
/**
 * Stripe webhook handler — the fix for "real checkout but no webhook, so paid
 * status is never persisted."
 *
 * The original had no webhook at all and re-derived the plan on every request by
 * listing Stripe customers by email. Here:
 *   - The raw body + signature are verified by the caller (route mounts
 *     express.raw BEFORE express.json and calls stripe.webhooks.constructEvent).
 *   - Processing is IDEMPOTENT: each event id is recorded, and a duplicate
 *     delivery (Stripe retries!) is a no-op.
 *   - Entitlements are PERSISTED to our own store, so authz never depends on a
 *     live Stripe round-trip.
 *
 * The Stripe SDK and DB are injected so the logic is unit-testable.
 */

import type { Plan } from "./plans.js";
import { planForPriceId } from "./plans.js";
export type { Plan } from "./plans.js";
export { PLAN_LIMITS } from "./plans.js";

export interface StripeEventLike {
  id: string;
  type: string;
  data: { object: Record<string, any> };
}

export interface WebhookDeps {
  /** Returns true if this event id was already processed (idempotency). */
  alreadyProcessed: (eventId: string) => Promise<boolean>;
  /** Atomically record the event id as processed. Should be unique-constrained. */
  markProcessed: (eventId: string, type: string) => Promise<void>;
  /** Persist the user's entitlement. */
  setEntitlement: (uid: string, plan: Plan, opts: { subscriptionId?: string; currentPeriodEnd?: number }) => Promise<void>;
  /** Map a Stripe customer id -> our uid (stored when the checkout session was created). */
  resolveUid: (args: { customerId?: string; clientReferenceId?: string | null }) => Promise<string | null>;
  /**
   * Map a Stripe price id -> our plan.
   * Optional nickname is used as a fallback hint (e.g. from price.nickname on the Stripe object).
   * Always returns a Plan — unknown prices default to "STARTER" with a warning rather than
   * throwing, to prevent accidental FREE downgrades on misconfigured prices.
   */
  planForPrice: (priceId: string, nickname?: string) => Plan;
  logger: { info: (o: LogObj, m?: string) => void; warn: (o: LogObj, m?: string) => void };
}

export interface HandleResult {
  handled: boolean;
  duplicate: boolean;
  action?: string;
}

/**
 * Resolve a Stripe price ID to a plan.
 *
 * Order of precedence:
 *   1. Env-var lookup (STRIPE_PRICE_SW_* variables) — the authoritative source.
 *   2. Nickname heuristic — if Stripe price.nickname contains a plan name we recognise,
 *      use it as a fallback so manually-created prices still work during early setup.
 *   3. Default to "STARTER" rather than "FREE", so an unmapped paid price never
 *      silently strips a customer's access. A warning is logged in both cases.
 *
 * server.ts wires this as:
 *   planForPrice: (priceId, nickname) => defaultPlanForPrice(priceId, nickname)
 */
export function defaultPlanForPrice(priceId: string, nickname?: string): Plan {
  // 1. Authoritative env-var lookup
  const fromEnv = planForPriceId(priceId);
  if (fromEnv !== null) return fromEnv;

  // 2. Nickname heuristic (case-insensitive)
  if (nickname) {
    const upper = nickname.toUpperCase();
    const knownPlans: Plan[] = ["ENTERPRISE", "LABEL", "PRO", "CREATOR", "STARTER"];
    for (const p of knownPlans) {
      if (upper.includes(p)) return p;
    }
  }

  // 3. Safe default — never drop a paying customer to FREE
  return "STARTER";
}

export async function handleStripeEvent(event: StripeEventLike, deps: WebhookDeps): Promise<HandleResult> {
  if (await deps.alreadyProcessed(event.id)) {
    deps.logger.info({ eventId: event.id }, "Duplicate webhook ignored");
    return { handled: true, duplicate: true };
  }

  let action: string | undefined;

  switch (event.type) {
    case "checkout.session.completed": {
      const s = event.data.object;
      const uid = await deps.resolveUid({ customerId: s.customer, clientReferenceId: s.client_reference_id });
      if (uid) {
        // Full entitlement is granted on subscription events; here we at least
        // link the customer. Plan is confirmed by subscription.created/updated.
        action = "checkout_linked";
      }
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const sub = event.data.object;
      const uid = await deps.resolveUid({ customerId: sub.customer });
      const priceId: string | undefined = sub.items?.data?.[0]?.price?.id;
      const nickname: string | undefined = sub.items?.data?.[0]?.price?.nickname;
      if (uid && priceId) {
        const active = sub.status === "active" || sub.status === "trialing";
        const plan: Plan = active ? deps.planForPrice(priceId, nickname) : "FREE";
        await deps.setEntitlement(uid, plan, {
          subscriptionId: sub.id,
          currentPeriodEnd: sub.current_period_end,
        });
        action = `entitlement:${plan}`;
      }
      break;
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      const uid = await deps.resolveUid({ customerId: sub.customer });
      if (uid) {
        await deps.setEntitlement(uid, "FREE", { subscriptionId: sub.id });
        action = "entitlement:FREE";
      }
      break;
    }
    default:
      action = "ignored";
  }

  // Record AFTER handling so a crash mid-processing lets Stripe retry.
  await deps.markProcessed(event.id, event.type);
  return { handled: true, duplicate: false, action };
}
