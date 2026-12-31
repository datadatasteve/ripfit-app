// backend/src/controllers/statsController.js
// All stats/analytics endpoints. Accepts optional ?targetUserId= for trainer access
// (authorization enforcement to be added when trainer portal is built).

const { pool } = require('../config/database');
const { durationSql, userTimezoneSql, localTimeSql, sweepStaleWorkouts, activitySql } = require('../utils/workoutStatus');
const { retagSafely } = require('../utils/noteTags');

// Only completed workouts count toward any stat (Phase 0A-1).
const DONE = "status = 'completed'";

// Helper: resolve which user's data to query.
// For now, trainers aren't enforced — just use the requesting user.
// When trainer portal is built, add role check here.
function resolveUserId(req) {
  return req.query.targetUserId
    ? parseInt(req.query.targetUserId)
    : req.user.userId;
}

// ── GET /api/v1/stats/overview ─────────────────────────────────────────────
// Returns:
//   - workouts per week (last 12 weeks)
//   - time-of-day distribution (hour buckets)
//   - day-of-week distribution
//   - duration distribution (for box-and-whisker)
//   - avg session rating over time
//   - total workout count, total time
async function getOverview(req, res) {
  const userId = resolveUserId(req);
  const { weeks = 12, programId } = req.query;
  const isAllPrograms = programId === 'all';
  const pid = (!isAllPrograms && programId) ? parseInt(programId) : null;
  const params = pid ? [userId, pid] : [userId];
  const programCond = pid ? 'AND program_id = $2' : (isAllPrograms ? 'AND program_id IS NOT NULL' : '');
  // cardio_sessions has no program_id column — any program-scoped view (single or 'all') excludes it
  const includeCardio = !pid && !isAllPrograms;
  // Hour-of-day / day-of-week buckets use the user's own time zone (UTC if unset).
  const TZ = userTimezoneSql('$1');

  try {
    // Weekly frequency (strength + cardio combined)
    // Use workout_date/session_date as fallback if start_time is null
    const weeksCond = weeks < 500
      ? `AND workout_date >= CURRENT_DATE - ('${parseInt(weeks)} weeks')::INTERVAL`
      : '';
    const weeksCond2 = weeks < 500
      ? `AND session_date >= CURRENT_DATE - ('${parseInt(weeks)} weeks')::INTERVAL`
      : '';

    const weeklyFreq = await pool.query(`
      SELECT
        to_char(DATE_TRUNC('week', d), 'YYYY-MM-DD') AS week_start,
        COUNT(*) AS count
      FROM (
        -- workout_date / session_date are the user's local calendar day
        SELECT workout_date::timestamp AS d FROM workouts
        WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND ${DONE} ${weeksCond} ${programCond}
        ${includeCardio ? `UNION ALL
        SELECT session_date::timestamp AS d FROM cardio_sessions
        WHERE user_id = $1 AND ${DONE} ${weeksCond2}` : ''}
      ) combined
      WHERE d IS NOT NULL
      GROUP BY DATE_TRUNC('week', d)
      ORDER BY DATE_TRUNC('week', d)
    `, params);

    // Time-of-day distribution (0-23 hour buckets)
    const timeOfDay = await pool.query(`
      SELECT
        EXTRACT(HOUR FROM d)::INTEGER AS hour,
        COUNT(*) AS count
      FROM (
        -- start_time is naive UTC on workouts and timestamptz on cardio_sessions;
        -- both are converted to the user's own zone before bucketing.
        SELECT ${localTimeSql('start_time', TZ)} AS d FROM workouts
        WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND ${DONE} AND start_time IS NOT NULL ${programCond}
        ${includeCardio ? `UNION ALL
        SELECT start_time AT TIME ZONE ${TZ} AS d FROM cardio_sessions
        WHERE user_id = $1 AND ${DONE} AND start_time IS NOT NULL` : ''}
      ) combined
      GROUP BY hour
      ORDER BY hour
    `, params);

    // Day-of-week — fall back to workout_date when start_time is missing
    const dayOfWeek = await pool.query(`
      SELECT
        EXTRACT(DOW FROM d)::INTEGER AS dow,
        COUNT(*) AS count
      FROM (
        SELECT COALESCE(${localTimeSql('start_time', TZ)}, workout_date::timestamp) AS d FROM workouts
        WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND ${DONE} ${programCond}
        ${includeCardio ? `UNION ALL
        SELECT COALESCE(start_time AT TIME ZONE ${TZ}, session_date::timestamp) AS d FROM cardio_sessions
        WHERE user_id = $1 AND ${DONE}` : ''}
      ) combined
      WHERE d IS NOT NULL
      GROUP BY dow
      ORDER BY dow
    `, params);

    // Duration distribution — strength uses end_time-start_time, cardio has its own column
    const durations = await pool.query(`
      SELECT * FROM (
        SELECT
          ${durationSql('workouts')} AS duration_seconds,
          'strength' AS type,
          start_time AT TIME ZONE 'UTC' AS start_time
        FROM workouts
        WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND ${DONE} ${programCond}
      ) w_dur WHERE duration_seconds > 0
      ${includeCardio ? `UNION ALL
      SELECT duration_seconds, 'cardio' AS type, start_time
      FROM cardio_sessions
      WHERE user_id = $1 AND ${DONE}
        AND duration_seconds IS NOT NULL AND duration_seconds > 0` : ''}
      ORDER BY start_time
    `, params);

    // Session rating over time
    const ratings = await pool.query(`
      SELECT
        to_char(workout_date, 'YYYY-MM-DD') AS date,
        session_rating AS rating,
        'strength' AS type,
        start_time AT TIME ZONE 'UTC' AS start_time
      FROM workouts
      WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND session_rating IS NOT NULL AND ${DONE} ${programCond}
      ${includeCardio ? `UNION ALL
      SELECT
        to_char(session_date, 'YYYY-MM-DD') AS date,
        session_rating AS rating,
        'cardio' AS type,
        start_time
      FROM cardio_sessions
      WHERE user_id = $1 AND session_rating IS NOT NULL AND status = 'completed'` : ''}
      ORDER BY start_time
    `, params);

    // Totals
    const totals = await pool.query(`
      SELECT
        COUNT(*)::INTEGER AS total_workouts,
        COALESCE(SUM(dur), 0)::INTEGER AS total_seconds,
        ROUND(AVG(session_rating)::NUMERIC, 2) AS avg_rating
      FROM (
        SELECT
          ${durationSql('workouts')} AS dur,
          session_rating
        FROM workouts
        WHERE deleted_at IS NULL AND user_id = $1 AND COALESCE(workout_type, '') <> 'meditation' AND ${DONE} ${programCond}
        ${includeCardio ? `UNION ALL
        SELECT duration_seconds AS dur, session_rating FROM cardio_sessions
        WHERE user_id = $1 AND ${DONE}` : ''}
      ) all_sessions
    `, params);

    res.json({
      weekly_frequency: weeklyFreq.rows,
      time_of_day: timeOfDay.rows,
      day_of_week: dayOfWeek.rows,
      durations: durations.rows,
      ratings: ratings.rows,
      totals: totals.rows[0],
    });
  } catch (err) {
    console.error('getOverview error:', err);
    res.status(500).json({ error: 'Failed to fetch overview stats' });
  }
}

