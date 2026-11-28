-- Migration 040 (Phase 1C-2): trainer content and the test-data mechanism.
--
-- Additive only: new tables, new nullable columns or columns with defaults,
-- and system seed rows (the dummy-client templates and their four seed foods,
-- which are archived so no search ever shows them). Nothing is dropped or
-- renamed, and no existing row changes value. The 1C-1 code keeps working
-- against it. Safe to re-run.
--
--  1. Assignments of a trainer's program or routine to a client (copied, with
--     a link back to the original), permanent or revocable.
--  2. Demo content flag on programs, routines and meal plans.
--  3. Trainer meal plans: items, tags, recipients.
--  4. Messaging: one thread per trainer and client, with read state.
--  5. Dummy clients: a flag and owner on users, the system template set.
--  6. Group-ready tables (empty, no endpoints).

-- ── 1. Assignments ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS trainer_assignments (
  id                  SERIAL PRIMARY KEY,
  trainer_user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relationship_id     INTEGER REFERENCES trainer_client_relationships(id) ON DELETE SET NULL,
  kind                TEXT NOT NULL,                 -- program | routine
  source_program_id   INTEGER REFERENCES programs(id) ON DELETE SET NULL,
  source_routine_id   INTEGER REFERENCES workout_routines(id) ON DELETE SET NULL,
  client_program_id   INTEGER REFERENCES programs(id) ON DELETE SET NULL,
  client_routine_id   INTEGER REFERENCES workout_routines(id) ON DELETE SET NULL,
  mode                TEXT NOT NULL,                 -- permanent | revocable
  ends_on             DATE,                          -- revocable only (trial-type programs)
  status              TEXT NOT NULL DEFAULT 'active',
  ended_at            TIMESTAMPTZ,
  end_reason          TEXT,                          -- date | trainer | relationship_revoked
  created_at          TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT trainer_assignments_kind_allowed CHECK (kind IN ('program', 'routine')),
  CONSTRAINT trainer_assignments_mode_allowed CHECK (mode IN ('permanent', 'revocable')),
  CONSTRAINT trainer_assignments_status_allowed CHECK (status IN ('active', 'ended')),
  CONSTRAINT trainer_assignments_end_reason_allowed CHECK (end_reason IS NULL OR end_reason IN ('date', 'trainer', 'relationship_revoked')),
  CONSTRAINT trainer_assignments_ends_on_revocable CHECK (ends_on IS NULL OR mode = 'revocable')
);
CREATE INDEX IF NOT EXISTS idx_trainer_assignments_client ON trainer_assignments (client_user_id);
CREATE INDEX IF NOT EXISTS idx_trainer_assignments_relationship ON trainer_assignments (relationship_id);

-- The client's copy points back at the trainer's original and its assignment.
ALTER TABLE programs ADD COLUMN IF NOT EXISTS source_program_id INTEGER REFERENCES programs(id) ON DELETE SET NULL;
ALTER TABLE programs ADD COLUMN IF NOT EXISTS assignment_id INTEGER REFERENCES trainer_assignments(id) ON DELETE SET NULL;
ALTER TABLE workout_routines ADD COLUMN IF NOT EXISTS source_routine_id INTEGER REFERENCES workout_routines(id) ON DELETE SET NULL;
ALTER TABLE workout_routines ADD COLUMN IF NOT EXISTS assignment_id INTEGER REFERENCES trainer_assignments(id) ON DELETE SET NULL;

-- ── 2. Demo content ──────────────────────────────────────────────────────────
ALTER TABLE programs ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE workout_routines ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

