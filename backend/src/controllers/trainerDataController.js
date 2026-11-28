// backend/src/controllers/trainerDataController.js
// Phase 1C-1: what a trainer can read of a client, and the two client
// settings a trainer may change. Every handler here runs only behind
// requireTrainerAccess(category) (see trainerRoutes.js), which sets
// req.trainerAccess.clientId; nothing here takes a client id from anywhere else.
//
// The detail reads reuse the client's own read handlers (the same queries the
// client's app uses), run for the client's id, so the trainer sees exactly
// what the client sees in that category, with full history. Read handlers
// only: none of them writes.
const { pool } = require('../config/database');
const V = require('../utils/validate');
const T = require('../utils/trainerAccess');
const { durationSql, AGE_LIMIT_HOURS_OPTIONS, PAUSE_NOTE_MINUTES_OPTIONS } = require('../utils/workoutStatus');
const workoutController = require('./workoutController');
const programController = require('./programController');
const mealDiary = require('./mealDiaryController');
const bodyController = require('./bodyController');
const { displayName } = require('./trainerController');

const { httpError } = T;
function fail(res, err, what) {
  if ([400, 403, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}

/** Runs one of the client's own GET handlers for the client's id; resolves { status, body }. */
function runAs(handler, clientId, { params = {}, query = {} } = {}) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      set() { return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; },
      send(b) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    Promise.resolve(handler({ user: { userId: clientId }, params, query, body: {}, method: 'GET' }, res)).catch(reject);
  });
}
const clientOf = req => req.trainerAccess.clientId;

// GET /trainer/clients/:clientId/workouts?from=&to=&limit=&offset= — every workout (all statuses), newest first
const listWorkouts = async (req, res) => {
  try {
    const from = V.take(V.dateStr(req.query.from, 'from'));
    const to = V.take(V.dateStr(req.query.to, 'to'));
    const limit = V.take(V.intIn(req.query.limit ?? 100, 'limit', 1, 500));
    const offset = V.take(V.intIn(req.query.offset ?? 0, 'offset', 0, 1e9));
    const r = await pool.query(
      `SELECT w.id, to_char(w.workout_date, 'YYYY-MM-DD') AS workout_date, w.workout_type, w.status,
              COALESCE(w.workout_title, wr.name, 'Open Session') AS title, w.routine_id, w.program_id,
              w.start_time, w.end_time, ${durationSql('w')} AS duration_seconds,
              w.session_rating, w.vibes_rating, w.fuel_rating,
              (SELECT COUNT(*) FROM workout_sets s JOIN workout_exercises we ON we.id = s.workout_exercise_id
                WHERE we.workout_id = w.id AND s.deleted_at IS NULL)::int AS set_count,
              (SELECT COUNT(*) FROM workout_exercises we WHERE we.workout_id = w.id)::int AS exercise_count
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       LEFT JOIN workout_routines wr ON wr.id = w.routine_id
       WHERE w.user_id = $1 AND ($2::date IS NULL OR w.workout_date >= $2) AND ($3::date IS NULL OR w.workout_date <= $3)
       ORDER BY w.workout_date DESC, w.start_time DESC NULLS LAST, w.id DESC
       LIMIT $4 OFFSET $5`,
      [clientOf(req), from, to, limit, offset]
    );
    res.json({ client_id: clientOf(req), workouts: r.rows, limit, offset });
  } catch (err) { fail(res, err, 'list client workouts'); }
};

// GET /trainer/clients/:clientId/workouts/:workoutId — the client's own workout detail
const getWorkout = async (req, res) => {
  try {
    const out = await runAs(workoutController.getWorkoutDetail, clientOf(req), { params: { id: req.params.workoutId } });
    if (out.status === 200 && out.body) delete out.body.can_reopen;   // a client action, not data
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, err, 'get client workout'); }
};

// GET /trainer/clients/:clientId/programs
const listPrograms = async (req, res) => {
  try {
    const out = await runAs(programController.getPrograms, clientOf(req));
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, err, 'list client programs'); }
};

// GET /trainer/clients/:clientId/programs/:programId — without the client's program journal (see results, privacy choice)
const getProgram = async (req, res) => {
  try {
    const out = await runAs(programController.getProgramById, clientOf(req), { params: { id: req.params.programId } });
    if (out.status === 200 && out.body) delete out.body.journal;
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, err, 'get client program'); }
};

