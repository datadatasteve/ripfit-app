-- RipFit e2e seed (Phase 0B-2). Run against the LOCAL throwaway database only.
-- Idempotent: safe to run before every suite run.
--
-- Test user for the suite (local test values, not a real account):
--   email    e2e@ripfit.test
--   password E2e-Local-Pass1!
-- The password_hash below is bcrypt (cost 12) of that password. The user is
-- marked verified so no verification email is needed (registering through the
-- API would try to send a real email, so the suite never registers).

INSERT INTO users (username, email, password_hash, email_verified)
VALUES ('e2e_tester', 'e2e@ripfit.test',
        '$2b$12$I3no74pVwSEjvNFY4qydQuG4VnlAVzDbi6ktMTWBmULb6gyWQb3eG', TRUE)
ON CONFLICT DO NOTHING;

-- Tempo settings the Start Set test expects (3 lead-in beeps, clicks on).
UPDATE users SET tempo_countdown_beeps = 3, tempo_click_track_enabled = TRUE,
                 tempo_track_with_timers = FALSE
 WHERE email = 'e2e@ripfit.test';

-- One food in the local foods table for the nutrition smoke test.
INSERT INTO foods (name, brand, serving_size, serving_unit, calories_per_100g,
                   protein_per_100g, carbs_per_100g, fat_per_100g, source, is_verified)
SELECT 'E2E Rolled Oats', 'RipFit Test', 40, 'g', 375, 13, 67, 7, 'custom', FALSE
WHERE NOT EXISTS (SELECT 1 FROM foods WHERE name = 'E2E Rolled Oats');

-- Phase 2-1: a local admin test user for the admin coverage tests (same local
-- test password as the e2e user; local throwaway database only).
INSERT INTO users (username, email, password_hash, email_verified, is_admin)
SELECT 'e2e_admin', 'e2e-admin@ripfit.test', password_hash, TRUE, TRUE FROM users WHERE email = 'e2e@ripfit.test'
ON CONFLICT DO NOTHING;
UPDATE users SET is_admin = TRUE WHERE email = 'e2e-admin@ripfit.test';
-- The video-button preference starts hidden for the e2e user on every run.
UPDATE users SET exercise_video_visible = FALSE, exercise_video_demo = 'male' WHERE email = 'e2e@ripfit.test';

-- Phase 2-2: e2e exercise fixtures. helpers.js exerciseId() looks up exercises
-- by exact name; "Bench Press" and "Overhead Press" are not in the yuhonas
-- dataset, so the suite needs them locally. Idempotent. Bench Press carries
-- the alias, equipment and muscle data the exercise-detail test expects.
INSERT INTO exercises (name, description, category, equipment_type,
                       muscles_primary, muscles_secondary, instructions)
SELECT 'Bench Press',
       'Lie on a flat bench, lower the bar to mid-chest, then press it back up.',
       'Chest', 'Barbell',
       ARRAY['chest'], ARRAY['triceps'],
       ARRAY['Lie flat on a bench, grip the bar slightly wider than shoulders.',
             'Lower the bar to mid-chest with control.',
             'Press the bar back up until arms are extended.']
WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE name = 'Bench Press');

INSERT INTO exercise_aliases (exercise_id, alias)
SELECT id, 'Flat bench press' FROM exercises WHERE name = 'Bench Press'
  AND NOT EXISTS (SELECT 1 FROM exercise_aliases ea WHERE ea.exercise_id = exercises.id AND ea.alias = 'Flat bench press');

INSERT INTO exercises (name, description, category, equipment_type,
                       muscles_primary, muscles_secondary, instructions)
SELECT 'Overhead Press',
       'Press the bar from the shoulders to overhead while standing.',
       'Shoulders', 'Barbell',
       ARRAY['front-deltoids'], ARRAY['triceps'],
       ARRAY['Hold the bar at shoulder height, palms facing forward.',
             'Brace the core and press the bar overhead.',
             'Lower with control back to the shoulders.']
WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE name = 'Overhead Press');

-- Phase 3-1: search-fix fixtures. The biceps/triceps search filter matches
-- the muscle arrays (the subcategory column is empty on Arms rows), so these
-- rows carry the muscles the filter looks for. Idempotent.
INSERT INTO exercises (name, description, category, equipment_type,
                       muscles_primary, muscles_secondary, instructions)
SELECT 'Cable Triceps Pushdown',
       'Push the cable down by extending the elbows.',
       'Arms', 'Cable',
       ARRAY['triceps'], ARRAY[]::text[],
       ARRAY['Set the pulley high and grip the bar.',
             'Keep the elbows pinned to the sides.',
             'Extend the elbows fully, then return with control.']
WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE name = 'Cable Triceps Pushdown');

INSERT INTO exercises (name, description, category, equipment_type,
                       muscles_primary, muscles_secondary, instructions)
SELECT 'Incline Dumbbell Bicep Curl',
       'Curl the dumbbells from an incline bench position.',
       'Arms', 'Dumbbell',
       ARRAY['biceps'], ARRAY[]::text[],
       ARRAY['Sit back on an incline bench with the arms hanging.',
             'Curl the weights up without moving the elbows.',
             'Lower with control to a full stretch.']
WHERE NOT EXISTS (SELECT 1 FROM exercises WHERE name = 'Incline Dumbbell Bicep Curl');
