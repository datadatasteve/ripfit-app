-- 045: warm-up/cool-down roles, routine cooldown NULL fix, target-source pref.
--
-- 1) Routine cooldown fix (results-3-1 follow-up #1, Steve approved 12/31/26:
--    "fix cooldown timer for all"). routine_exercises.cooldown_seconds carried
--    a DB default of 60 (migration 014), so every routine workout resolved to
--    60 and never reached the user's global rest default. Dropping the default
--    makes "no cooldown chosen" a real NULL, so the client chain
--    (per-exercise override -> routine cooldown -> exercise rest -> user
--    default -> 60) applies to routine and program workouts too.
--    Existing 60 rows are indistinguishable from the old default, so they are
--    nulled as well; 60 was also the app-wide default, so visible behaviour
--    only changes for users who set a different global default. Explicit
--    non-60 cooldowns are kept.
ALTER TABLE routine_exercises ALTER COLUMN cooldown_seconds DROP DEFAULT;
UPDATE routine_exercises SET cooldown_seconds = NULL WHERE cooldown_seconds = 60;

-- 2) Warm-up / cool-down role on an exercise slot (Steve item 4). NULL = a
--    regular exercise. Set in the routine builder (per row or bulk in select
--    mode) and taggable on any exercise of an active workout, post-hoc.
ALTER TABLE routine_exercises ADD COLUMN IF NOT EXISTS role VARCHAR(10);
ALTER TABLE routine_exercises DROP CONSTRAINT IF EXISTS routine_exercises_role_allowed;
ALTER TABLE routine_exercises ADD CONSTRAINT routine_exercises_role_allowed
  CHECK (role IN ('warmup', 'cooldown'));

ALTER TABLE workout_exercises ADD COLUMN IF NOT EXISTS role VARCHAR(10);
ALTER TABLE workout_exercises DROP CONSTRAINT IF EXISTS workout_exercises_role_allowed;
ALTER TABLE workout_exercises ADD CONSTRAINT workout_exercises_role_allowed
  CHECK (role IN ('warmup', 'cooldown'));

-- 3) Auto set-tagging target source (Steve item 4): 'stored' = the target
--    saved on the exercise/routine, 'previous' = the last session's numbers
--    for that exercise, 'off' = never auto-tag. Failure is never highlighted
--    mid-workout; the comparison feeds the post-finish summary and, later,
--    stats-center trends.
ALTER TABLE users ADD COLUMN IF NOT EXISTS set_target_source VARCHAR(10) NOT NULL DEFAULT 'stored';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_set_target_source_allowed;
ALTER TABLE users ADD CONSTRAINT users_set_target_source_allowed
  CHECK (set_target_source IN ('stored', 'previous', 'off'));
