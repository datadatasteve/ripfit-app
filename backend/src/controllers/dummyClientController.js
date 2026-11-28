// backend/src/controllers/dummyClientController.js
// Phase 1C-2: the dummy-client mechanism.
//
// dummy_client_templates (migration 040) is the system-owned set: five
// practice clients with the same profile and history for everyone (dates are
// relative to the day of the copy). Copying makes the caller's own five
// dummy clients: users rows with is_dummy = TRUE and dummy_owner_user_id =
// the caller, which can never log in, each with an active relationship to the
// caller sharing every category, so the trainer screens work on them. Reset
// deletes only the caller's dummy clients (and everything of theirs) and
// copies the set again. The eight weeks of varied history are Phase 6-3.
const { pool } = require('../config/database');
const T = require('../utils/trainerAccess');
const { todayIn, addDays } = require('../utils/programSchedule');
const { gramsOf } = require('../utils/nutritionCore');

const { httpError } = T;
const DUMMY_COUNT = 5;
function fail(res, err, what) {
  if ([400, 403, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}
async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

async function exerciseFor(db, names) {
  for (const n of names || []) {
    const r = await db.query(`SELECT id FROM exercises WHERE lower(name) = lower($1) AND NOT COALESCE(is_custom, FALSE) ORDER BY id LIMIT 1`, [n]);
    if (r.rows[0]) return r.rows[0].id;
  }
  return null;
}

/** Builds one dummy client from a template for owner; returns { user_id, skipped }. */
async function buildDummy(db, ownerId, tpl, today) {
  const d = tpl.data;
  const u = (await db.query(
    `INSERT INTO users (username, email, password_hash, email_verified, display_name, gender, height_cm, weight_kg, units_weight, goals,
                        is_dummy, dummy_owner_user_id, dummy_template_key)
     VALUES ($1,$2,'!',FALSE,$3,$4,$5,$6,$7,$8,TRUE,$9,$10) RETURNING id`,
    [`dummy_${ownerId}_${tpl.sort_order}`, `dummy-${ownerId}-${tpl.sort_order}@dummy.ripfit.invalid`, tpl.display_name,
     d.gender, d.height_cm, d.weight, d.units_weight || 'lbs', JSON.stringify(d.goals || []), ownerId, tpl.template_key]
  )).rows[0];
  const uid = u.id;
  const skipped = [];
  await db.query(
    `INSERT INTO trainer_client_relationships (trainer_user_id, client_user_id, status, initiated_by, categories_requested, categories_enabled, accepted_at)
     VALUES ($1,$2,'active','trainer',ARRAY['workout','nutrition','body_composition'],ARRAY['workout','nutrition','body_composition'],NOW())`,
    [ownerId, uid]
  );
  for (const w of d.workouts || []) {
    const date = addDays(today, -w.days_ago);
    const start = `${date}T17:00:00Z`;
    const end = new Date(Date.parse(start) + (w.minutes || 45) * 60000).toISOString();
    const wk = (await db.query(
      `INSERT INTO workouts (user_id, workout_date, start_time, end_time, status, workout_title, workout_type, session_rating, duration_seconds)
       VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'UTC'),($4::timestamptz AT TIME ZONE 'UTC'),'completed',$5,$6,$7,$8) RETURNING id`,
      [uid, date, start, end, w.title || null, w.type || 'strength', w.rating || null, (w.minutes || 45) * 60]
    )).rows[0];
    let order = 0;
    for (const ex of w.exercises || []) {
      const exId = await exerciseFor(db, ex.names);
      if (!exId) { skipped.push(`${tpl.template_key}: ${ex.names[0]}`); continue; }
      const we = (await db.query(`INSERT INTO workout_exercises (workout_id, exercise_id, order_index) VALUES ($1,$2,$3) RETURNING id`, [wk.id, exId, ++order])).rows[0];
      let n = 0;
      for (const [reps, weight, rpe] of ex.sets || []) {
        await db.query(`INSERT INTO workout_sets (workout_exercise_id, set_number, reps_completed, weight_used, rpe) VALUES ($1,$2,$3,$4,$5)`, [we.id, ++n, reps, weight, rpe]);
      }
      let s = 0;
      for (const [secs, dist, unit] of ex.segments || []) {
        await db.query(`INSERT INTO workout_cardio_segments (workout_exercise_id, workout_id, segment_number, duration_seconds, distance, distance_unit) VALUES ($1,$2,$3,$4,$5,$6)`,
          [we.id, wk.id, ++s, secs, dist, unit]);
      }
    }
  }
  for (const m of d.meals || []) {
    const date = addDays(today, -m.days_ago);
    const meal = (await db.query(`INSERT INTO meals (user_id, meal_date, meal_type) VALUES ($1,$2,$3) RETURNING id`, [uid, date, m.meal_type])).rows[0];
    for (const [sid, grams] of m.foods || []) {
      const f = (await db.query(`SELECT * FROM foods WHERE source = 'dummy_seed' AND source_id = $1`, [sid])).rows[0];
      if (!f) { skipped.push(`${tpl.template_key}: food ${sid}`); continue; }
      const k = gramsOf(grams, 'g') / 100;
      await db.query(
        `INSERT INTO meal_foods (meal_id, food_id, serving_size, serving_unit, calories, protein, carbs, fat, fiber) VALUES ($1,$2,$3,'g',$4,$5,$6,$7,$8)`,
        [meal.id, f.id, grams, f.calories_per_100g * k, f.protein_per_100g * k, f.carbs_per_100g * k, f.fat_per_100g * k, (f.fiber_per_100g || 0) * k]
      );
    }
  }
  for (const m of d.measurements || []) {
    await db.query(`INSERT INTO user_metrics (user_id, metric_date, weight_kg, body_fat_pct, waist_cm, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())`,
      [uid, addDays(today, -m.days_ago), m.weight_kg ?? null, m.body_fat_pct ?? null, m.waist_cm ?? null]);
  }
  return { user_id: uid, skipped };
}

async function copySet(db, ownerId) {
  const tz = (await db.query('SELECT timezone FROM users WHERE id = $1', [ownerId])).rows[0]?.timezone;
  const today = todayIn(tz);
  const tpls = (await db.query(`SELECT * FROM dummy_client_templates ORDER BY sort_order LIMIT $1`, [DUMMY_COUNT])).rows;
  const out = [];
  for (const t of tpls) out.push(await buildDummy(db, ownerId, t, today));
  return { created: out.length, skipped: out.flatMap(x => x.skipped), seed_date: today };
}

async function listFor(db, ownerId) {
  const r = await db.query(
    `SELECT u.id, u.display_name, u.dummy_template_key, r.id AS relationship_id, r.categories_enabled,
            (SELECT COUNT(*) FROM workouts w WHERE w.user_id = u.id AND w.deleted_at IS NULL)::int AS workouts,
            (SELECT COUNT(*) FROM meals m WHERE m.user_id = u.id)::int AS meals,
            (SELECT COUNT(*) FROM user_metrics x WHERE x.user_id = u.id)::int AS measurements
     FROM users u LEFT JOIN trainer_client_relationships r ON r.client_user_id = u.id AND r.trainer_user_id = $1 AND r.status = 'active'
     WHERE u.is_dummy AND u.dummy_owner_user_id = $1 ORDER BY u.dummy_template_key`, [ownerId]
  );
  return r.rows;
}

// GET /trainer/dummy-clients
const listDummies = async (req, res) => {
  try { res.json({ dummy_clients: await listFor(pool, req.user.userId) }); }
  catch (err) { fail(res, err, 'list dummy clients'); }
};

// POST /trainer/dummy-clients — copy the set into my account (once; use reset afterwards)
const createDummies = async (req, res) => {
  const uid = req.user.userId;
  try {
    const out = await tx(async db => {
      await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [uid]);
      const have = Number((await db.query(`SELECT COUNT(*) FROM users WHERE is_dummy AND dummy_owner_user_id = $1`, [uid])).rows[0].count);
      if (have) throw httpError(409, 'You already have your dummy clients; reset them to restore the seed');
      const r = await copySet(db, uid);
      return { ...r, dummy_clients: await listFor(db, uid) };
    });
    res.status(201).json(out);
  } catch (err) { fail(res, err, 'create dummy clients'); }
};

// POST /trainer/dummy-clients/reset — only the caller's own copy
const resetDummies = async (req, res) => {
  const uid = req.user.userId;
  try {
    const out = await tx(async db => {
      await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [uid]);
      // Meal foods, then meals, first: the daily-summary trigger (migration 002)
      // reads the meal row on each meal_foods delete, so a cascade from users
      // (or meals) would fail.
      const ids = (await db.query(`SELECT id FROM users WHERE is_dummy AND dummy_owner_user_id = $1`, [uid])).rows.map(r => r.id);
      await db.query(`DELETE FROM meal_foods WHERE meal_id IN (SELECT id FROM meals WHERE user_id = ANY($1::int[]))`, [ids]);
      await db.query(`DELETE FROM meals WHERE user_id = ANY($1::int[])`, [ids]);
      await db.query(`DELETE FROM daily_nutrition_summary WHERE user_id = ANY($1::int[])`, [ids]);
      const del = await db.query(`DELETE FROM users WHERE is_dummy AND dummy_owner_user_id = $1 AND id = ANY($2::int[]) RETURNING id`, [uid, ids]);
      const r = await copySet(db, uid);
      return { removed: del.rows.length, ...r, dummy_clients: await listFor(db, uid) };
    });
    res.json(out);
  } catch (err) { fail(res, err, 'reset dummy clients'); }
};

module.exports = { listDummies, createDummies, resetDummies, DUMMY_COUNT };
