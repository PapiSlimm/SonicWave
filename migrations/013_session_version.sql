-- Migration 013: a password reset ends every earlier sign-in (L106.0).
-- Existing sign-ins carry no number and count as 0, so nobody is signed out by this update.
BEGIN;
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
COMMIT;