-- ── 3. Meal plans ────────────────────────────────────────────────────────────
-- audience: all_clients (every active client of the trainer) | selected
-- (meal_plan_recipients). Schedule: starts_on / ends_on, and items by day number.
CREATE TABLE IF NOT EXISTS meal_plans (
  id               SERIAL PRIMARY KEY,
  trainer_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title            TEXT NOT NULL,
  description      TEXT,
  status           TEXT NOT NULL DEFAULT 'draft',
  audience         TEXT,
  starts_on        DATE,
  ends_on          DATE,
  is_demo          BOOLEAN NOT NULL DEFAULT FALSE,
  published_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT meal_plans_title_not_blank CHECK (length(btrim(title)) > 0),
  CONSTRAINT meal_plans_status_allowed CHECK (status IN ('draft', 'published')),
  CONSTRAINT meal_plans_audience_allowed CHECK (audience IS NULL OR audience IN ('all_clients', 'selected')),
  CONSTRAINT meal_plans_dates_ordered CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS idx_meal_plans_trainer ON meal_plans (trainer_user_id);

CREATE TABLE IF NOT EXISTS meal_plan_items (
  id            SERIAL PRIMARY KEY,
  plan_id       INTEGER NOT NULL REFERENCES meal_plans(id) ON DELETE CASCADE,
  day_number    INTEGER NOT NULL DEFAULT 1,
  meal_slot     SMALLINT NOT NULL DEFAULT 1,
  food_id       INTEGER REFERENCES foods(id) ON DELETE SET NULL,
  food_name     TEXT,
  serving_size  NUMERIC(8,2),
  serving_unit  VARCHAR(20) DEFAULT 'g',
  note          TEXT,
  order_index   INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT meal_plan_items_day_range CHECK (day_number BETWEEN 1 AND 366),
  CONSTRAINT meal_plan_items_slot_range CHECK (meal_slot BETWEEN 1 AND 8),
  CONSTRAINT meal_plan_items_has_food CHECK (food_id IS NOT NULL OR food_name IS NOT NULL),
  CONSTRAINT meal_plan_items_serving_positive CHECK (serving_size IS NULL OR serving_size > 0)
);
CREATE INDEX IF NOT EXISTS idx_meal_plan_items_plan ON meal_plan_items (plan_id, day_number, meal_slot, order_index);

CREATE TABLE IF NOT EXISTS meal_plan_tags (
  plan_id  INTEGER NOT NULL REFERENCES meal_plans(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (plan_id, tag),
  CONSTRAINT meal_plan_tags_format CHECK (tag ~ '^[a-z0-9][a-z0-9_-]{0,39}$')
);
CREATE INDEX IF NOT EXISTS idx_meal_plan_tags_tag ON meal_plan_tags (tag);

CREATE TABLE IF NOT EXISTS meal_plan_recipients (
  plan_id         INTEGER NOT NULL REFERENCES meal_plans(id) ON DELETE CASCADE,
  client_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at        TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (plan_id, client_user_id)
);

-- ── 4. Messaging ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS message_threads (
  id               SERIAL PRIMARY KEY,
  trainer_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT message_threads_pair_unique UNIQUE (trainer_user_id, client_user_id),
  CONSTRAINT message_threads_not_self CHECK (trainer_user_id <> client_user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id              BIGSERIAL PRIMARY KEY,
  thread_id       INTEGER NOT NULL REFERENCES message_threads(id) ON DELETE CASCADE,
  sender_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body            TEXT NOT NULL,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  read_at         TIMESTAMPTZ,                -- when the other side read it
  CONSTRAINT messages_body_length CHECK (length(btrim(body)) BETWEEN 1 AND 4000)
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, created_at);

-- ── 5. Dummy clients ─────────────────────────────────────────────────────────
-- A dummy client is a users row that cannot log in, owned by the trainer it
-- was copied for. Excluded from admin user lists and metrics, never notified,
-- never exported.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_dummy BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS dummy_owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS dummy_template_key TEXT;
CREATE INDEX IF NOT EXISTS idx_users_dummy_owner ON users (dummy_owner_user_id) WHERE dummy_owner_user_id IS NOT NULL;

-- The system-owned template set: identical for every user. `data` holds the
-- profile and relative-dated history (days_ago) the copy is built from.
CREATE TABLE IF NOT EXISTS dummy_client_templates (
  template_key  TEXT PRIMARY KEY,
  sort_order    INTEGER NOT NULL,
  display_name  TEXT NOT NULL,
  data          JSONB NOT NULL,
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Seed foods for dummy meals: system rows, archived so they never appear in a
-- search or can be newly logged; dummy meals reference them by source_id.
INSERT INTO foods (name, calories_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, fiber_per_100g, sugar_per_100g, serving_size, serving_unit, source, source_id, is_custom, is_verified, archived_at)
SELECT v.name, v.kcal, v.p, v.c, v.f, v.fi, v.s, v.sz, 'g', 'dummy_seed', v.sid, FALSE, TRUE, NOW()
FROM (VALUES
  ('Demo rolled oats',      375::numeric, 13::numeric, 67::numeric, 7::numeric, 10::numeric, 1::numeric, 40::numeric, 'dummy-oats'),
  ('Demo chicken breast',   165, 31, 0, 3.6, 0, 0, 120, 'dummy-chicken'),
  ('Demo white rice',       130, 2.7, 28, 0.3, 0.4, 0.1, 150, 'dummy-rice'),
  ('Demo banana',            89, 1.1, 23, 0.3, 2.6, 12, 118, 'dummy-banana')
) AS v(name, kcal, p, c, f, fi, s, sz, sid)
WHERE NOT EXISTS (SELECT 1 FROM foods x WHERE x.source = 'dummy_seed' AND x.source_id = v.sid);

INSERT INTO dummy_client_templates (template_key, sort_order, display_name, data) VALUES
  ('dummy_1', 1, 'Demo Client Alex', '{
     "gender": "female", "height_cm": 168, "weight": 64, "units_weight": "kg",
     "goals": [{"type": "consistency", "details": {"sessions_per_week": 3, "minutes_per_day": 45}}],
     "workouts": [
       {"days_ago": 6, "type": "strength", "title": "Upper body", "minutes": 50, "rating": 7,
        "exercises": [{"names": ["Bench Press", "Barbell Bench Press - Medium Grip"], "sets": [[8, 40, 7], [8, 40, 8], [6, 42.5, 9]]},
                      {"names": ["Overhead Press", "Standing Military Press"], "sets": [[10, 25, 7], [8, 27.5, 8]]}]},
       {"days_ago": 4, "type": "cardio", "title": "Easy run", "minutes": 30,
        "exercises": [{"names": ["Treadmill"], "segments": [[1800, 3.1, "mi"]]}]},
       {"days_ago": 1, "type": "strength", "title": "Upper body", "minutes": 55, "rating": 8,
        "exercises": [{"names": ["Bench Press", "Barbell Bench Press - Medium Grip"], "sets": [[8, 42.5, 8], [8, 42.5, 8], [7, 42.5, 9]]}]}
     ],
     "meals": [
       {"days_ago": 1, "meal_type": "breakfast", "foods": [["dummy-oats", 60], ["dummy-banana", 118]]},
       {"days_ago": 1, "meal_type": "lunch", "foods": [["dummy-chicken", 150], ["dummy-rice", 200]]},
       {"days_ago": 0, "meal_type": "breakfast", "foods": [["dummy-oats", 50]]}
     ],
     "measurements": [{"days_ago": 7, "weight_kg": 64.4, "body_fat_pct": 24.5, "waist_cm": 72}, {"days_ago": 0, "weight_kg": 64.0, "body_fat_pct": 24.1, "waist_cm": 71.5}]
   }'::jsonb),
  ('dummy_2', 2, 'Demo Client Sam', '{
     "gender": "male", "height_cm": 182, "weight": 190, "units_weight": "lbs",
     "goals": [{"type": "muscle_gain", "details": {"current_weight": 190, "target_weight": 200}}],
     "workouts": [
       {"days_ago": 3, "type": "cardio", "title": "Bike intervals", "minutes": 35,
        "exercises": [{"names": ["Indoor Cycling"], "segments": [[600, 3.5, "mi"], [600, 3.8, "mi"], [600, 3.6, "mi"]]}]},
       {"days_ago": 2, "type": "strength", "title": "Push", "minutes": 60, "rating": 6,
        "exercises": [{"names": ["Bench Press", "Barbell Bench Press - Medium Grip"], "sets": [[5, 205, 8], [5, 205, 9], [4, 205, 10]]}]}
     ],
     "meals": [{"days_ago": 2, "meal_type": "dinner", "foods": [["dummy-chicken", 250], ["dummy-rice", 300]]}],
     "measurements": [{"days_ago": 2, "weight_kg": 86.2}]
   }'::jsonb),
  ('dummy_3', 3, 'Demo Client Jordan', '{"gender": "male", "height_cm": 175, "weight": 72, "units_weight": "kg", "goals": [], "workouts": [], "meals": [], "measurements": []}'::jsonb),
  ('dummy_4', 4, 'Demo Client Riley', '{"gender": "female", "height_cm": 160, "weight": 130, "units_weight": "lbs", "goals": [], "workouts": [], "meals": [], "measurements": []}'::jsonb),
  ('dummy_5', 5, 'Demo Client Casey', '{"gender": null, "height_cm": null, "weight": null, "units_weight": "lbs", "goals": [], "workouts": [], "meals": [], "measurements": []}'::jsonb)
ON CONFLICT (template_key) DO NOTHING;

-- ── 6. Group-ready tables (no endpoints yet) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS groups (
  id             SERIAL PRIMARY KEY,
  owner_user_id  INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  description    TEXT,
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'member',
  joined_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (group_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_programs_demo ON programs (id) WHERE is_demo;
CREATE INDEX IF NOT EXISTS idx_workout_routines_demo ON workout_routines (id) WHERE is_demo;
