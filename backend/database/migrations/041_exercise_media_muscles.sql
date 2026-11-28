-- Migration 041 (Phase 2-1): exercise videos, muscles and coverage.
--
-- Additive only. The exercise data itself (muscles, equipment spelling, Legs
-- subcategories, starter aliases) is filled by one-off scripts in
-- backend/scripts/one-off/, not here, so this migration changes no row.
-- The video columns (video_url_male / video_url_female, 021) and the muscle
-- columns (muscles_primary / muscles_secondary, 006) already exist.
--
--  1. The in-workout video button: shown or hidden, and which demo (male /
--     female) when both exist. Remembered per user; default hidden.
--  2. Where an exercise's muscle mapping came from (dataset backfill or an
--     admin edit), so a re-run of the backfill never overwrites an admin edit.

ALTER TABLE users ADD COLUMN IF NOT EXISTS exercise_video_visible BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS exercise_video_demo TEXT NOT NULL DEFAULT 'male';

ALTER TABLE exercises ADD COLUMN IF NOT EXISTS muscles_source TEXT;   -- NULL | dataset | admin

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_exercise_video_demo_allowed') THEN
    ALTER TABLE users ADD CONSTRAINT users_exercise_video_demo_allowed CHECK (exercise_video_demo IN ('male', 'female'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exercises_muscles_source_allowed') THEN
    ALTER TABLE exercises ADD CONSTRAINT exercises_muscles_source_allowed CHECK (muscles_source IS NULL OR muscles_source IN ('dataset', 'admin'));
  END IF;
END $$;