// ── GET /api/v1/stats/strength ─────────────────────────────────────────────
// Query params:
//   exerciseId  — filter to one exercise
//   muscleGroup — filter by muscles_primary category
//   weeks       — lookback window (default all time)
// Returns per-exercise aggregates + per-session volume/weight series
async function getStrengthStats(req, res) {
  const userId = resolveUserId(req);
  const { exerciseId, muscleGroup, weeks, programId } = req.query;

  try {
    let whereClause = 'w.user_id = $1 AND w.status = \'completed\'';
    const params = [userId];
    let paramIdx = 2;

    if (weeks) {
      whereClause += ` AND w.start_time >= NOW() - ($${paramIdx} || ' weeks')::INTERVAL`;
      params.push(weeks);
      paramIdx++;
    }
    if (exerciseId) {
      whereClause += ` AND we.exercise_id = $${paramIdx}`;
      params.push(parseInt(exerciseId));
      paramIdx++;
    }
    if (muscleGroup) {
      whereClause += ` AND e.muscles_primary ILIKE $${paramIdx}`;
      params.push(`%${muscleGroup}%`);
      paramIdx++;
    }
    if (programId === 'all') {
      whereClause += ' AND w.program_id IS NOT NULL';
    } else if (programId) {
      whereClause += ` AND w.program_id = $${paramIdx}`;
      params.push(parseInt(programId));
      paramIdx++;
    }

    // Per-exercise summary across all matching workouts
    const exerciseSummary = await pool.query(`
      SELECT
        e.id AS exercise_id,
        e.name AS exercise_name,
        e.category,
        e.muscles_primary,
        e.muscles_secondary,
        COUNT(DISTINCT w.id) AS sessions_logged,
        COUNT(ws.id) AS total_sets,
        ROUND(AVG(ws.reps_completed)::NUMERIC, 1) AS avg_reps,
        MAX(ws.reps_completed) AS max_reps,
        MIN(ws.reps_completed) AS min_reps,
        ROUND(AVG(ws.weight_used)::NUMERIC, 1) AS avg_weight,
        MAX(ws.weight_used) AS max_weight,
        MIN(ws.weight_used) AS min_weight,
        ROUND(AVG(ws.rpe)::NUMERIC, 1) AS avg_rpe,
        -- Estimated 1RM using Epley formula: weight * (1 + reps/30)
        ROUND(MAX(ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS estimated_1rm
      FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN exercises e ON we.exercise_id = e.id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      WHERE ${whereClause}
      GROUP BY e.id, e.name, e.category, e.muscles_primary, e.muscles_secondary
      ORDER BY sessions_logged DESC, e.name
    `, params);

    // Per-session time series for charting (weight/volume over time per exercise)
    const timeSeries = await pool.query(`
      SELECT
        e.id AS exercise_id,
        e.name AS exercise_name,
        w.workout_date,
        w.start_time,
        w.id AS workout_id,
        COUNT(ws.id)::INTEGER AS sets,
        ROUND(AVG(ws.reps_completed)::NUMERIC, 1) AS avg_reps,
        MAX(ws.weight_used) AS max_weight,
        ROUND(AVG(ws.weight_used)::NUMERIC, 1) AS avg_weight,
        -- Total volume = sum(reps * weight) across all sets
        SUM(ws.reps_completed * ws.weight_used)::INTEGER AS volume,
        ROUND(AVG(ws.rpe)::NUMERIC, 1) AS avg_rpe,
        -- Estimated 1RM for this session
        ROUND(MAX(ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS est_1rm,
        -- Rep range targets vs straight-set reps (timer sets log intervals, not reps)
        MAX(we.target_reps_min) AS target_reps_min,
        MAX(we.target_reps_max) AS target_reps_max,
        MIN(ws.reps_completed) FILTER (WHERE ws.set_type IS NULL OR ws.set_type = 'normal') AS min_reps,
        MAX(ws.reps_completed) FILTER (WHERE ws.set_type IS NULL OR ws.set_type = 'normal') AS max_reps
      FROM workouts w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN exercises e ON we.exercise_id = e.id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      WHERE w.deleted_at IS NULL AND ${whereClause}
      GROUP BY e.id, e.name, w.id, w.workout_date, w.start_time
      ORDER BY e.name, w.start_time
    `, params);

    // Problem workout detection
    // Flag workouts where ≥ threshold% of sets were below target
    // and positive flag where ≥ threshold% were above target
    // Threshold from user prefs (default 25%). For now hard-coded, will move to prefs.
    const FLAGS_THRESHOLD = 0.25;

    const problemWorkouts = await pool.query(`
      SELECT
        w.id AS workout_id,
        w.workout_date,
        COALESCE(wr.name, 'Free Lift') AS routine_name,
        COUNT(ws.id)::INTEGER AS total_sets,
        COUNT(CASE WHEN we.target_weight IS NOT NULL AND ws.weight_used < we.target_weight THEN 1 END)::INTEGER AS sets_below_weight,
        COUNT(CASE WHEN we.target_reps_min IS NOT NULL AND ws.reps_completed < we.target_reps_min THEN 1 END)::INTEGER AS sets_below_reps,
        COUNT(CASE WHEN we.target_weight IS NOT NULL AND ws.weight_used > we.target_weight THEN 1 END)::INTEGER AS sets_above_weight,
        COUNT(CASE WHEN we.target_reps_max IS NOT NULL AND ws.reps_completed > we.target_reps_max THEN 1 END)::INTEGER AS sets_above_reps,
        COUNT(CASE WHEN we.target_sets IS NOT NULL THEN 1 END)::INTEGER AS sets_with_targets
      FROM workouts w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      LEFT JOIN workout_routines wr ON w.routine_id = wr.id
      WHERE w.deleted_at IS NULL AND w.user_id = $1 AND w.status = 'completed'
        AND (we.target_weight IS NOT NULL OR we.target_reps_min IS NOT NULL OR we.target_sets IS NOT NULL)
        ${programId === 'all' ? 'AND w.program_id IS NOT NULL' : programId ? 'AND w.program_id = $2' : ''}
      GROUP BY w.id, w.workout_date, wr.name
      HAVING COUNT(ws.id) > 0
      ORDER BY w.workout_date DESC
    `, (programId && programId !== 'all') ? [userId, parseInt(programId)] : [userId]);

    // Flag each workout
    const flagged = problemWorkouts.rows.map(row => {
      const targetsExist = row.sets_with_targets > 0;
      const shortfall = (row.sets_below_weight + row.sets_below_reps);
      const surplus = (row.sets_above_weight + row.sets_above_reps);
      const denominator = row.total_sets * 2; // weight + reps checks
      const shortRatio = denominator > 0 ? shortfall / denominator : 0;
      const surplusRatio = denominator > 0 ? surplus / denominator : 0;
      return {
        ...row,
        flag: !targetsExist ? null
          : shortRatio >= FLAGS_THRESHOLD ? 'underperformed'
          : surplusRatio >= FLAGS_THRESHOLD ? 'overperformed'
          : null,
        shortfall_ratio: Math.round(shortRatio * 100),
        surplus_ratio: Math.round(surplusRatio * 100),
      };
    }).filter(r => r.flag !== null);

    // Rep range per exercise: the latest session's target, plus a stagnation
    // flag when the last 3 sessions with a target never got past the bottom of
    // the range (see repStagnation).
    const sessionsByExercise = new Map();
    for (const row of timeSeries.rows) {
      const list = sessionsByExercise.get(row.exercise_id) || [];
      list.push(row);
      sessionsByExercise.set(row.exercise_id, list);
    }
    const exercises = exerciseSummary.rows.map(ex => {
      const sessions = sessionsByExercise.get(ex.exercise_id) || [];
      const latestTarget = [...sessions].reverse().find(r => r.target_reps_min != null);
      return {
        ...ex,
        target_reps_min: latestTarget?.target_reps_min ?? null,
        target_reps_max: latestTarget?.target_reps_max ?? null,
        stagnant: repStagnation(sessions),
      };
    });

    res.json({
      exercises,
      time_series: timeSeries.rows,
      flagged_workouts: flagged,
    });
  } catch (err) {
    console.error('getStrengthStats error:', err);
    res.status(500).json({ error: 'Failed to fetch strength stats' });
  }
}

