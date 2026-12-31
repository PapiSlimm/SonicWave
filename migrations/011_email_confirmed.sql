-- Migration 011: when a member proved the address is theirs. Nothing is locked for anyone who has not.
BEGIN;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
COMMIT;
