-- Migration 012: pay-per-use AI credit. Amounts are integer micro-dollars (1 USD = 1,000,000), never floats.
-- The balance is always SUM(amount_micros) of an append-only ledger. Every id is deterministic, so a repeated
-- Stripe event or a repeated refund can only ever be recorded once.
BEGIN;
CREATE TABLE IF NOT EXISTS ai_credit_ledger (
  id            TEXT        PRIMARY KEY,
  user_id       TEXT        NOT NULL,
  kind          TEXT        NOT NULL,
  amount_micros BIGINT      NOT NULL,
  reference     TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ai_credit_ledger_sign CHECK (
    (kind IN ('purchase', 'refund') AND amount_micros > 0) OR
    (kind IN ('charge', 'purchase_reversal') AND amount_micros < 0))
);
CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_user ON ai_credit_ledger (user_id);
CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_reference ON ai_credit_ledger (reference) WHERE reference IS NOT NULL;
-- What each generation cost us and what the member was charged. Existing rows are MiniMax plan songs.
ALTER TABLE ai_generation_usage ADD COLUMN IF NOT EXISTS provider     TEXT NOT NULL DEFAULT 'minimax';
ALTER TABLE ai_generation_usage ADD COLUMN IF NOT EXISTS cost_micros  BIGINT;
ALTER TABLE ai_generation_usage ADD COLUMN IF NOT EXISTS price_micros BIGINT;
COMMIT;