/**
 * True when the most recent STAGNATION_SESSIONS sessions (oldest → newest
 * input) that carry a rep target each topped out at or below target_reps_min.
 * A session that reached target_reps_max doesn't count, so a single target
 * (min = max) that is hit exactly is progress, not stagnation.
 */
const STAGNATION_SESSIONS = 3;
function repStagnation(sessions) {
  const targeted = sessions.filter(r => r.target_reps_min != null && r.max_reps != null);
  if (targeted.length < STAGNATION_SESSIONS) return false;
  return targeted.slice(-STAGNATION_SESSIONS).every(r => {
    const best = Number(r.max_reps);
    return best <= Number(r.target_reps_min) && best < Number(r.target_reps_max ?? r.target_reps_min);
  });
}

// ── GET /api/v1/stats/cardio ───────────────────────────────────────────────
// Pulls from both cardio_sessions (Quick Cardio dedicated flow) and
// workouts (Open/Mixed sessions with cardio exercises logged via segments)
async function getCardioStats(req, res) {
  const userId = resolveUserId(req);
  const { cardioType, weeks, programId } = req.query;
  const isAllPrograms = programId === 'all';
  const pid = (!isAllPrograms && programId) ? parseInt(programId) : null;

  try {
    // Simpler approach — run two separate queries and merge in JS
    const csParams = [userId];
    let csWhere = "user_id = $1 AND status = 'completed'";
    let csIdx = 2;
    if (weeks) { csWhere += ` AND COALESCE(start_time, session_date::timestamptz) >= NOW() - ($${csIdx} || ' weeks')::INTERVAL`; csParams.push(weeks); csIdx++; }
    if (cardioType) { csWhere += ` AND cardio_type = $${csIdx}`; csParams.push(cardioType); csIdx++; }

    const wParams = [userId];
    let wWhere = "w.user_id = $1 AND w.status = 'completed'";
    let wIdx = 2;
    if (weeks) { wWhere += ` AND COALESCE(w.start_time, w.workout_date::timestamptz) >= NOW() - ($${wIdx} || ' weeks')::INTERVAL`; wParams.push(weeks); wIdx++; }
    if (cardioType) { wWhere += ` AND e.name = $${wIdx}`; wParams.push(cardioType); wIdx++; }
    if (isAllPrograms) { wWhere += ' AND w.program_id IS NOT NULL'; }
    else if (pid) { wWhere += ` AND w.program_id = $${wIdx}`; wParams.push(pid); wIdx++; }

    // cardio_sessions rows — has no program_id, so a program-scoped view (single or 'all') excludes this source entirely
    const csRows = (pid || isAllPrograms)
      ? { rows: [] }
      : await pool.query(`
      SELECT
        id AS session_id, 'cardio_session' AS source, session_date, start_time, cardio_type,
        duration_seconds, distance, distance_unit,
        avg_speed, max_speed, avg_heart_rate, max_heart_rate,
        calories_burned, elevation_gain, session_rating
      FROM cardio_sessions
      WHERE ${csWhere}
      ORDER BY COALESCE(start_time, session_date::timestamptz) ASC
    `, csParams);

    // workout-based cardio rows (one row per cardio exercise per workout).
    // Only the cardio portion (Phase 0B-1b): an exercise counts once it has a
    // logged segment, and its time is the sum of its segments' times. A Quick
    // Cardio (workout_type 'cardio') whose segments carry no time falls back
    // to the workout's own duration, which is all cardio. Cardio done inside a
    // strength / open / mixed workout is included; the row opens that whole
    // workout (source 'workout', session_id = workout id).
    const wRows = await pool.query(`
      SELECT
        w.id AS session_id,
        'workout' AS source,
        w.workout_date AS session_date,
        w.start_time,
        e.name AS cardio_type,
        w.workout_type,
        COALESCE(
          SUM(wcs.duration_seconds)::INTEGER,
          CASE WHEN w.workout_type = 'cardio' THEN ${durationSql('w')} END
        ) AS duration_seconds,
        ROUND(SUM(wcs.distance)::NUMERIC, 2) AS distance,
        MAX(wcs.distance_unit) AS distance_unit,
        ROUND(AVG(wcs.avg_speed)::NUMERIC, 2) AS avg_speed,
        ROUND(MAX(wcs.max_speed)::NUMERIC, 2) AS max_speed,
        NULL::INTEGER AS avg_heart_rate,
        NULL::INTEGER AS max_heart_rate,
        NULL::INTEGER AS calories_burned,
        NULL::NUMERIC AS elevation_gain,
        w.session_rating
      FROM workouts w
      JOIN workout_exercises we ON we.workout_id = w.id
      JOIN exercises e ON e.id = we.exercise_id AND e.category = 'Cardio'
      LEFT JOIN (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) wcs ON wcs.workout_exercise_id = we.id
      WHERE w.deleted_at IS NULL AND ${wWhere}
      GROUP BY w.id, w.workout_date, w.start_time, w.end_time, w.session_rating, e.name
      -- A Quick Cardio counts even without segments (older rows); cardio in
      -- any other workout counts once a segment is logged.
      HAVING COUNT(wcs.id) > 0 OR w.workout_type = 'cardio'
      ORDER BY COALESCE(w.start_time, w.workout_date::timestamptz) ASC
    `, wParams);

    // Merge and sort chronologically
    const allRows = [...csRows.rows, ...wRows.rows].sort((a, b) => {
      const ta = a.start_time ? new Date(a.start_time) : new Date(a.session_date);
      const tb = b.start_time ? new Date(b.start_time) : new Date(b.session_date);
      return ta - tb;
    });

    // Build per-type summary from merged rows
    const summaryMap = {};
    allRows.forEach(r => {
      const t = r.cardio_type;
      if (!summaryMap[t]) {
        summaryMap[t] = { cardio_type: t, sessions: 0, total_duration: 0, total_distance: 0, distance_sessions: 0, total_calories: 0, ratings: [], speeds: [] };
      }
      const s = summaryMap[t];
      s.sessions++;
      s.total_duration += r.duration_seconds || 0;
      const dist = parseFloat(r.distance || 0);
      s.total_distance += dist;
      if (dist > 0) s.distance_sessions++;
      s.total_calories += r.calories_burned || 0;
      if (r.session_rating) s.ratings.push(parseFloat(r.session_rating));
      if (r.avg_speed) s.speeds.push(parseFloat(r.avg_speed));
    });

    const summary = Object.values(summaryMap).map(s => ({
      cardio_type: s.cardio_type,
      sessions: s.sessions,
      avg_duration_seconds: Math.round(s.total_duration / s.sessions),
      total_distance: Math.round(s.total_distance * 100) / 100,
      // Phase 0B-2: the average distance per session, over the sessions in
      // the selection that have a distance recorded (sessions with no
      // distance don't pull it down). null when none has a distance.
      avg_distance: s.distance_sessions ? Math.round((s.total_distance / s.distance_sessions) * 100) / 100 : null,
      distance_sessions: s.distance_sessions,
      avg_speed: s.speeds.length ? Math.round((s.speeds.reduce((a,b)=>a+b,0)/s.speeds.length)*100)/100 : null,
      total_calories: s.total_calories || null,
      avg_rating: s.ratings.length ? Math.round((s.ratings.reduce((a,b)=>a+b,0)/s.ratings.length)*10)/10 : null,
    })).sort((a, b) => b.sessions - a.sessions);

    res.json({
      summary,
      time_series: allRows,
    });
  } catch (err) {
    console.error('getCardioStats error:', err);
    res.status(500).json({ error: 'Failed to fetch cardio stats' });
  }
}

