// Copies of a client's data for a trainer relationship (Phase 1C-1).
//
// buildClientCopy(db, clientId, categories, { anonymize })
//   anonymize: true  — the trainer's retained copy and every trainer export.
//                      Built from an ALLOW-LIST: only the fields named below
//                      are copied. Kept: gender, height, weight (as stored,
//                      with the user's weight unit), account goals (type plus
//                      number / true-false details only), and the exact data
//                      values. Removed: names, username, email, date of
//                      birth, time zone, every free-text field (notes, titles,
//                      names of programs, routines, custom exercises and
//                      custom foods, segment labels, pause and delete
//                      reasons, journal), note tags, record ids, route and
//                      GPS data, device ids. User-named things become
//                      "Program 1", "Custom food 2" and so on.
//   anonymize: false — the client's own export of their data (it is theirs:
//                      names and notes included).
const { durationSql } = require('./workoutStatus');

const num = v => (v === null || v === undefined ? null : Number(v));
const d10 = v => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
};

/** Numbers and true/false only, recursively (drops strings: they can hold free text). */
function numericOnly(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) { const a = v.map(numericOnly).filter(x => x !== undefined); return a.length ? a : undefined; }
  if (typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) { const y = numericOnly(x); if (y !== undefined) o[k] = y; }
    return Object.keys(o).length ? o : undefined;
  }
  return undefined;
}

function labeller(prefix) {
  const map = new Map();
  return key => {
    if (key === null || key === undefined) return null;
    if (!map.has(key)) map.set(key, `${prefix} ${map.size + 1}`);
    return map.get(key);
  };
}

async function subject(db, clientId, anonymize) {
  const u = (await db.query(
    `SELECT username, display_name, email, gender, height_cm, weight_kg, units_weight, units_distance, goals, date_of_birth FROM users WHERE id = $1`, [clientId]
  )).rows[0];
  const goals = (Array.isArray(u.goals) ? u.goals : []).map(g => ({ type: typeof g?.type === 'string' ? g.type : null, details: numericOnly(g?.details) || {} }));
  const out = {
    gender: u.gender ?? null,
    height_cm: num(u.height_cm),
    weight: num(u.weight_kg),
    weight_unit: u.units_weight,            // users.weight_kg holds the number as entered, in this unit
    goals: anonymize ? goals : u.goals,
  };
  if (!anonymize) Object.assign(out, { username: u.username, display_name: u.display_name, email: u.email, date_of_birth: d10(u.date_of_birth), units_distance: u.units_distance });
  return out;
}

