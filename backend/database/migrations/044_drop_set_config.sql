-- Migration 044: user-configurable drop sets (Phase 3-1 fix run).
-- The 3-1 quick-add hardcoded "+3 sets at 80%". These columns make the
-- count and the weight reduction user-settable, and drop_set_templates
-- stores named presets (same pattern as tempo_templates, migration 025).

ALTER TABLE users ADD COLUMN IF NOT EXISTS drop_set_default_count INTEGER NOT NULL DEFAULT 3;
ALTER TABLE users ADD COLUMN IF NOT EXISTS drop_set_default_reduction INTEGER NOT NULL DEFAULT 20;

-- Guarded CHECK constraints: drop and re-add so a hand re-run is a no-op.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_drop_set_default_count_check;
ALTER TABLE users ADD CONSTRAINT users_drop_set_default_count_check
  CHECK (drop_set_default_count BETWEEN 1 AND 10);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_drop_set_default_reduction_check;
ALTER TABLE users ADD CONSTRAINT users_drop_set_default_reduction_check
  CHECK (drop_set_default_reduction BETWEEN 1 AND 90);

CREATE TABLE IF NOT EXISTS drop_set_templates (
  id serial PRIMARY KEY,
  user_id integer REFERENCES users(id) ON DELETE CASCADE NOT NULL,
  name varchar NOT NULL,
  set_count integer NOT NULL CHECK (set_count BETWEEN 1 AND 10),
  reduction_percent integer NOT NULL CHECK (reduction_percent BETWEEN 1 AND 90),
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_drop_set_templates_user ON drop_set_templates(user_id);
