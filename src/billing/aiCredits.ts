/**
 * Prepaid AI credit: an append-only ledger (migration 012).
 *
 *   hold    -> under a per-user lock: check the balance, record the usage row as pending and charge it.
 *   succeed -> pending becomes success in the same transaction that stores the track.
 *   fail    -> pending becomes failed and the full charge is refunded.
 *
 * A generation can leave `pending` once only, so it is never both delivered and refunded, and never
 * refunded twice. If the server stops mid-generation, the hold is refunded once it is STALE_MIN old
 * (well past the generation timeout).
 */
import type { Query, WithTx } from "../ai/quota.js";
import { MICROS_PER_CENT } from "./aiPricing.js";

export const STALE_MIN = 20;
export const ACE_PROVIDER = "ace-step";

const lock = (q: Query, uid: string) => q("SELECT pg_advisory_xact_lock(hashtext($1))", [`ai-credits:${uid}`]);

async function refundUsage(q: Query, uid: string, usageId: string, priceMicros: number) {
  await q("INSERT INTO ai_credit_ledger (id, user_id, kind, amount_micros) VALUES ($1, $2, 'refund', $3) ON CONFLICT (id) DO NOTHING",
    [`refund:${usageId}`, uid, priceMicros]);
}

async function currentBalance(q: Query, uid: string): Promise<number> {
  const stale = await q(
    `UPDATE ai_generation_usage SET status = 'failed'
      WHERE user_id = $1 AND provider = $2 AND status = 'pending' AND created_at < now() - make_interval(mins => $3::int)
      RETURNING id, price_micros`, [uid, ACE_PROVIDER, STALE_MIN]);
  for (const r of stale.rows) await refundUsage(q, uid, r.id, Number(r.price_micros));
  const { rows } = await q("SELECT COALESCE(SUM(amount_micros), 0)::text AS total FROM ai_credit_ledger WHERE user_id = $1", [uid]);
  return Number(rows[0].total);
}

export const creditBalance = (withTx: WithTx, uid: string) => withTx(async (q) => { await lock(q, uid); return currentBalance(q, uid); });

export interface Hold { id: string; uid: string; projectId: string | null; costMicros: number; priceMicros: number }

export async function holdCredit(withTx: WithTx, h: Hold): Promise<{ ok: boolean; balanceMicros: number }> {
  if (!Number.isSafeInteger(h.priceMicros) || h.priceMicros <= 0) throw new Error("Invalid AI price");
  return withTx(async (q) => {
    await lock(q, h.uid);
    const balance = await currentBalance(q, h.uid);
    if (balance < h.priceMicros) return { ok: false, balanceMicros: balance };
    await q(`INSERT INTO ai_generation_usage (id, user_id, project_id, status, provider, cost_micros, price_micros)
             VALUES ($1, $2, $3, 'pending', $4, $5, $6)`, [h.id, h.uid, h.projectId, ACE_PROVIDER, h.costMicros, h.priceMicros]);
    await q("INSERT INTO ai_credit_ledger (id, user_id, kind, amount_micros) VALUES ($1, $2, 'charge', $3)", [`charge:${h.id}`, h.uid, -h.priceMicros]);
    return { ok: true, balanceMicros: balance - h.priceMicros };
  });
}

/** Deliver: `store` saves the track in the same transaction, so a member is only charged for audio that exists. */
export async function settleHoldSuccess(withTx: WithTx, h: Hold, trackId: string, store: (q: Query) => Promise<void>): Promise<void> {
  await withTx(async (q) => {
    await lock(q, h.uid);
    const { rows } = await q("UPDATE ai_generation_usage SET status = 'success', track_id = $2 WHERE id = $1 AND status = 'pending' RETURNING id", [h.id, trackId]);
    if (!rows.length) throw new Error("generation_no_longer_pending");
    await store(q);
  });
}

export async function settleHoldFailed(withTx: WithTx, h: Hold): Promise<void> {
  await withTx(async (q) => {
    await lock(q, h.uid);
    const { rows } = await q("UPDATE ai_generation_usage SET status = 'failed' WHERE id = $1 AND status = 'pending' RETURNING id", [h.id]);
    if (rows.length) await refundUsage(q, h.uid, h.id, h.priceMicros);
  });
}

/** Stripe side. Both are safe to call any number of times for the same payment. */
export function makeCreditStore(withTx: WithTx) {
  return {
    purchase: (p: { sessionId: string; uid: string; amountCents: number; paymentIntent: string | null }) => withTx(async (q) => {
      if (!Number.isSafeInteger(p.amountCents) || p.amountCents <= 0) throw new Error("invalid_credit_amount");
      await q(`INSERT INTO ai_credit_ledger (id, user_id, kind, amount_micros, reference) VALUES ($1, $2, 'purchase', $3, $4)
               ON CONFLICT (id) DO NOTHING`, [`stripe:${p.sessionId}`, p.uid, p.amountCents * MICROS_PER_CENT, p.paymentIntent]);
    }),
    /** `refundedCents` is Stripe's running total for the charge. Returns false when the payment was not a credit purchase. */
    reverse: (p: { paymentIntent: string; refundedCents: number }) => withTx(async (q) => {
      const { rows: [buy] } = await q("SELECT user_id FROM ai_credit_ledger WHERE reference = $1 AND kind = 'purchase'", [p.paymentIntent]);
      if (!buy) return false;
      await lock(q, buy.user_id);
      const { rows: [done] } = await q("SELECT COALESCE(-SUM(amount_micros), 0)::text AS total FROM ai_credit_ledger WHERE reference = $1 AND kind = 'purchase_reversal'", [p.paymentIntent]);
      const due = p.refundedCents * MICROS_PER_CENT - Number(done.total);
      if (due > 0) await q(`INSERT INTO ai_credit_ledger (id, user_id, kind, amount_micros, reference) VALUES ($1, $2, 'purchase_reversal', $3, $4)
                            ON CONFLICT (id) DO NOTHING`, [`reversal:${p.paymentIntent}:${p.refundedCents}`, buy.user_id, -due, p.paymentIntent]);
      return true;
    }),
  };
}
export type CreditStore = ReturnType<typeof makeCreditStore>;
