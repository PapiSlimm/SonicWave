/**
 * SonicWave plan <-> Stripe Price mapping.
 *
 * Stripe Price IDs are opaque (price_1Abc...), so a plan can never be inferred
 * from the text of an ID. Every sellable price is named in the environment and
 * looked up exactly. An unknown price returns null: the webhook then refuses to
 * change the customer's plan rather than dropping a payer to FREE.
 *
 * Required env vars (set in Render dashboard, never committed):
 *   STRIPE_PRICE_SW_STARTER_MONTHLY   — $9.99/mo
 *   STRIPE_PRICE_SW_CREATOR_MONTHLY   — $19.99/mo
 *   STRIPE_PRICE_SW_PRO_MONTHLY       — $49.99/mo
 *   STRIPE_PRICE_SW_LABEL_MONTHLY     — $99.99/mo
 *   STRIPE_PRICE_SW_ENTERPRISE        — $249.00/mo (single price, no annual)
 */
export const PAID_PLANS = ["STARTER", "CREATOR", "PRO", "LABEL"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type Plan = "FREE" | PaidPlan | "ENTERPRISE";
export type Interval = "MONTHLY" | "ANNUAL";

type Env = Record<string, string | undefined>;

/** Env var holding the Stripe Price ID, e.g. STRIPE_PRICE_SW_PRO_MONTHLY. */
export function priceEnvName(plan: PaidPlan, interval: Interval): string {
  return `STRIPE_PRICE_SW_${plan}_${interval}`;
}

export function priceIdFor(plan: PaidPlan, interval: Interval, env: Env = process.env): string | null {
  return env[priceEnvName(plan, interval)] || null;
}

export function planForPriceId(priceId: string, env: Env = process.env): Plan | null {
  if (!priceId) return null;
  for (const plan of PAID_PLANS) {
    for (const interval of ["MONTHLY", "ANNUAL"] as const) {
      if (priceIdFor(plan, interval, env) === priceId) return plan;
    }
  }
  if (env.STRIPE_PRICE_SW_ENTERPRISE === priceId) return "ENTERPRISE";
  return null;
}

export function isPaidPlan(v: unknown): v is PaidPlan {
  return typeof v === "string" && (PAID_PLANS as readonly string[]).includes(v);
}

/**
 * Per-tier quota limits used by the AI generation route (SW-015).
 * null = unlimited (ENTERPRISE only).
 */
export const PLAN_LIMITS: Record<Plan, {
  aiGenerationsPerMonth: number | null;
  storageGb: number | null;
  seats: number | null;
}> = {
  FREE:       { aiGenerationsPerMonth: 0,    storageGb: 1,    seats: 1 },
  STARTER:    { aiGenerationsPerMonth: 5,    storageGb: 10,   seats: 1 },
  CREATOR:    { aiGenerationsPerMonth: 20,   storageGb: 50,   seats: 2 },
  PRO:        { aiGenerationsPerMonth: 60,   storageGb: 200,  seats: 5 },
  LABEL:      { aiGenerationsPerMonth: 200,  storageGb: 1000, seats: 15 },
  ENTERPRISE: { aiGenerationsPerMonth: null, storageGb: null, seats: null },
};
