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
import type { CreditStore } from "./aiCredits.js";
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
  setEntitlement: (uid: string, plan: Plan, opts: { subscriptionId?: string; currentPeriodEnd?: number; customerId?: string }) => Promise<void>;
  /** Persist the Stripe customer <-> uid link (so later subscription events resolve). */
  linkCustomer?: (uid: string, customerId: string, subscriptionId?: string) => Promise<void>;
  /** Map a Stripe customer id -> our uid (stored when the checkout session was created). */
  resolveUid: (args: { customerId?: string; clientReferenceId?: string | null }) => Promise<string | null>;
  /**
   * Map a Stripe price id -> our plan, or null if the price is not one of ours.
   * A null for an ACTIVE subscription of one of our customers makes the handler
   * throw (HTTP 500 -> Stripe retries) instead of guessing a plan or dropping the
   * payer to FREE.
   */
  planForPrice: (priceId: string, nickname?: string) => Plan | null;
  /** Prepaid AI credit (L103.0). */
  credits?: CreditStore;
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
export function defaultPlanForPrice(priceId: string, _nickname?: string): Plan | null {
  // Exact env-var lookup only. No nickname guessing and no "STARTER" fallback:
  // an unknown price must never silently grant (or revoke) access.
  return planForPriceId(priceId);
}

export async function handleStripeEvent(event: StripeEventLike, deps: WebhookDeps): Promise<HandleResult> {
  if (await deps.alreadyProcessed(event.id)) {
    deps.logger.info({ eventId: event.id }, "Duplicate webhook ignored");
    return { handled: true, duplicate: true };
  }

  let action: string | undefined;

  // One Stripe account serves every V12 app, and each app's endpoint receives all of their events.
  // SonicWave tags everything it creates; another app's tag means the event is none of our business,
  // even when that app also stores a uid on it.
  const app = event.data.object?.metadata?.app;
  const ours = app === "sonicwave";
  const otherApp = !!app && !ours;

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const s = event.data.object;
      // AI credit pack: a one-time payment. It never touches the member's plan or customer link.
      if (s.metadata?.app === "sonicwave" && s.metadata?.kind === "ai_credits") {
        if (s.payment_status !== "paid") { action = "credit_awaiting_payment"; break; }
        if (!deps.credits || !s.metadata.uid || s.currency !== "usd") throw new Error("credit_purchase_not_recordable");
        await deps.credits.purchase({ sessionId: String(s.id), uid: String(s.metadata.uid), amountCents: s.amount_total,
          paymentIntent: s.payment_intent ? String(s.payment_intent) : null });
        action = "credit_added";
        break;
      }
      if (event.type !== "checkout.session.completed") { action = "ignored"; break; }
      if (!ours) { action = "not_ours"; break; }
      const uid = await deps.resolveUid({ customerId: s.customer, clientReferenceId: s.client_reference_id });
      if (uid && s.customer && deps.linkCustomer) {
        // Persist customer <-> uid NOW. Without this, every later subscription
        // event (which carries only the customer id) cannot be matched to a user
        // and the paying customer never receives their entitlement.
        await deps.linkCustomer(uid, String(s.customer), s.subscription ? String(s.subscription) : undefined);
        action = "checkout_linked";
      }
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const sub = event.data.object;
      if (otherApp) { action = "not_ours"; break; }
      // The uid travels on the subscription itself (set at checkout creation),
      // so this works even if it arrives before checkout.session.completed.
      const uid = (ours && typeof sub.metadata?.uid === "string" && sub.metadata.uid)
        || await deps.resolveUid({ customerId: sub.customer });
      const priceId: string | undefined = sub.items?.data?.[0]?.price?.id;
      const nickname: string | undefined = sub.items?.data?.[0]?.price?.nickname;
      if (!uid) {
        // For ours, fail so Stripe retries once the checkout link exists.
        if (ours) throw new Error(`unresolved_customer:${sub.customer}`);
        action = "not_ours";
        break;
      }
      if (priceId) {
        const active = sub.status === "active" || sub.status === "trialing";
        let plan: Plan = "FREE";
        if (active) {
          const mapped = deps.planForPrice(priceId, nickname);
          if (!mapped) throw new Error(`unmapped_price:${priceId}`); // never guess, never downgrade
          plan = mapped;
        }
        await deps.setEntitlement(uid, plan, {
          subscriptionId: sub.id,
          // Newer Stripe API versions moved the period from the subscription onto its items.
          currentPeriodEnd: sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end,
          customerId: sub.customer ? String(sub.customer) : undefined,
        });
        action = `entitlement:${plan}`;
      }
      break;
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      if (otherApp) { action = "not_ours"; break; }
      const uid = (ours && typeof sub.metadata?.uid === "string" && sub.metadata.uid)
        || await deps.resolveUid({ customerId: sub.customer });
      if (uid) {
        await deps.setEntitlement(uid, "FREE", {
          subscriptionId: sub.id,
          customerId: sub.customer ? String(sub.customer) : undefined,
        });
        action = "entitlement:FREE";
      }
      break;
    }
    case "charge.refunded": {
      // Money returned in Stripe takes the matching credit back. Other apps' charges match nothing.
      const c = event.data.object;
      const mine = c.payment_intent && deps.credits
        ? await deps.credits.reverse({ paymentIntent: String(c.payment_intent), refundedCents: c.amount_refunded }) : false;
      action = mine ? "credit_reversed" : "not_ours";
      break;
    }
    default:
      action = "ignored";
  }

  // Record AFTER handling so a crash mid-processing lets Stripe retry.
  await deps.markProcessed(event.id, event.type);
  return { handled: true, duplicate: false, action };
}
