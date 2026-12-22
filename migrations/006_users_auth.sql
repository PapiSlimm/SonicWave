-- Migration 006: users table for self-hosted JWT auth (L100.1, P0).
-- authRoutes.ts reads/writes `users`, but no earlier migration created it, so
-- register / login / me failed on every freshly initialised database.
-- Ids are TEXT to match projects.user_id, entitlements.user_id, etc.

BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
  email         TEXT        NOT NULL,
  password_hash TEXT        NOT NULL,
  display_name  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Case-insensitive uniqueness: closes the check-then-insert race in /register.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uidx ON users (lower(email));

COMMIT;