// GET /trainer/clients/:clientId/nutrition/days/:date — the client's day (meals, unassigned, totals, water)
const getNutritionDay = async (req, res) => {
  try {
    const out = await runAs(mealDiary.getDay, clientOf(req), { params: { date: req.params.date } });
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, err, 'get client day'); }
};

// GET /trainer/clients/:clientId/body/measurements?from=&to=&units=
const listMeasurements = async (req, res) => {
  try {
    const q = {};
    for (const k of ['from', 'to', 'units']) if (req.query[k] !== undefined) q[k] = req.query[k];
    const out = await runAs(bodyController.listMeasurements, clientOf(req), { query: q });
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, err, 'list client measurements'); }
};

// ── Client settings a trainer may change (0A-2) ──────────────────────────────
// Same validation as PUT /users/me/preferences (the same option lists).
const SETTING_RULES = {
  workout_age_limit_hours: v => AGE_LIMIT_HOURS_OPTIONS.includes(v),
  pause_note_minutes: v => PAUSE_NOTE_MINUTES_OPTIONS.includes(v),
};
const SETTING_LABEL = {
  workout_age_limit_hours: 'Workout age limit (auto-cancel and resume window, hours)',
  pause_note_minutes: 'Long-pause note threshold (minutes)',
};

// GET /trainer/clients/:clientId/settings
const getSettings = async (req, res) => {
  try {
    const r = await pool.query(`SELECT workout_age_limit_hours, pause_note_minutes FROM users WHERE id = $1`, [clientOf(req)]);
    res.json({ settings: r.rows[0], options: { workout_age_limit_hours: AGE_LIMIT_HOURS_OPTIONS, pause_note_minutes: PAUSE_NOTE_MINUTES_OPTIONS } });
  } catch (err) { fail(res, err, 'get client settings'); }
};

// PUT /trainer/clients/:clientId/settings  { workout_age_limit_hours?, pause_note_minutes? }
// Each change is logged (trainer_setting_changes) and the client is notified.
const putSettings = async (req, res) => {
  const rel = req.trainerAccess.relationship;
  const client = await pool.connect();
  try {
    const b = req.body || {};
    const unknown = Object.keys(b).filter(k => !(k in SETTING_RULES));
    if (unknown.length) throw V.badRequest(`A trainer can change only: ${Object.keys(SETTING_RULES).join(', ')}`);
    const keys = Object.keys(SETTING_RULES).filter(k => k in b);
    if (!keys.length) throw V.badRequest('No setting supplied');
    for (const k of keys) if (!SETTING_RULES[k](b[k])) throw V.badRequest(`Invalid value for ${k}`);
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT workout_age_limit_hours, pause_note_minutes FROM users WHERE id = $1 FOR UPDATE`, [rel.client_user_id])).rows[0];
    const changed = keys.filter(k => cur[k] !== b[k]);
    for (const k of changed) {
      await client.query(`UPDATE users SET ${k} = $2 WHERE id = $1`, [rel.client_user_id, b[k]]);
      await client.query(
        `INSERT INTO trainer_setting_changes (relationship_id, trainer_user_id, client_user_id, setting, old_value, new_value) VALUES ($1,$2,$3,$4,$5,$6)`,
        [rel.id, rel.trainer_user_id, rel.client_user_id, k, cur[k] === null ? null : String(cur[k]), String(b[k])]
      );
    }
    if (changed.length) {
      const who = await displayName(client, rel.trainer_user_id);
      await T.notify(client, rel.client_user_id, 'trainer_changed_settings', `${who} changed your settings`,
        changed.map(k => `${SETTING_LABEL[k]}: ${cur[k]} → ${b[k]}`).join('; '),
        { relationship_id: rel.id, changes: Object.fromEntries(changed.map(k => [k, { from: cur[k], to: b[k] }])) });
    }
    await client.query('COMMIT');
    const now = (await pool.query(`SELECT workout_age_limit_hours, pause_note_minutes FROM users WHERE id = $1`, [rel.client_user_id])).rows[0];
    res.json({ settings: now, changed });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'change client settings');
  } finally { client.release(); }
};

module.exports = { runAs, listWorkouts, getWorkout, listPrograms, getProgram, getNutritionDay, listMeasurements, getSettings, putSettings, SETTING_RULES };
