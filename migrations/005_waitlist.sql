CREATE TABLE IF NOT EXISTS waitlist (
  email      TEXT PRIMARY KEY,
  source     TEXT NOT NULL DEFAULT 'launch-page',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
