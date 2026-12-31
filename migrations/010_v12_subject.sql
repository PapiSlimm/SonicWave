-- Migration 010: accounts opened from SonicStream. The subject is SonicStream's permanent user id, so a member
-- who changes their email there still lands in the same SonicWave account.
BEGIN;
ALTER TABLE users ADD COLUMN IF NOT EXISTS v12_subject TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_v12_subject_uidx ON users (v12_subject) WHERE v12_subject IS NOT NULL;
COMMIT;