async function workoutPart(db, clientId, anonymize) {
  const programLabel = labeller('Program'), routineLabel = labeller('Routine'), exLabel = labeller('Custom exercise');
  const ws = (await db.query(
    `SELECT w.*, ${durationSql('w')} AS dur, wr.name AS routine_name
     FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w LEFT JOIN workout_routines wr ON wr.id = w.routine_id
     WHERE w.user_id = $1 ORDER BY w.workout_date, w.start_time NULLS LAST, w.id`, [clientId]
  )).rows;
  const ids = ws.map(w => w.id);
  const exs = ids.length ? (await db.query(
    `SELECT we.*, e.name AS ex_name, e.category AS ex_category, e.is_custom AS ex_custom, e.created_by_user_id AS ex_creator
     FROM workout_exercises we JOIN exercises e ON e.id = we.exercise_id WHERE we.workout_id = ANY($1::int[]) ORDER BY we.order_index, we.id`, [ids]
  )).rows : [];
  const weIds = exs.map(x => x.id);
  const sets = weIds.length ? (await db.query(
    `SELECT * FROM workout_sets WHERE deleted_at IS NULL AND workout_exercise_id = ANY($1::int[]) ORDER BY set_number, id`, [weIds]
  )).rows : [];
  const segs = weIds.length ? (await db.query(
    `SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL AND workout_exercise_id = ANY($1::int[]) ORDER BY segment_number, id`, [weIds]
  )).rows : [];
  const exName = x => (anonymize && (x.ex_custom || x.ex_creator) ? exLabel(x.exercise_id) : x.ex_name);
  const workouts = ws.map((w, i) => {
    const o = {
      n: i + 1, date: d10(w.workout_date), workout_type: w.workout_type, status: w.status,
      start_time: w.start_time, end_time: w.end_time, duration_seconds: num(w.dur), total_paused_seconds: num(w.total_paused_seconds),
      session_rating: w.session_rating, vibes_rating: w.vibes_rating, fuel_rating: w.fuel_rating,
      readiness: { sleep: w.readiness_sleep, soreness: w.readiness_soreness, energy: w.readiness_energy },
      program: w.program_id ? (anonymize ? programLabel(w.program_id) : w.program_id) : null,
      routine: w.routine_id ? (anonymize ? routineLabel(w.routine_id) : w.routine_name) : null,
      exercises: exs.filter(x => x.workout_id === w.id).map(x => {
        const e = {
          exercise: exName(x), category: x.ex_category, order_index: x.order_index,
          targets: { sets: x.target_sets, reps_min: x.target_reps_min, reps_max: x.target_reps_max, weight: num(x.target_weight), rpe: x.target_rpe,
            duration_seconds: x.goal_duration_seconds, distance: num(x.goal_distance), distance_unit: x.goal_distance_unit, pace: num(x.goal_pace), pace_unit: x.goal_pace_unit },
          sets: sets.filter(s => s.workout_exercise_id === x.id).map(s => ({
            set_number: s.set_number, reps: s.reps_completed, weight: num(s.weight_used), rpe: s.rpe, rest_seconds: s.rest_seconds, tempo: s.tempo, set_type: s.set_type,
          })),
          segments: segs.filter(s => s.workout_exercise_id === x.id).map(s => {
            const g = {
              segment_number: s.segment_number, duration_seconds: s.duration_seconds, distance: num(s.distance), distance_unit: s.distance_unit,
              pace: num(s.pace), pace_unit: s.pace_unit, reps: s.reps, avg_speed: num(s.avg_speed), max_speed: num(s.max_speed),
              avg_heart_rate: s.avg_heart_rate, max_heart_rate: s.max_heart_rate, min_heart_rate: s.min_heart_rate,
              elevation_gain: num(s.elevation_gain), elevation_loss: num(s.elevation_loss), calories_burned: s.calories_burned,
              avg_cadence: s.avg_cadence, max_cadence: s.max_cadence,
            };
            if (!anonymize) Object.assign(g, { segment_label: s.segment_label, notes: s.notes });
            return g;
          }),
        };
        if (!anonymize) e.notes = x.exercise_notes;
        return e;
      }),
    };
    if (!anonymize) Object.assign(o, { title: w.workout_title, overall_notes: w.overall_notes, session_notes: w.session_notes });
    return o;
  });
  const cs = (await db.query(`SELECT * FROM cardio_sessions WHERE user_id = $1 ORDER BY session_date, id`, [clientId])).rows;
  const cardio_sessions = cs.map((c, i) => {
    const o = {
      n: i + 1, date: d10(c.session_date), cardio_type: c.cardio_type, status: c.status, duration_seconds: c.duration_seconds,
      distance: num(c.distance), distance_unit: c.distance_unit, avg_heart_rate: c.avg_heart_rate, max_heart_rate: c.max_heart_rate,
      calories_burned: c.calories_burned, avg_speed: num(c.avg_speed), max_speed: num(c.max_speed),
      elevation_gain: num(c.elevation_gain), elevation_loss: num(c.elevation_loss), session_rating: c.session_rating,
    };
    if (!anonymize) Object.assign(o, { pre_session_notes: c.pre_session_notes, mid_session_notes: c.mid_session_notes, post_session_notes: c.post_session_notes, session_notes: c.session_notes });
    return o;
  });
  const ps = (await db.query(`SELECT * FROM programs WHERE user_id = $1 ORDER BY id`, [clientId])).rows;
  const days = ps.length ? (await db.query(
    `SELECT pr.*, wr.name AS routine_name FROM program_routines pr LEFT JOIN workout_routines wr ON wr.id = pr.routine_id
     WHERE pr.program_id = ANY($1::int[]) ORDER BY pr.week_number, pr.day_of_week, pr.order_index, pr.id`, [ps.map(p => p.id)]
  )).rows : [];
  const programs = ps.map(p => {
    const o = {
      program: anonymize ? programLabel(p.id) : p.name, status: p.status, start_date: d10(p.start_date), duration_weeks: p.duration_weeks,
      schedule_mode: p.schedule_mode, workouts_per_week: p.workouts_per_week,
      days: days.filter(d => d.program_id === p.id).map(d => {
        const x = {
          week_number: d.week_number, day_of_week: d.day_of_week, order_index: d.order_index, is_rest_day: d.is_rest_day, day_type: d.day_type,
          routine: d.routine_id ? (anonymize ? routineLabel(d.routine_id) : d.routine_name) : null,
          special_tag: d.special_tag, time_of_day: d.time_of_day, planned_time: d.planned_time, scheduled_date: d10(d.scheduled_date),
        };
        if (!anonymize) Object.assign(x, { title: d.title, notes: d.notes, special_note: d.special_note });
        return x;
      }),
    };
    if (!anonymize) Object.assign(o, { description: p.description, synopsis: p.synopsis, overview: p.overview });
    return o;
  });
  return { workouts, cardio_sessions, programs };
}

