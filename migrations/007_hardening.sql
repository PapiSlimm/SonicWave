-- Migration 007: L100.1 hardening.
--  * ai_generation_usage gains a 'pending' status so quota is RESERVED before
--    the (minutes-long) MiniMax call instead of counted after it.
--  * Entitlement lookups by Stripe customer are indexed + de-duplicated.
-- All statements are idempotent.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_ai_usage_user_status_month
  ON ai_generation_usage (user_id, status, created_at DESC);

-- One entitlement row per Stripe customer (NULLs are allowed and not compared).
CREATE UNIQUE INDEX IF NOT EXISTS uidx_entitlements_stripe_customer
  ON entitlements (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

COMMIT;
