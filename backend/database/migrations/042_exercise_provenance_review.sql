-- Migration 042 (Phase 2-2): exercise provenance, license and review status.
--
-- Additive only; guarded so re-runs are no-ops. Note: exercises.source (027)
-- marks creation origin ('admin' vs 'user_generated') and is NOT touched here.
-- The new fields record WHERE an exercise's content came from and under what
-- license, plus an admin review state. Existing rows are backfilled: the base
-- dataset (yuhonas/free-exercise-db) is public domain under the Unlicense;
-- user-created rows are marked as user-created. Everything imported by the
-- Phase 2-2 seed scripts starts as 'draft' (the scripts set that explicitly).
--
--  1. source_name / source_url / source_license / source_author /
--     attribution_text — provenance and license per exercise. Attribution is
--     shown on the exercise detail page when the license requires it, and the
--     Credits page lists every distinct combination.
--  2. review_status — 'reviewed' or 'draft'. Generated or imported content
--     starts as 'draft' so the owner can approve it in the admin screens.

ALTER TABLE exercises ADD COLUMN IF NOT EXISTS source_name TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS source_license TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS source_author TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS attribution_text TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'reviewed';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'exercises_review_status_allowed') THEN
    ALTER TABLE exercises ADD CONSTRAINT exercises_review_status_allowed
      CHECK (review_status IN ('reviewed', 'draft'));
  END IF;
END $$;

-- Backfill (idempotent: only fills rows that are still empty).
-- Base-dataset rows: everything that is not user-created and has no provenance yet.
UPDATE exercises
   SET source_name = 'Free Exercise DB (yuhonas/free-exercise-db)',
       source_url = 'https://github.com/yuhonas/free-exercise-db',
       source_license = 'Unlicense (public domain)',
       source_author = 'Yuhonas and contributors'
 WHERE source_name IS NULL
   AND is_custom = FALSE
   AND source <> 'user_generated';

-- User-created rows.
UPDATE exercises
   SET source_name = 'User created',
       source_license = NULL,
       source_author = NULL
 WHERE source_name IS NULL
   AND (is_custom = TRUE OR source = 'user_generated');