// ── GET /api/v1/stats/records ──────────────────────────────────────────────
// Auto-detected PRs: heaviest single set, most reps at a weight, best est. 1RM
async function getRecords(req, res) {
  const userId = resolveUserId(req);
  const { programId } = req.query;
  const isAllPrograms = programId === 'all';
  const pid = (!isAllPrograms && programId) ? parseInt(programId) : null;
  const params = pid ? [userId, pid] : [userId];
  const programCond = pid ? 'AND w.program_id = $2' : (isAllPrograms ? 'AND w.program_id IS NOT NULL' : '');

  try {
    const records = await pool.query(`
      WITH ranked AS (
        SELECT
          e.id AS exercise_id,
          e.name AS exercise_name,
          e.category,
          ws.weight_used,
          ws.reps_completed,
          ws.rpe,
          w.workout_date,
          w.id AS workout_id,
          -- Epley estimated 1RM
          ROUND((ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS est_1rm,
          -- Rank by est 1RM per exercise
          ROW_NUMBER() OVER (
            PARTITION BY e.id
            ORDER BY (ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30)) DESC
          ) AS rn_1rm,
          -- Rank by raw weight per exercise
          ROW_NUMBER() OVER (
            PARTITION BY e.id
            ORDER BY ws.weight_used DESC, ws.reps_completed DESC
          ) AS rn_weight,
          -- Rank by reps (at any weight) per exercise
          ROW_NUMBER() OVER (
            PARTITION BY e.id
            ORDER BY ws.reps_completed DESC, ws.weight_used DESC
          ) AS rn_reps
        FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
        JOIN workout_exercises we ON w.id = we.workout_id
        JOIN exercises e ON we.exercise_id = e.id
        JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
        WHERE w.user_id = $1 AND w.status = 'completed'
          AND ws.weight_used > 0 AND ws.reps_completed > 0 ${programCond}
      )
      SELECT DISTINCT ON (exercise_id)
        exercise_id, exercise_name, category,
        MAX(CASE WHEN rn_1rm = 1 THEN est_1rm END) OVER (PARTITION BY exercise_id) AS best_est_1rm,
        MAX(CASE WHEN rn_weight = 1 THEN weight_used END) OVER (PARTITION BY exercise_id) AS best_weight,
        MAX(CASE WHEN rn_weight = 1 THEN reps_completed END) OVER (PARTITION BY exercise_id) AS best_weight_reps,
        MAX(CASE WHEN rn_reps = 1 THEN reps_completed END) OVER (PARTITION BY exercise_id) AS most_reps,
        MAX(CASE WHEN rn_reps = 1 THEN weight_used END) OVER (PARTITION BY exercise_id) AS most_reps_weight,
        MIN(workout_date) OVER (PARTITION BY exercise_id) AS first_logged,
        MAX(workout_date) OVER (PARTITION BY exercise_id) AS last_logged
      FROM ranked
      ORDER BY exercise_id, best_est_1rm DESC NULLS LAST
    `, params);

    res.json({ records: records.rows });
  } catch (err) {
    console.error('getRecords error:', err);
    res.status(500).json({ error: 'Failed to fetch records' });
  }
}

