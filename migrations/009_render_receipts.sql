-- Durable completed render receipts survive Redis retention/replacement.
-- Existing queued/legacy rows remain intact and are not inferred as completed.
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS project_version INTEGER;
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS quality JSONB;
