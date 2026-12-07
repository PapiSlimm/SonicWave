-- Migration 004: AI generation usage tracking for per-plan quota enforcement.
-- Records each call to POST /api/ai/generate-track so the billing layer can
-- count how many generations the user has consumed this calendar month.
-- Intentionally lightweight: no foreign-key to generated_tracks so a failed
-- generation attempt (bad API key, network error) can still be counted before
-- the track row is written — quota burn should be pre-flight, not post-flight.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_generation_usage (
  id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
  user_id     TEXT        NOT NULL,
  track_id    TEXT,                       -- set after successful generation
  project_id  TEXT,                       -- informational; null for ad-hoc
  status      TEXT        NOT NULL DEFAULT 'success',  -- 'success' | 'failed'
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fast monthly count per user: covers the common quota check query.
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_month
  ON ai_generation_usage (user_id, created_at DESC);

COMMIT;