// ── GET /api/v1/stats/combined ─────────────────────────────────────────────
// All metrics on a shared date axis for cross-domain correlation view
async function getCombinedStats(req, res) {
  const userId = resolveUserId(req);
  const { weeks = 52, programId } = req.query;
  const isAllPrograms = programId === 'all';
  const pid = (!isAllPrograms && programId) ? parseInt(programId) : null;
  const params = pid ? [userId, weeks, pid] : [userId, weeks];
  const programCond = pid ? 'AND w.program_id = $3' : (isAllPrograms ? 'AND w.program_id IS NOT NULL' : '');
  const includeCardio = !pid && !isAllPrograms;
  // Stats > History asks for cancelled / in-progress sessions too, to list them
  // tagged. Every other caller (calendar, overview, combined charts) gets
  // completed sessions only.
  const includeUnfinished = req.query.include_unfinished === '1';
  const wStatus = includeUnfinished ? 'TRUE' : "w.status = 'completed'";
  // Meditation is left out unless asked for: the Overview pies, the Combined
  // tab (its toggle defaults off) and Avg Session Duration don't count it; the
  // calendar and History pass include_meditation=1.
  const includeMeditation = req.query.include_meditation === '1';
  const wMeditation = includeMeditation ? '' : "AND COALESCE(w.workout_type, '') <> 'meditation'";
  const csStatus = includeUnfinished ? 'TRUE' : "cs.status = 'completed'";

  try {
    if (includeUnfinished) await sweepStaleWorkouts(pool, userId);
    const combined = await pool.query(`
      SELECT
        date,
        type,
        title,
        duration_seconds,
        session_rating,
        volume,
        est_1rm,
        distance,
        avg_heart_rate,
        start_time,
        workout_id,
        status,
        has_activity,
        source,
        has_cardio,
        distance_unit
      FROM (
        -- Strength/mixed/open sessions
        SELECT
          -- Bare YYYY-MM-DD: pg would otherwise serialise the DATE as a UTC
          -- timestamp, which the client could not parse (root cause of the
          -- "Avg Session Duration 0m" chart).
          to_char(w.workout_date, 'YYYY-MM-DD') AS date,
          COALESCE(w.workout_type, 'strength') AS type,
          COALESCE(w.workout_title, wr.name, 'Open Session') AS title,
          ${durationSql('w')} AS duration_seconds,
          w.session_rating,
          SUM(ws.reps_completed * ws.weight_used)::INTEGER AS volume,
          ROUND(MAX(ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS est_1rm,
          -- Cardio logged in this workout (Phase 0B-1b): total segment
          -- distance when every segment with a distance uses one unit.
          (SELECT CASE WHEN COUNT(DISTINCT d_wcs.distance_unit) <= 1
                       THEN ROUND(SUM(d_wcs.distance)::NUMERIC, 2) END
             FROM (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) d_wcs
             WHERE d_wcs.workout_id = w.id AND d_wcs.distance IS NOT NULL) AS distance,
          NULL::INTEGER AS avg_heart_rate,
          w.start_time AT TIME ZONE 'UTC' AS start_time,
          w.id AS workout_id,
          w.status,
          ${activitySql('w')} AS has_activity,
          'workout' AS source,
          -- Quick Cardio, or any workout with a cardio segment logged: listed
          -- under History's Cardio filter whatever its own type.
          (w.workout_type = 'cardio'
           OR EXISTS (SELECT 1 FROM (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) hc_wcs WHERE hc_wcs.workout_id = w.id)) AS has_cardio,
          (SELECT MAX(u_wcs.distance_unit) FROM (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) u_wcs
             WHERE u_wcs.workout_id = w.id AND u_wcs.distance IS NOT NULL) AS distance_unit
        FROM workouts w
        LEFT JOIN workout_routines wr ON w.routine_id = wr.id
        LEFT JOIN workout_exercises we ON w.id = we.workout_id
        LEFT JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
        WHERE w.deleted_at IS NULL AND w.user_id = $1 AND ${wStatus} ${wMeditation}
          AND w.workout_date >= CURRENT_DATE - ($2 || ' weeks')::INTERVAL
          ${programCond}
        GROUP BY w.id, wr.name

        ${includeCardio ? `UNION ALL

        -- Cardio sessions
        SELECT
          to_char(cs.session_date, 'YYYY-MM-DD') AS date,
          'cardio' AS type,
          cs.cardio_type AS title,
          cs.duration_seconds,
          cs.session_rating,
          NULL::INTEGER AS volume,
          NULL::NUMERIC AS est_1rm,
          cs.distance,
          cs.avg_heart_rate,
          cs.start_time,
          cs.id AS workout_id,
          cs.status,
          (COALESCE(cs.duration_seconds, 0) > 0 OR COALESCE(cs.distance, 0) > 0) AS has_activity,
          'cardio_session' AS source,
          TRUE AS has_cardio,
          cs.distance_unit
        FROM cardio_sessions cs
        WHERE cs.user_id = $1 AND ${csStatus}
          AND cs.session_date >= CURRENT_DATE - ($2 || ' weeks')::INTERVAL` : ''}
      ) all_sessions
      ORDER BY date DESC, start_time DESC NULLS LAST
    `, params);

    res.json({ sessions: combined.rows });
  } catch (err) {
    console.error('getCombinedStats error:', err);
    res.status(500).json({ error: 'Failed to fetch combined stats' });
  }
}

