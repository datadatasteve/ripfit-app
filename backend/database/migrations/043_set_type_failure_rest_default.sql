-- Migration 043 (Phase 3-1): set-type 'failure' and a global rest default.
--
-- Additive only; guarded so re-runs are no-ops.
--
--  1. workout_sets.set_type gains 'failure' (the Log Set card's set-type
--     chips: normal / warmup / drop / failure). The constraint is recreated
--     with the same pattern migration 028 used, so reruns are safe.
--  2. users.rest_default_seconds — the global fallback for the post-set rest
--     timer. The chain stays: per-exercise override -> routine cooldown_seconds
--     -> exercise rest_timer_seconds -> this default -> 60. Range 0-600 s.

-- 1. set_type constraint
ALTER TABLE workout_sets DROP CONSTRAINT IF EXISTS workout_sets_set_type_allowed;
ALTER TABLE workout_sets ADD CONSTRAINT workout_sets_set_type_allowed
  CHECK (set_type IN ('normal', 'warmup', 'drop', 'superset',
                      'emom', 'tabata', 'amrap', 'interval', 'failure'));

-- 2. Global rest default
ALTER TABLE users ADD COLUMN IF NOT EXISTS rest_default_seconds INTEGER NOT NULL DEFAULT 60;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_rest_default_seconds_range') THEN
    ALTER TABLE users ADD CONSTRAINT users_rest_default_seconds_range
      CHECK (rest_default_seconds BETWEEN 0 AND 600);
  END IF;
END $$;