async function nutritionPart(db, clientId, anonymize) {
  const foodLabel = labeller('Custom food');
  const rows = (await db.query(
    `SELECT m.meal_date, m.meal_type, m.meal_slot, m.unassigned, m.meal_name, mf.serving_size, mf.serving_unit, mf.calories, mf.protein, mf.carbs, mf.fat, mf.fiber, mf.notes,
            f.id AS food_id, f.name AS food_name, f.source AS food_source, f.created_by_user_id AS food_creator
     FROM meals m JOIN meal_foods mf ON mf.meal_id = m.id JOIN foods f ON f.id = mf.food_id
     WHERE m.user_id = $1 ORDER BY m.meal_date, m.id, mf.id`, [clientId]
  )).rows;
  const fname = r => (anonymize && (r.food_source === 'custom' || r.food_creator) ? foodLabel(r.food_id) : r.food_name);
  const byDay = new Map();
  for (const r of rows) {
    const d = d10(r.meal_date);
    if (!byDay.has(d)) byDay.set(d, []);
    const e = {
      meal_type: r.meal_type, meal_slot: r.meal_slot, unassigned: r.unassigned, food: fname(r), serving_size: num(r.serving_size), serving_unit: r.serving_unit,
      calories: num(r.calories), protein: num(r.protein), carbs: num(r.carbs), fat: num(r.fat), fiber: num(r.fiber),
    };
    if (!anonymize) Object.assign(e, { meal_name: r.meal_name, notes: r.notes });
    byDay.get(d).push(e);
  }
  const water = (await db.query(`SELECT log_date, amount_oz FROM water_logs WHERE user_id = $1 ORDER BY log_date`, [clientId])).rows;
  for (const w of water) if (!byDay.has(d10(w.log_date))) byDay.set(d10(w.log_date), []);
  const days = [...byDay.keys()].sort().map(d => ({ date: d, entries: byDay.get(d), water_oz: num(water.find(w => d10(w.log_date) === d)?.amount_oz) }));
  const goals = (await db.query(
    `SELECT nutrient_key, period, direction, mode, target, min_value, max_value, soft_limit, hard_limit, is_active FROM nutrient_goals WHERE user_id = $1 ORDER BY nutrient_key, period`, [clientId]
  )).rows.map(g => ({ ...g, target: num(g.target), min_value: num(g.min_value), max_value: num(g.max_value), soft_limit: num(g.soft_limit), hard_limit: num(g.hard_limit) }));
  const u = (await db.query(`SELECT diet_type, diet_custom, bmr_formula, overconsumption_threshold_pct, water_goal_oz FROM users WHERE id = $1`, [clientId])).rows[0];
  const settings = { diet_type: u.diet_type, bmr_formula: u.bmr_formula, overconsumption_threshold_pct: num(u.overconsumption_threshold_pct), water_goal_oz: num(u.water_goal_oz) };
  if (anonymize) settings.diet_custom_macro_percent = numericOnly(u.diet_custom?.macro_percent) || null;
  else settings.diet_custom = u.diet_custom;
  const cr = (await db.query(`SELECT c.*, f.source AS food_source, f.created_by_user_id AS food_creator FROM craving_logs c LEFT JOIN foods f ON f.id = c.food_id WHERE c.user_id = $1 ORDER BY c.logged_at, c.id`, [clientId])).rows;
  const cravings = cr.map(c => {
    const o = {
      date: d10(c.log_date), logged_at: c.logged_at,
      food: anonymize && (c.food_source === 'custom' || c.food_creator || !c.food_id) ? foodLabel(c.food_id ?? `gone-${c.id}`) : c.food_name,
      amount: num(c.amount), unit: c.unit, grams: num(c.grams), calories: num(c.calories), fat_g: num(c.fat_g), sugar_g: num(c.sugar_g), avoided: c.avoided,
    };
    if (!anonymize) o.note = c.note;
    return o;
  });
  return { days, goals, settings, cravings };
}

const PARTS = ['weight_kg', 'body_fat_pct', 'neck_cm', 'shoulders_cm', 'chest_cm', 'waist_cm', 'hips_cm', 'arm_left_cm', 'arm_right_cm', 'thigh_left_cm', 'thigh_right_cm', 'calf_left_cm', 'calf_right_cm'];
async function bodyPart(db, clientId, anonymize) {
  const ms = (await db.query(`SELECT * FROM user_metrics WHERE user_id = $1 ORDER BY metric_date, id`, [clientId])).rows;
  return {
    measurements: ms.map(m => {
      const o = { date: d10(m.metric_date), measured_at: m.measured_at };
      for (const p of PARTS) o[p] = num(m[p]);
      o.body_composition = anonymize ? (numericOnly(m.body_composition) || null) : m.body_composition;
      if (!anonymize) Object.assign(o, { notes: m.notes, scan_method: m.scan_method });
      return o;
    }),
  };
}

async function buildClientCopy(db, clientId, categories, { anonymize }) {
  const out = { anonymized: anonymize, categories, generated_at: new Date().toISOString(), subject: await subject(db, clientId, anonymize) };
  if (categories.includes('workout')) out.workout = await workoutPart(db, clientId, anonymize);
  if (categories.includes('nutrition')) out.nutrition = await nutritionPart(db, clientId, anonymize);
  if (categories.includes('body_composition')) out.body_composition = await bodyPart(db, clientId, anonymize);
  return out;
}

module.exports = { buildClientCopy, numericOnly };