// ── GET /api/v1/stats/exercise/:id ─────────────────────────────────────────
// Deep dive on a single exercise
async function getExerciseStats(req, res) {
  const userId = resolveUserId(req);
  const { id } = req.params;

  try {
    // Exercise info
    const exInfo = await pool.query(
      `SELECT id, name, category, subcategory, muscles_primary, muscles_secondary,
              equipment_type, force, level, mechanic
       FROM exercises WHERE id = $1`,
      [id]
    );
    if (exInfo.rows.length === 0) {
      return res.status(404).json({ error: 'Exercise not found' });
    }

    // All sets ever logged for this exercise by this user
    const allSets = await pool.query(`
      SELECT
        ws.set_number,
        ws.reps_completed,
        ws.weight_used,
        ws.rpe,
        ws.set_type,
        we.role AS exercise_role,
        we.target_reps_min,
        we.target_reps_max,
        w.workout_date,
        w.id AS workout_id,
        w.start_time,
        ROUND((ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS est_1rm
      FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      WHERE w.user_id = $1 AND we.exercise_id = $2 AND w.status = 'completed'
      ORDER BY w.start_time, ws.set_number
    `, [userId, id]);

    // Steve 12/31/26 ("trends need tied into stats center"): the post-finish
    // target comparison (migration 045) now feeds the stats center too.
    // Same rules as the workout target-analysis: verdicts only for 'normal'
    // sets (a user-classified set keeps its own type), warm-up / cool-down
    // rows excluded, words are hit / missed / exceeded. Stored targets only —
    // the per-session target range comes off the session's own row.
    const judgeTarget = (reps, min, max) => {
      const lo = min ?? max;
      const hi = max ?? lo;
      if (lo == null || reps == null) return null;
      if (reps < lo) return 'missed';
      if (reps > hi) return 'exceeded';
      return 'hit';
    };
    // Phase 4-3: degrees-of-failure refinement. Alongside the binary
    // verdicts, compute how FAR each judged set landed from target: the gap
    // is reps-short-of-target when missed, 0 for hit/exceeded (capped — no
    // credit for exceeding). Same rules as above: only 'normal' sets, no
    // warm-up/cool-down rows. Aggregates: mean gap per session and mean gap
    // per calendar month (trend material for the Stats Center).
    const sessionVerdicts = new Map();
    const sessionGap = new Map();   // workout_id -> { sum, count }
    const monthGap = new Map();     // 'YYYY-MM' -> { sum, count, short, judged }
    const targetSummary = { hit: 0, missed: 0, exceeded: 0, judged: 0, gap_sum: 0 };
    for (const s of allSets.rows) {
      if (s.exercise_role === 'warmup' || s.exercise_role === 'cooldown') continue;
      if (s.set_type !== 'normal') continue;
      const verdict = judgeTarget(s.reps_completed, s.target_reps_min, s.target_reps_max);
      if (!verdict) continue;
      const lo = s.target_reps_min ?? s.target_reps_max;
      const gap = verdict === 'missed' ? lo - s.reps_completed : 0;
      targetSummary[verdict] += 1;
      targetSummary.judged += 1;
      targetSummary.gap_sum += gap;
      const agg = sessionVerdicts.get(s.workout_id) || { hit: 0, missed: 0, exceeded: 0 };
      agg[verdict] += 1;
      sessionVerdicts.set(s.workout_id, agg);
      const sg = sessionGap.get(s.workout_id) || { sum: 0, count: 0 };
      sg.sum += gap; sg.count += 1;
      sessionGap.set(s.workout_id, sg);
      // month key from the session's own date. pg returns DATE columns as
      // JS Dates (local midnight), so format from components, not a slice.
      const d = s.workout_date;
      const month = d instanceof Date
        ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        : String(d).slice(0, 7);
      const mg = monthGap.get(month) || { sum: 0, count: 0, short: 0, judged: 0 };
      mg.sum += gap; mg.count += 1; mg.judged += 1;
      if (gap > 0) mg.short += 1;
      monthGap.set(month, mg);
    }
    delete targetSummary.gap_sum;
    let totalGap = 0;
    for (const g of sessionGap.values()) totalGap += g.sum;
    targetSummary.avg_gap = targetSummary.judged
      ? Math.round(totalGap / targetSummary.judged * 10) / 10
      : null;
    const gapTrend = [...monthGap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, m]) => ({
        month,
        avg_gap: Math.round(m.sum / m.count * 10) / 10,
        short_sets: m.short,
        judged_sets: m.judged,
      }));

    // Per-session aggregates
    const perSession = await pool.query(`
      SELECT
        w.id AS workout_id,
        w.workout_date,
        w.start_time,
        COUNT(ws.id)::INTEGER AS sets,
        ROUND(AVG(ws.reps_completed)::NUMERIC, 1) AS avg_reps,
        MAX(ws.reps_completed) AS max_reps,
        MIN(ws.reps_completed) AS min_reps,
        ROUND(AVG(ws.weight_used)::NUMERIC, 1) AS avg_weight,
        MAX(ws.weight_used) AS max_weight,
        MIN(ws.weight_used) AS min_weight,
        SUM(ws.reps_completed * ws.weight_used)::INTEGER AS volume,
        ROUND(AVG(ws.rpe)::NUMERIC, 1) AS avg_rpe,
        ROUND(MAX(ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS est_1rm,
        MAX(we.target_reps_min) AS target_reps_min,
        MAX(we.target_reps_max) AS target_reps_max
      FROM workouts w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      WHERE w.deleted_at IS NULL AND w.user_id = $1 AND we.exercise_id = $2 AND w.status = 'completed'
      GROUP BY w.id, w.workout_date, w.start_time
      ORDER BY w.start_time
    `, [userId, id]);

    // All-time bests
    const bests = await pool.query(`
      SELECT
        MAX(ws.weight_used) AS max_weight,
        MAX(ws.reps_completed) AS max_reps,
        ROUND(MAX(ws.weight_used * (1 + ws.reps_completed::NUMERIC / 30))::NUMERIC, 1) AS best_est_1rm,
        COUNT(DISTINCT w.id)::INTEGER AS total_sessions,
        COUNT(ws.id)::INTEGER AS total_sets,
        MIN(w.workout_date) AS first_logged,
        MAX(w.workout_date) AS last_logged
      FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
      JOIN workout_exercises we ON w.id = we.workout_id
      JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
      WHERE w.user_id = $1 AND we.exercise_id = $2 AND w.status = 'completed'
    `, [userId, id]);

    // Attach the per-session target verdicts (computed above) to the
    // per-session aggregates, keyed by workout id. Phase 4-3 adds the mean
    // reps-short-of-target (avg_gap) per session; null when nothing judged.
    for (const row of perSession.rows) {
      row.verdicts = sessionVerdicts.get(row.workout_id) || null;
      const sg = sessionGap.get(row.workout_id);
      row.avg_gap = sg ? Math.round(sg.sum / sg.count * 10) / 10 : null;
    }

    res.json({
      exercise: exInfo.rows[0],
      bests: bests.rows[0],
      per_session: perSession.rows,
      all_sets: allSets.rows,
      target_summary: targetSummary,
      gap_trend: gapTrend,
    });
  } catch (err) {
    console.error('getExerciseStats error:', err);
    res.status(500).json({ error: 'Failed to fetch exercise stats' });
  }
}

// ── PUT /api/v1/workouts/:id/rating ────────────────────────────────────────
async function rateWorkout(req, res) {
  const { id } = req.params;
  const { session_rating, session_notes } = req.body;
  const userId = req.user.userId;

  if (session_rating !== undefined && (session_rating < 1 || session_rating > 10)) {
    return res.status(400).json({ error: 'Rating must be between 1 and 10' });
  }
  // Phase 1A-2: session_rating is the Effort rating. Vibes (same 1-10 range)
  // and fuel (1-5) are separate and change only when sent.
  const extra = [];
  const extraVals = [];
  for (const [key, max] of [['vibes_rating', 10], ['fuel_rating', 5]]) {
    if (!(key in req.body)) continue;
    const raw = req.body[key];
    const n = raw === null || raw === '' ? null : Number(raw);
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > max)) {
      return res.status(400).json({ error: `${key} must be a whole number from 1 to ${max}` });
    }
    extraVals.push(n);
    extra.push(`${key} = $${4 + extraVals.length}`);
  }

  try {
    const result = await pool.query(
      `UPDATE workouts
       SET session_rating = $1, session_notes = $2${extra.length ? ', ' + extra.join(', ') : ''}
       WHERE id = $3 AND user_id = $4 AND deleted_at IS NULL
       RETURNING id, session_rating, session_notes, vibes_rating, fuel_rating`,
      [session_rating || null, session_notes || null, id, userId, ...extraVals]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }
    await retagSafely(pool, { userId, workoutId: result.rows[0].id, sourceType: 'workout_session', sourceId: result.rows[0].id, text: session_notes || null });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('rateWorkout error:', err);
    res.status(500).json({ error: 'Failed to save rating' });
  }
}

// ── PUT /api/v1/users/me/rating-prefs ──────────────────────────────────────
async function updateRatingPrefs(req, res) {
  const { label, scale, display } = req.body;
  const userId = req.user.userId;

  const validDisplays = ['slider', 'stars', 'number', 'emoji'];
  const validScales = [5, 10];

  if (display && !validDisplays.includes(display)) {
    return res.status(400).json({ error: `display must be one of: ${validDisplays.join(', ')}` });
  }
  if (scale && !validScales.includes(parseInt(scale))) {
    return res.status(400).json({ error: 'scale must be 5 or 10' });
  }

  try {
    const result = await pool.query(
      `UPDATE users
       SET workout_rating_prefs = workout_rating_prefs || $1::jsonb
       WHERE id = $2
       RETURNING workout_rating_prefs`,
      [JSON.stringify({ label, scale: scale ? parseInt(scale) : undefined, display }), userId]
    );
    res.json(result.rows[0].workout_rating_prefs);
  } catch (err) {
    console.error('updateRatingPrefs error:', err);
    res.status(500).json({ error: 'Failed to update rating preferences' });
  }
}

// ── POST /api/v1/admin/reset-password ──────────────────────────────────────
// Dev backdoor: manually reset any user's password by email.
// Protected by ADMIN_SECRET env var.
async function adminResetPassword(req, res) {
  const { email, new_password, secret } = req.body;

  if (!secret || secret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!email || !new_password) {
    return res.status(400).json({ error: 'email and new_password required' });
  }

  const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).{8,}$/;
  if (!PASSWORD_REGEX.test(new_password)) {
    return res.status(400).json({ error: 'Password does not meet requirements' });
  }

  try {
    const bcrypt = require('bcrypt');
    const hash = await bcrypt.hash(new_password, 12);
    const result = await pool.query(
      `UPDATE users SET password_hash = $1 WHERE email = $2 AND NOT is_dummy RETURNING id, email`,
      [hash, email]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ ok: true, user: result.rows[0] });
  } catch (err) {
    console.error('adminResetPassword error:', err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
}

// ── GET /stats/meditation ──────────────────────────────────────────────────
// Meditation sessions are kept out of the other stats views; this is their own.
// Duration prefers the explicit duration_seconds written when a session is
// logged. Older rows have none and fall back to start/end timestamps, which for
// meditation logged after the fact is near zero — shown as-is, not guessed.
async function getMeditationStats(req, res) {
  try {
    const sessions = await pool.query(
      `SELECT w.id,
              to_char(w.workout_date, 'YYYY-MM-DD') AS workout_date,
              ${durationSql('w')} AS duration_seconds,
              w.workout_title,
              w.overall_notes
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       WHERE w.user_id = $1
         AND w.workout_type = 'meditation'
         AND w.status = 'completed'
       ORDER BY w.workout_date DESC, w.id DESC`,
      [req.user.userId]
    );

    const totalSeconds = sessions.rows.reduce((sum, r) => sum + (Number(r.duration_seconds) || 0), 0);

    res.json({
      total_sessions: sessions.rows.length,
      total_seconds: totalSeconds,
      sessions: sessions.rows,
    });
  } catch (err) {
    console.error('getMeditationStats error:', err);
    res.status(500).json({ error: 'Failed to load meditation stats' });
  }
}

module.exports = {
  getMeditationStats,
  getOverview,
  getStrengthStats,
  getCardioStats,
  getRecords,
  getCombinedStats,
  getExerciseStats,
  rateWorkout,
  updateRatingPrefs,
  adminResetPassword,
};
