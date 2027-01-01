// ============================================================================
// Workout Controller
// ============================================================================
const { pool } = require('../config/database');
const {
  sweepStaleWorkouts, workoutHasActivity, durationSql, activitySql,
  recordSessionEvent, listAttentionWorkouts, openPauseSecondsSql, cancelTimeSql, NOW_UTC_SQL,
} = require('../utils/workoutStatus');
const { cleanExerciseName, findOrCreateExerciseByName } = require('../utils/customExercise');
const V = require('../utils/validate');
const { loadCircuits } = require('./circuitController');
const { retagSafely } = require('../utils/noteTags');

/** Best-effort user id from an optional Bearer token (public exercise endpoints). */
function optionalUserId(req) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const jwt = require('jsonwebtoken');
    const decoded = jwt.verify(authHeader.substring(7), process.env.JWT_SECRET || 'your-secret-key');
    return Number.isInteger(decoded.userId) ? decoded.userId : null;
  } catch (_) {
    return null;
  }
}

/** Adds default_name (the user's own name for the exercise, or null) to search results. */
async function withDefaultNames(rows, userId) {
  if (!userId || rows.length === 0) return rows.map(r => ({ ...r, default_name: null }));
  const names = await pool.query(
    `SELECT exercise_id, display_name FROM user_exercise_names WHERE user_id = $1 AND exercise_id = ANY($2::int[])`,
    [userId, rows.map(r => r.id)]
  );
  const byId = new Map(names.rows.map(n => [n.exercise_id, n.display_name]));
  return rows.map(r => ({ ...r, default_name: byId.get(r.id) || null }));
}

// RPE is a whole number from 1 to 11 (11 = beyond max effort; migration 034).
const RPE_MIN = 1;
const RPE_MAX = 11;
const RPE_ERROR = `rpe must be a whole number from ${RPE_MIN} to ${RPE_MAX}`;
/** null / '' / undefined → { value: null }; a valid RPE → { value }; else { error }. */
function parseRpe(raw) {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < RPE_MIN || n > RPE_MAX) return { error: RPE_ERROR };
  return { value: n };
}

// ============================================================================
// EXERCISE SEARCH & LOOKUP
// ============================================================================

/**
 * Search exercises by name
 * GET /api/v1/workouts/exercises/search?q=bench&limit=20
 */
const searchExercises = async (req, res) => {
  const { q, limit = 50, offset = 0 } = req.query;

  if (!q) {
    return res.status(400).json({ error: 'Search query required' });
  }

  // Phase 1A-1: a signed-in caller's own aliases and default names also match.
  // Without a token only global aliases do (search stays public, as before).
  const searchUserId = optionalUserId(req);

  try {
    // Phase 3-1 (results-2-2 follow-up #1): draft exercises stay out of
    // user-facing search/browse unless the caller is an admin.
    let hideDrafts = true;
    if (searchUserId) {
      const adminCheck = await pool.query('SELECT is_admin FROM users WHERE id = $1', [searchUserId]);
      hideDrafts = !adminCheck.rows[0]?.is_admin;
    }
    const draftClause = hideDrafts ? `AND review_status = 'reviewed'` : '';

    const rawTerm = q.toLowerCase().trim();

    // ----------------------------------------------------------------
    // Subcategory intent detection — check BEFORE abbreviation expansion
    // so "bi", "bis", "bicep", "biceps" etc. map to a subcategory filter
    // rather than being expanded into a name search word.
    // ----------------------------------------------------------------
    // Phase 3-1 fix: this used to filter on subcategory = 'Biceps'/'Triceps',
    // but no exercise row carries those subcategory values (Arms rows have an
    // empty subcategory), so every search containing those words returned zero
    // results — including the carried "Triceps Pushdown" bug. The filter now
    // matches the muscle arrays instead.
    let muscleFilter = null;     // null = no filter; 'biceps' | 'triceps'
    let armsOnly = false;        // true = category = Arms

    if (/\b(bi|bis|bicep|biceps)\b/.test(rawTerm)) {
      muscleFilter = 'biceps';
    } else if (/\b(tri|tris|tricep|triceps)\b/.test(rawTerm)) {
      muscleFilter = 'triceps';
    } else if (/\b(arms?)\b/.test(rawTerm)) {
      armsOnly = true;
    }

    // Normalize search term - abbreviations and jargon
    let searchTerm = rawTerm
      .replace(/\bbb\b/g, 'barbell')
      .replace(/\bdb\b/g, 'dumbbell')
      .replace(/\bdbs\b/g, 'dumbbell')
      .replace(/\bkb\b/g, 'kettlebell')
      .replace(/\btri\b/g, 'tricep')
      .replace(/\btris\b/g, 'tricep')
      .replace(/\bbi\b/g, 'bicep')
      .replace(/\bbis\b/g, 'bicep')
      .replace(/\bshldr\b/g, 'shoulder')
      .replace(/\bshldrs\b/g, 'shoulder')
      .replace(/\boh\b/g, 'overhead')
      .replace(/\bmvmt\b/g, '')
      .trim();

    // Handle common plural/variant forms
    const singularizeTerm = (term) => {
      return term
        .replace(/\bflies\b/g, 'fly')
        .replace(/\bflys\b/g, 'fly')
        .replace(/\bflyes\b/g, 'fly')
        .replace(/\bcrossovers\b/g, 'crossover')
        .replace(/\bpresses\b/g, 'press')
        .replace(/\bcurls\b/g, 'curl')
        .replace(/\brows\b/g, 'row')
        .replace(/\braises\b/g, 'raise')
        .replace(/\bpulls\b/g, 'pull')
        .replace(/\bextensions\b/g, 'extension')
        .replace(/\bdips\b/g, 'dip')
        .replace(/\bpushdowns\b/g, 'pushdown')
        .replace(/\bpulldowns\b/g, 'pulldown')
        .replace(/\bshrugs\b/g, 'shrug')
        .replace(/\bsquats\b/g, 'squat')
        .replace(/\blunges\b/g, 'lunge')
        .replace(/\bdeadlifts\b/g, 'deadlift')
        .replace(/\btwists\b/g, 'twist');
    };

    // ----------------------------------------------------------------
    // Category-only shortcut: if the entire search term is a category
    // keyword (arms / biceps / triceps), skip name LIKE search entirely
    // and just return all exercises in that category/subcategory.
    // ----------------------------------------------------------------
    const isCategoryOnlySearch = (muscleFilter || armsOnly) &&
      /^(arms?|bi|bis|bicep|biceps|tri|tris|tricep|triceps)$/.test(rawTerm);

    if (isCategoryOnlySearch) {
      let catQuery, catParams;
      if (muscleFilter) {
        catQuery = `SELECT id, name, description, category, subcategory, equipment_type
                    FROM exercises
                    WHERE ($1 = ANY(muscles_primary) OR $1 = ANY(muscles_secondary))
                    ${draftClause}
                    ORDER BY name LIMIT $2 OFFSET $3`;
        catParams = [muscleFilter, limit, offset];
      } else {
        catQuery = `SELECT id, name, description, category, subcategory, equipment_type
                    FROM exercises WHERE category = 'Arms' ${draftClause}
                    ORDER BY subcategory, name LIMIT $1 OFFSET $2`;
        catParams = [limit, offset];
      }
      const catResult = await pool.query(catQuery, catParams);
      return res.json({
        query: q,
        count: catResult.rows.length,
        exercises: await withDefaultNames(catResult.rows.map(ex => ({
          id: ex.id,
          name: ex.name,
          description: ex.description,
          category: ex.category,
          subcategory: ex.subcategory || null,
          equipment_type: ex.equipment_type
        })), searchUserId)
      });
    }

    const singularized = singularizeTerm(searchTerm);
    const words = singularized.split(/\s+/).filter(Boolean);
    
    // Deduplicate words
    const uniqueWords = [...new Set(words)];

    // Synonym groups: words that should match each other
    const synonyms = {
      'bench': ['bench', 'press'],
      'press': ['press', 'bench'],
      'fly': ['fly', 'flye', 'butterfly', 'pec deck'],
      'machine': ['machine', 'cable', 'smith'],
      'mason': ['mason', 'russian'],
    };

    // Build params array with synonyms expanded
    // $1 is the caller's user id (or NULL) for alias / default-name matching.
    let allParams = [searchUserId];
    let wordConditions = [];
    let andParts = [];
    let paramIdx = 2;

    // A word matches the exercise name, a global alias, the caller's own
    // alias, or the caller's default name for it (Phase 1A-1).
    const nameOrAlias = (p) => `(LOWER(name) LIKE $${p}
      OR EXISTS (SELECT 1 FROM exercise_aliases ea WHERE ea.exercise_id = exercises.id
                 AND (ea.user_id IS NULL OR ea.user_id = $1::int) AND LOWER(ea.alias) LIKE $${p})
      OR EXISTS (SELECT 1 FROM user_exercise_names un WHERE un.exercise_id = exercises.id
                 AND un.user_id = $1::int AND LOWER(un.display_name) LIKE $${p}))`;

    for (const word of uniqueWords) {
      const syns = synonyms[word] || [word];
      const conditions = syns.map((s, i) => nameOrAlias(paramIdx + i));
      wordConditions.push(`(${conditions.join(' OR ')})`);
      andParts.push(`(${conditions.join(' OR ')})`);
      allParams.push(...syns.map(s => `%${s}%`));
      paramIdx += syns.length;
    }

    // OR: any word group matches
    const orWhere = wordConditions.join(' OR ');
    // AND: all word groups match
    const andWhere = andParts.join(' AND ');

    // Also match equipment_type
    const equipConditions = uniqueWords.map((w, i) => {
      return `LOWER(equipment_type) LIKE $${paramIdx + i}`;
    });
    const equipOr = equipConditions.join(' OR ');
    allParams.push(...uniqueWords.map(w => `%${w}%`));
    paramIdx += uniqueWords.length;

    // Build subcategory / category WHERE clause (for mixed searches like "db bicep")
    let categoryClause = '';
    if (muscleFilter) {
      // Phase 3-1: muscle arrays, not the (unused) subcategory column.
      allParams.push(muscleFilter);
      categoryClause = `AND ($${paramIdx} = ANY(muscles_primary) OR $${paramIdx} = ANY(muscles_secondary))`;
      paramIdx++;
    } else if (armsOnly) {
      allParams.push('Arms');
      categoryClause = `AND category = $${paramIdx}`;
      paramIdx++;
    }

    // Limit + offset params
    allParams.push(parseInt(limit));
    const limitParam = paramIdx;
    allParams.push(parseInt(offset));
    const offsetParam = paramIdx + 1;

    const result = await pool.query(
      `SELECT id, name, description, category, subcategory, equipment_type
       FROM exercises
       WHERE (${orWhere} OR ${equipOr})
       ${categoryClause}
       ${draftClause}
       ORDER BY 
         CASE WHEN ${andWhere} THEN 0 ELSE 1 END,
         CASE WHEN ${equipOr} THEN 0 ELSE 1 END,
         category, name
       LIMIT $${limitParam} OFFSET $${offsetParam}`,
      allParams
    );

    res.json({
      query: q,
      count: result.rows.length,
      exercises: await withDefaultNames(result.rows.map(ex => ({
        id: ex.id,
        name: ex.name,
        description: ex.description,
        category: ex.category,
        subcategory: ex.subcategory || null,
        equipment_type: ex.equipment_type
      })), searchUserId)
    });
  } catch (error) {
    console.error('Exercise search error:', error);
    res.status(500).json({ error: 'Failed to search exercises' });
  }
};

/**
 * Exercise data credits (Phase 2-2): every distinct source/license used,
 * with exercise counts. Powers the Credits page. The muscle-diagram artwork
 * credit (Humanome) is added by the frontend; this covers exercise data only.
 * GET /api/v1/workouts/exercises/credits
 */
const getExerciseCredits = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT source_name, source_url, source_license, source_author, attribution_text,
              COUNT(*)::int AS exercise_count
       FROM exercises
       WHERE source_name IS NOT NULL
       GROUP BY source_name, source_url, source_license, source_author, attribution_text
       ORDER BY source_name`
    );
    res.json({ sources: result.rows });
  } catch (err) {
    console.error('getExerciseCredits error:', err);
    res.status(500).json({ error: 'Failed to load credits' });
  }
};

/**
 * Get exercise by ID
 * GET /api/v1/workouts/exercises/:id
 * Optionally decorated with routine count if user is authenticated
 */
const getExerciseById = async (req, res) => {
  const { id } = req.params;
  // Auth header may or may not be present — best-effort
  let user_id = null;
  try {
    const authHeader = req.headers['authorization'];
    if (authHeader) {
      const jwt = require('jsonwebtoken');
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      user_id = decoded.userId;
    }
  } catch (_) {}

  try {
    const result = await pool.query(
      `SELECT id, name, description, category, subcategory, equipment_type,
              muscles_primary, muscles_secondary, force, level, mechanic,
              instructions, video_url_male, video_url_female,
              source_name, source_license, attribution_text, review_status
       FROM exercises WHERE id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Exercise not found' });
    }

    const exercise = result.rows[0];

    // Carry-over from results-3-1: direct by-id lookups used to return draft
    // exercises even to non-admins. Same rule as search/browse now — only
    // admins resolve drafts by id; everyone else gets a plain 404.
    if (exercise.review_status !== 'reviewed') {
      let isAdmin = false;
      if (user_id) {
        const adminCheck = await pool.query('SELECT is_admin FROM users WHERE id = $1', [user_id]);
        isAdmin = !!adminCheck.rows[0]?.is_admin;
      }
      if (!isAdmin) return res.status(404).json({ error: 'Exercise not found' });
    }

    // Routine count for this user
    let routineCount = 0;
    if (user_id) {
      const routineResult = await pool.query(
        `SELECT COUNT(DISTINCT r.id) AS count
         FROM workout_routines r
         JOIN routine_exercises re ON re.routine_id = r.id
         WHERE re.exercise_id = $1 AND r.user_id = $2`,
        [id, user_id]
      );
      routineCount = parseInt(routineResult.rows[0].count) || 0;
    }

    res.json({ ...exercise, routine_count: routineCount });
  } catch (error) {
    console.error('Get exercise error:', error);
    res.status(500).json({ error: 'Failed to get exercise' });
  }
};

/**
 * Browse all exercises with pagination + filters
 * GET /api/v1/workouts/exercises?category=Arms&subcategory=Biceps&limit=50&offset=0
 */
const browseExercises = async (req, res) => {
  const { category, subcategory, equipment, limit = 50, offset = 0 } = req.query;

  // Optional auth for routine count badges
  let user_id = null;
  try {
    const authHeader = req.headers['authorization'];
    if (authHeader) {
      const jwt = require('jsonwebtoken');
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      user_id = decoded.userId;
    }
  } catch (_) {}

  try {
    // Build WHERE clause
    const conditions = [];
    const params = [];
    let paramIdx = 1;

    // Phase 3-1 (results-2-2 follow-up #1): drafts stay hidden from browse
    // unless the caller is an admin (same rule as exercise search).
    if (user_id) {
      const adminCheck = await pool.query('SELECT is_admin FROM users WHERE id = $1', [user_id]);
      if (!adminCheck.rows[0]?.is_admin) conditions.push(`review_status = 'reviewed'`);
    } else {
      conditions.push(`review_status = 'reviewed'`);
    }

    if (category) {
      conditions.push(`LOWER(category) = LOWER($${paramIdx})`);
      params.push(category);
      paramIdx++;
    }
    if (subcategory) {
      conditions.push(`LOWER(subcategory) = LOWER($${paramIdx})`);
      params.push(subcategory);
      paramIdx++;
    }
    if (equipment) {
      conditions.push(`LOWER(equipment_type) = LOWER($${paramIdx})`);
      params.push(equipment);
      paramIdx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Total count for pagination
    const countResult = await pool.query(
      `SELECT COUNT(*) FROM exercises ${whereClause}`,
      params
    );
    const total = parseInt(countResult.rows[0].count);

    // Fetch page
    params.push(parseInt(limit));
    params.push(parseInt(offset));
    const result = await pool.query(
      `SELECT id, name, description, category, subcategory, equipment_type
       FROM exercises
       ${whereClause}
       ORDER BY category, subcategory NULLS LAST, name
       LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
      params
    );

    // If user is logged in, get which exercise IDs are in their routines
    let inRoutineIds = new Set();
    if (user_id && result.rows.length > 0) {
      const ids = result.rows.map(r => r.id);
      const routineCheck = await pool.query(
        `SELECT DISTINCT re.exercise_id
         FROM routine_exercises re
         JOIN workout_routines r ON r.id = re.routine_id
         WHERE r.user_id = $1 AND re.exercise_id = ANY($2)`,
        [user_id, ids]
      );
      inRoutineIds = new Set(routineCheck.rows.map(r => r.exercise_id));
    }

    res.json({
      total,
      limit: parseInt(limit),
      offset: parseInt(offset),
      exercises: result.rows.map(ex => ({
        id: ex.id,
        name: ex.name,
        description: ex.description,
        category: ex.category,
        subcategory: ex.subcategory || null,
        equipment_type: ex.equipment_type,
        in_user_routine: inRoutineIds.has(ex.id)
      }))
    });
  } catch (error) {
    console.error('Browse exercises error:', error);
    res.status(500).json({ error: 'Failed to browse exercises' });
  }
};

// ============================================================================
// WORKOUT LOGGING
// ============================================================================

/**
 * Log a workout with exercises and sets
 * POST /api/v1/workouts
 * Body: {
 *   workout_date: "2026-05-06",
 *   routine_id: 1 (optional),
 *   overall_notes: "Great session" (optional),
 *   exercises: [
 *     {
 *       exercise_id: 123,
 *       exercise_notes: "Shoulder felt tight" (optional),
 *       sets: [
 *         { reps: 5, weight: 185, rpe: 8, rest_seconds: 90 },
 *         { reps: 5, weight: 185, rpe: 9 }
 *       ]
 *     }
 *   ]
 * }
 */
const logWorkout = async (req, res) => {
  const { workout_date, routine_id, overall_notes, exercises } = req.body;
  const user_id = req.user.userId;

  if (!workout_date || !exercises || exercises.length === 0) {
    return res.status(400).json({ 
      error: 'workout_date and exercises array required'
    });
  }
  const badRpe = exercises.some(ex => (Array.isArray(ex?.sets) ? ex.sets : []).some(st => parseRpe(st?.rpe).error));
  if (badRpe) return res.status(400).json({ error: RPE_ERROR });

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Create workout. This path logs a whole session after the fact (it
    // requires at least one set per exercise), so it is completed on insert.
    const workoutResult = await client.query(
      `INSERT INTO workouts (user_id, workout_date, routine_id, overall_notes, start_time, status)
       VALUES ($1, $2, $3, $4, NOW(), 'completed')
       RETURNING *`,
      [user_id, workout_date, routine_id || null, overall_notes || null]
    );

    const workout = workoutResult.rows[0];
    const workoutExercises = [];
    const workoutSets = [];
    if (overall_notes) {   // Phase 1A-2 note tags
      await retagSafely(client, { userId: user_id, workoutId: workout.id, sourceType: 'workout_overall', sourceId: workout.id, text: overall_notes });
    }

    // Process each exercise
    for (let i = 0; i < exercises.length; i++) {
      const { exercise_id, exercise_notes, sets, role } = exercises[i];

      if (!exercise_id || !sets || sets.length === 0) {
        throw new Error(`Exercise at index ${i} missing exercise_id or sets`);
      }

      // Create workout_exercise entry
      const exerciseResult = await client.query(
        `INSERT INTO workout_exercises (workout_id, exercise_id, order_index, exercise_notes, role)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [workout.id, exercise_id, i + 1, exercise_notes || null,
         role === 'warmup' || role === 'cooldown' ? role : null]
      );

      const workoutExercise = exerciseResult.rows[0];
      if (exercise_notes) {
        await retagSafely(client, { userId: user_id, workoutId: workout.id, sourceType: 'exercise', sourceId: workoutExercise.id, text: exercise_notes });
      }
      workoutExercises.push(workoutExercise);

      // Create sets for this exercise
      for (let j = 0; j < sets.length; j++) {
        const { reps, weight, rpe, rest_seconds, tempo, set_type, superset_group } = sets[j];

        if (reps == null || weight == null) {
          throw new Error(`Set ${j + 1} of exercise ${i + 1} missing reps or weight`);
        }

        const setResult = await client.query(
          `INSERT INTO workout_sets (
            workout_exercise_id, set_number, reps_completed, weight_used,
            rpe, rest_seconds, tempo, set_type, superset_group
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING *`,
          [
            workoutExercise.id,
            j + 1,
            reps,
            weight,
            parseRpe(rpe).value,
            rest_seconds || null,
            tempo || null,
            set_type || 'normal',
            superset_group || null
          ]
        );

        workoutSets.push(setResult.rows[0]);
      }
    }

    // Update workout end_time
    await client.query(
      `UPDATE workouts SET end_time = NOW() WHERE id = $1`,
      [workout.id]
    );

    await recordSessionEvent(client, workout.id, 'started');
    await recordSessionEvent(client, workout.id, 'finished');

    await client.query('COMMIT');

    res.status(201).json({
      workout,
      exercises: workoutExercises,
      sets: workoutSets
    });

  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Log workout error:', error);
    res.status(500).json({ error: error.message || 'Failed to log workout' });
  } finally {
    client.release();
  }
};

/**
 * Get workouts for a user
 * GET /api/v1/workouts?limit=10
 */
const getWorkouts = async (req, res) => {
  const user_id = req.user.userId;
  const { limit = 10 } = req.query;

  try {
    await sweepStaleWorkouts(pool, user_id);
    const result = await pool.query(
      `SELECT
        w.id, w.workout_date, w.start_time, w.end_time, w.overall_notes, w.status,
        json_agg(
          json_build_object(
            'exercise_id', we.exercise_id,
            'exercise_name', e.name,
            'exercise_notes', we.exercise_notes,
            'sets', (
              SELECT json_agg(
                json_build_object(
                  'set_number', ws.set_number,
                  'reps', ws.reps_completed,
                  'weight', ws.weight_used,
                  'rpe', ws.rpe
                )
              )
              FROM (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws
              WHERE ws.workout_exercise_id = we.id
            )
          ) ORDER BY we.order_index
        ) as exercises
       FROM workouts w
       LEFT JOIN workout_exercises we ON w.id = we.workout_id
       LEFT JOIN exercises e ON we.exercise_id = e.id
       WHERE w.deleted_at IS NULL AND w.user_id = $1
       GROUP BY w.id
       ORDER BY w.workout_date DESC, w.start_time DESC
       LIMIT $2`,
      [user_id, limit]
    );

    res.json({
      count: result.rows.length,
      workouts: result.rows
    });
  } catch (error) {
    console.error('Get workouts error:', error);
    res.status(500).json({ error: 'Failed to get workouts' });
  }
};

// Add before module.exports
// Timer modes tag their sets (migration 028); anything else is a normal set.
// Steve 12/31/26: 'failure' is NOT loggable — it is a reference tag on old
// data only, never an option when logging a set.
const LOGGABLE_SET_TYPES = new Set(['normal', 'warmup', 'drop', 'superset', 'emom', 'tabata', 'amrap', 'interval']);

// Sets and cardio segments only go into a workout that is still running
// (a cancelled or finished one, e.g. closed on another device, refuses them).
const WORKOUT_CLOSED_MESSAGE = 'This workout was cancelled or finished.';

const logWorkoutSet = async (req, res) => {
  const { workoutId } = req.params;
  const { workout_exercise_id, reps_completed, weight_used, rpe } = req.body;
  const setType = LOGGABLE_SET_TYPES.has(req.body.set_type) ? req.body.set_type : 'normal';
  const user_id = req.user.userId;
  const rpeParsed = parseRpe(rpe);
  if (rpeParsed.error) return res.status(400).json({ error: rpeParsed.error });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const workoutCheck = await client.query(
      `SELECT id, status FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );
    if (workoutCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    if (workoutCheck.rows[0].status !== 'in_progress') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: WORKOUT_CLOSED_MESSAGE, status: workoutCheck.rows[0].status });
    }

    // The set number is the server's: next after the highest one for this
    // exercise. Locking the exercise row makes two devices logging at once
    // queue here, so they can't both create "Set 2".
    const exCheck = await client.query(
      `SELECT id FROM workout_exercises WHERE id = $1 AND workout_id = $2 FOR UPDATE`,
      [workout_exercise_id, workoutId]
    );
    if (exCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Exercise not found in this workout' });
    }
    const result = await client.query(
      `INSERT INTO workout_sets (workout_exercise_id, set_number, reps_completed, weight_used, rpe, set_type)
       VALUES ($1,
               (SELECT COALESCE(MAX(set_number), 0) + 1 FROM workout_sets WHERE workout_exercise_id = $1),
               $2, $3, $4, $5)
       RETURNING *`,
      [workout_exercise_id, reps_completed, weight_used, rpeParsed.value, setType]
    );
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Log set error:', error);
    res.status(500).json({ error: 'Failed to log set' });
  } finally {
    client.release();
  }
};

/**
 * Correct a logged set (in-workout mistake fix).
 * PATCH /api/v1/workouts/sets/:setId
 * Body: { reps, weight, rpe } — any subset; rpe null clears it.
 */
const updateWorkoutSet = async (req, res) => {
  const { setId } = req.params;
  const user_id = req.user.userId;
  const { reps, weight, rpe } = req.body;

  const sets = [];
  const values = [];
  const bind = (column, value) => { values.push(value); sets.push(`${column} = $${values.length}`); };

  if (reps !== undefined) {
    const n = Number(reps);
    if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'reps must be a whole number of 0 or more' });
    bind('reps_completed', n);
  }
  if (weight !== undefined) {
    const n = Number(weight);
    if (weight === null || weight === '' || !Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'weight must be 0 or more' });
    bind('weight_used', n);
  }
  if (rpe !== undefined) {
    const parsed = parseRpe(rpe);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    bind('rpe', parsed.value);
  }
  if (sets.length === 0) return res.status(400).json({ error: 'Nothing to update' });

  try {
    // Phase 1A-2: a soft-deleted set (or a set of a deleted workout) is not
    // found, and a change to a finished workout's set keeps the original
    // values in record_edits and marks the set edited.
    const cur = await pool.query(
      `SELECT ws.*, w.status AS w_status, w.id AS w_id FROM workout_sets ws
       JOIN workout_exercises we ON we.id = ws.workout_exercise_id
       JOIN workouts w ON w.id = we.workout_id
       WHERE ws.id = $1 AND w.user_id = $2 AND ws.deleted_at IS NULL AND w.deleted_at IS NULL`,
      [Number.isInteger(Number(setId)) ? Number(setId) : -1, user_id]
    );
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Set not found' });
    const finished = cur.rows[0].w_status === 'completed';
    values.push(setId, user_id);
    const result = await pool.query(
      `UPDATE workout_sets ws SET ${sets.join(', ')}${finished ? ', edited_at = NOW()' : ''}
       FROM workout_exercises we, workouts w
       WHERE ws.id = $${values.length - 1}
         AND we.id = ws.workout_exercise_id
         AND w.id = we.workout_id AND w.user_id = $${values.length}
       RETURNING ws.*`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Set not found' });
    if (finished) {
      const { changesOf, logEdit } = require('./editController');
      const after = result.rows[0];
      const changes = changesOf(cur.rows[0], { reps_completed: after.reps_completed, weight_used: after.weight_used, rpe: after.rpe });
      if (Object.keys(changes).length) {
        await logEdit(pool, { userId: user_id, type: 'set', id: after.id, workoutId: cur.rows[0].w_id, action: 'edit', changes });
      }
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update set error:', error);
    res.status(500).json({ error: 'Failed to update set' });
  }
};

const NOTHING_LOGGED_MESSAGE = 'Nothing was logged, so this workout was cancelled.';

/**
 * Quick Cardio only (workout_type 'cardio', still in progress, no sets and no
 * segments): insert one segment on its first cardio exercise holding the
 * elapsed time (now - start_time - total_paused_seconds). Call after any open
 * pause has been closed. Does nothing when under one second has elapsed or the
 * workout has no cardio exercise. Returns the inserted segment or null.
 */
async function saveElapsedAsCardioSegment(db, workoutId) {
  const result = await db.query(
    `WITH target AS (
       SELECT w.id AS workout_id, we.id AS workout_exercise_id,
              GREATEST(0, EXTRACT(EPOCH FROM (${NOW_UTC_SQL} - w.start_time))::INTEGER
                          - COALESCE(w.total_paused_seconds, 0)) AS secs
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       JOIN workout_exercises we ON we.workout_id = w.id
       JOIN exercises e ON e.id = we.exercise_id AND e.category = 'Cardio'
       WHERE w.id = $1
         AND w.workout_type = 'cardio'
         AND w.status = 'in_progress'
         AND w.start_time IS NOT NULL
         AND NOT ${activitySql('w')}
       ORDER BY we.order_index, we.id
       LIMIT 1
     )
     INSERT INTO workout_cardio_segments
       (workout_exercise_id, workout_id, segment_number, segment_label, duration_seconds, notes)
     SELECT workout_exercise_id, workout_id, 1, 'Segment', secs, 'Saved from the workout clock at Finish'
     FROM target WHERE secs >= 1
     RETURNING *`,
    [workoutId]
  );
  return result.rows[0] || null;
}

const finishWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;

  // Optional explicit length. Meditation sessions are logged once they're over,
  // so start/end timestamps are seconds apart and can't describe the session.
  const rawDuration = req.body?.duration_seconds;
  const durationSeconds = Number.isInteger(rawDuration) && rawDuration >= 0 ? rawDuration : null;
  // Pause is server-side since Phase 0A-2: total_paused_seconds on the row is
  // the source of truth. The 0A-1 client still sends its own total; it is
  // accepted and ignored.

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existing = await client.query(
      `SELECT id FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [workoutId, user_id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    // A workout finished while paused: close the pause first.
    await closeOpenPause(client, workoutId, 'finish');
    await client.query(
      `UPDATE workouts SET duration_seconds = COALESCE($2, duration_seconds) WHERE id = $1`,
      [workoutId, durationSeconds]
    );

    // Quick Cardio finished without a logged segment (Phase 0B-1b, owner's
    // choice): the workout clock's elapsed time, less pauses, is saved as
    // Segment 1 of its cardio exercise, so the session is completed and shows
    // in History and Stats > Cardio instead of being cancelled as empty.
    const savedSegment = await saveElapsedAsCardioSegment(client, workoutId);

    // Finish only completes a workout with something in it. An empty one is
    // cancelled instead (end_time stays NULL, like any cancel).
    const hasActivity = await workoutHasActivity(client, workoutId);
    const result = hasActivity
      ? await client.query(
          `UPDATE workouts SET end_time = $1, status = 'completed'
           WHERE id = $2 RETURNING *`,
          [new Date().toISOString(), workoutId]
        )
      : await client.query(
          `UPDATE workouts SET status = 'cancelled' WHERE id = $1 RETURNING *`,
          [workoutId]
        );
    const workout = result.rows[0];
    if (hasActivity) await recordSessionEvent(client, workoutId, 'finished');
    else await recordSessionEvent(client, workoutId, 'cancelled', { empty: true });

    // Program completion is recorded only for a completed workout.
    if (hasActivity && workout.program_id && workout.program_routine_id) {
      await client.query(
        `INSERT INTO program_workouts (program_id, program_routine_id, workout_id, completed_date)
         SELECT $1, $2, $3, (SELECT workout_date FROM workouts WHERE id = $3)
         WHERE NOT EXISTS (SELECT 1 FROM program_workouts WHERE workout_id = $3)`,
        // The workout's own (local) date, not the server's UTC CURRENT_DATE.
        [workout.program_id, workout.program_routine_id, workoutId]
      );
    }

    await client.query('COMMIT');
    if (!hasActivity) {
      return res.json({ ...workout, cancelled_empty: true, message: NOTHING_LOGGED_MESSAGE });
    }
    res.json(savedSegment ? { ...workout, saved_segment: savedSegment } : workout);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Finish workout error:', error);
    res.status(500).json({ error: 'Failed to finish workout' });
  } finally {
    client.release();
  }
};

// Cancel keeps every logged set and segment and leaves end_time NULL, so the
// workout can be reopened (PUT /:id/reopen). Nothing is deleted. Only an
// in_progress workout changes: cancelling one that is already cancelled or
// completed returns it unchanged (no new event, so the resume window isn't
// restarted and a finished workout can't be cancelled by a stale tab).
const cancelWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT * FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [workoutId, user_id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    if (existing.rows[0].status !== 'in_progress') {
      await client.query('ROLLBACK');
      return res.json(existing.rows[0]);
    }

    // A pause still open counts as paused time up to the cancel.
    await closeOpenPause(client, workoutId, 'cancel');
    const result = await client.query(
      `UPDATE workouts SET status = 'cancelled', paused_at = NULL WHERE id = $1 RETURNING *`,
      [workoutId]
    );
    await recordSessionEvent(client, workoutId, 'cancelled');
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Cancel workout error:', error);
    res.status(500).json({ error: 'Failed to cancel workout' });
  } finally {
    client.release();
  }
};

const updateWorkoutNotes = async (req, res) => {
  const { workoutId } = req.params;
  const { overall_notes } = req.body;
  const user_id = req.user.userId;

  try {
    const result = await pool.query(
      `UPDATE workouts SET overall_notes = $1 WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL RETURNING *`,
      [overall_notes, workoutId, user_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }
    await retagSafely(pool, { userId: user_id, workoutId: result.rows[0].id, sourceType: 'workout_overall', sourceId: result.rows[0].id, text: overall_notes });

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update workout notes error:', error);
    res.status(500).json({ error: 'Failed to update workout notes' });
  }
};

// Backend endpoint to add exercises to active workout
const deleteExerciseFromWorkout = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const user_id = req.user.userId;

  try {
    const workoutCheck = await pool.query(
      `SELECT id FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );

    if (workoutCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }

    await pool.query(
      `DELETE FROM workout_exercises WHERE id = $1 AND workout_id = $2`,
      [exerciseId, workoutId]
    );

    res.json({ message: 'Exercise removed' });
  } catch (error) {
    console.error('Delete exercise error:', error);
    res.status(500).json({ error: 'Failed to remove exercise' });
  }
};

// Add exercises to workout
const addExerciseToWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const { exercise_id, order_index, exercise_notes, target_sets, target_weight } = req.body;
  // Warm-up / cool-down tag on the slot (migration 045); anything else = regular.
  const role = req.body.role === 'warmup' || req.body.role === 'cooldown' ? req.body.role : null;
  // A lone min or max is a single target.
  const repsMin = req.body.target_reps_min || req.body.target_reps_max || null;
  const repsMax = req.body.target_reps_max || req.body.target_reps_min || null;
  const user_id = req.user.userId;
  // RPE target (Phase 1A-1): optional, 1 to 11.
  const targetRpe = V.rpeTarget(req.body.target_rpe);
  if (targetRpe.error) return res.status(400).json({ error: targetRpe.error });

  try {
    const workoutCheck = await pool.query(
      `SELECT id FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );

    if (workoutCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }

    // Cardio goals (quick cardio, or a cardio exercise added mid-workout) are
    // kept on the row, so a restored workout gets them back in its template.
    const g = k => (req.body[k] === undefined || req.body[k] === '' ? null : req.body[k]);
    const result = await pool.query(
      `INSERT INTO workout_exercises (workout_id, exercise_id, order_index, exercise_notes, target_sets, target_reps_min, target_reps_max, target_weight,
         goal_duration_seconds, goal_distance, goal_distance_unit, goal_pace, goal_pace_unit, goal_laps, goal_lap_distance, target_rpe, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
      [workoutId, exercise_id, order_index, exercise_notes || null, target_sets || null, repsMin, repsMax, target_weight || null,
       g('goal_duration_seconds'), g('goal_distance'), g('goal_distance_unit'), g('goal_pace'), g('goal_pace_unit'),
       g('goal_laps'), g('goal_lap_distance'), targetRpe.value, role]
    );
    if (exercise_notes) {   // Phase 1A-2 note tags
      await retagSafely(pool, { userId: user_id, workoutId: result.rows[0].workout_id, sourceType: 'exercise', sourceId: result.rows[0].id, text: exercise_notes });
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Add exercise error:', error);
    res.status(500).json({ error: 'Failed to add exercise' });
  }
};

/**
 * Targets of one exercise in a workout (Phase 1A-1). Only the keys sent change.
 * PUT /api/v1/workouts/:workoutId/exercises/:exerciseId/targets
 * { target_rpe?, target_sets?, target_reps_min?, target_reps_max?, target_weight? }
 */
const updateExerciseTargets = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const body = req.body || {};
  const checks = {
    target_rpe: v => V.rpeTarget(v),
    target_sets: v => V.intIn(v, 'target_sets', 1, 1000),
    target_reps_min: v => V.intIn(v, 'target_reps_min', 1, 10000),
    target_reps_max: v => V.intIn(v, 'target_reps_max', 1, 10000),
    target_weight: v => V.numMin(v, 'target_weight', 0, { max: 99999 }),
  };
  const sets = []; const vals = [];
  for (const [k, check] of Object.entries(checks)) {
    if (!(k in body)) continue;
    const r = check(body[k]);
    if (r.error) return res.status(400).json({ error: r.error });
    vals.push(r.value); sets.push(`${k} = $${vals.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: `Send at least one of: ${Object.keys(checks).join(', ')}` });
  const wId = Number(workoutId); const eId = Number(exerciseId);
  if (!Number.isInteger(wId) || !Number.isInteger(eId)) return res.status(404).json({ error: 'Exercise not found in workout' });
  try {
    const cur = await pool.query(
      `SELECT we.target_reps_min, we.target_reps_max FROM workout_exercises we
       JOIN (SELECT * FROM workouts WHERE deleted_at IS NULL) w ON w.id = we.workout_id
       WHERE we.id = $1 AND we.workout_id = $2 AND w.user_id = $3`,
      [eId, wId, req.user.userId]
    );
    if (!cur.rows.length) return res.status(404).json({ error: 'Exercise not found in workout' });
    const min = 'target_reps_min' in body ? vals[Object.keys(checks).filter(k => k in body).indexOf('target_reps_min')] : cur.rows[0].target_reps_min;
    const max = 'target_reps_max' in body ? vals[Object.keys(checks).filter(k => k in body).indexOf('target_reps_max')] : cur.rows[0].target_reps_max;
    if (min != null && max != null && max < min) return res.status(400).json({ error: 'target_reps_max must be at least target_reps_min' });
    const r = await pool.query(
      `UPDATE workout_exercises SET ${sets.join(', ')} WHERE id = $${vals.length + 1} RETURNING *`,
      [...vals, eId]
    );
    res.json(r.rows[0]);
  } catch (error) {
    console.error('Update exercise targets error:', error);
    res.status(500).json({ error: 'Failed to update targets' });
  }
};

/**
 * Set or clear the warm-up / cool-down tag on an exercise in a workout
 * (migration 045, Steve's item 4). Post-editing: any exercise of an active
 * workout can be tagged after the fact; null clears the tag.
 * PUT /api/v1/workouts/:workoutId/exercises/:exerciseId/role
 * { role: 'warmup' | 'cooldown' | null }
 */
const updateExerciseRole = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const role = req.body?.role ?? null;
  if (role !== null && role !== 'warmup' && role !== 'cooldown') {
    return res.status(400).json({ error: 'role must be "warmup", "cooldown", or null' });
  }
  try {
    const result = await pool.query(
      `UPDATE workout_exercises we SET role = $1
       WHERE we.id = $2 AND we.workout_id = $3
         AND EXISTS (SELECT 1 FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
                     WHERE w.id = we.workout_id AND w.user_id = $4)
       RETURNING we.*`,
      [role, exerciseId, workoutId, req.user.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Exercise not found in workout' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update exercise role error:', error);
    res.status(500).json({ error: 'Failed to update role' });
  }
};

// Rep verdict mirroring frontend utils/repRange judgeReps: 'missed' below the
// range (Steve's "failed"), 'hit' inside it, 'exceeded' above. null = no target.
const judgeRepsVs = (reps, min, max) => {
  const lo = min ?? max;
  const hi = max ?? lo;
  if (lo == null) return null;
  if (reps < lo) return 'missed';
  if (reps > hi) return 'exceeded';
  return 'hit';
};

/**
 * Auto set-tagging analysis (migration 045, Steve's item 4). Compares the
 * logged sets of a workout against a target, from the user's chosen source
 * (users.set_target_source):
 *   'stored'   — the target saved on the exercise (routine template or a
 *                mid-workout target edit);
 *   'previous' — the numbers of the user's last completed session containing
 *                that exercise (compared set-for-set, by index);
 *   'off'      — never auto-tag.
 * Rules recorded for Steve's review:
 *   - verdicts use the app's existing words: 'missed' (= his "failed", target
 *     not achieved), 'hit', 'exceeded' (= his "raised");
 *   - a set the user already classified (set_type other than 'normal') keeps
 *     its own type and gets no auto verdict — user input overrides;
 *   - exercises tagged warm-up / cool-down are excluded (not performance sets);
 *   - nothing is highlighted mid-workout; this feeds the post-finish summary
 *     and, later, stats-center trends.
 * GET /api/v1/workouts/:workoutId/target-analysis
 */
const getTargetAnalysis = async (req, res) => {
  const user_id = req.user.userId;
  try {
    const wRes = await pool.query(
      `SELECT id, workout_date FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       WHERE w.id = $1 AND w.user_id = $2`,
      [req.params.workoutId, user_id]
    );
    if (wRes.rows.length === 0) return res.status(404).json({ error: 'Workout not found' });
    const workout = wRes.rows[0];

    const prefRes = await pool.query(`SELECT set_target_source FROM users WHERE id = $1`, [user_id]);
    const source = prefRes.rows[0]?.set_target_source || 'stored';
    if (source === 'off') return res.json({ target_source: 'off', exercises: [] });

    const exRes = await pool.query(
      `SELECT we.id, we.exercise_id, we.role,
              we.target_sets, we.target_reps_min, we.target_reps_max, we.target_weight, we.target_rpe,
              e.name AS exercise_name,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'set_number', ws.set_number,
                         'reps_completed', ws.reps_completed,
                         'weight_used', ws.weight_used,
                         'set_type', ws.set_type,
                         'rpe', ws.rpe)
                       ORDER BY ws.set_number, ws.id)
                FROM (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws
                WHERE ws.workout_exercise_id = we.id
              ), '[]'::json) AS logged_sets
       FROM workout_exercises we
       JOIN exercises e ON e.id = we.exercise_id
       WHERE we.workout_id = $1
       ORDER BY we.order_index, we.id`,
      [workout.id]
    );

    const out = [];
    for (const ex of exRes.rows) {
      // Warm-up / cool-down slots are not judged against a target.
      if (ex.role === 'warmup' || ex.role === 'cooldown') continue;

      let target = null;
      let prevSets = null;
      if (source === 'stored') {
        if (ex.target_sets != null || ex.target_reps_min != null || ex.target_reps_max != null || ex.target_weight != null || ex.target_rpe != null) {
          target = {
            target_sets: ex.target_sets,
            target_reps_min: ex.target_reps_min,
            target_reps_max: ex.target_reps_max,
            target_weight: ex.target_weight != null ? parseFloat(ex.target_weight) : null,
            // Phase 4-3 follow-on: RPE target (migration 035) rides along so
            // the post-finish line can show "… @ RPE 8".
            target_rpe: ex.target_rpe ?? null,
          };
        }
      } else {
        // 'previous': the last completed session (before this one) holding the exercise.
        const prevW = await pool.query(
          `SELECT w2.id FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w2
           WHERE w2.user_id = $1 AND w2.status = 'completed' AND w2.id <> $2
             AND w2.workout_date <= $3
             AND EXISTS (SELECT 1 FROM workout_exercises we2
                         WHERE we2.workout_id = w2.id AND we2.exercise_id = $4)
           ORDER BY w2.workout_date DESC, w2.start_time DESC
           LIMIT 1`,
          [user_id, workout.id, workout.workout_date, ex.exercise_id]
        );
        if (prevW.rows.length > 0) {
          const prevRes = await pool.query(
            `SELECT ws.set_number, ws.reps_completed, ws.weight_used
             FROM workout_exercises we2
             JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON ws.workout_exercise_id = we2.id
             WHERE we2.workout_id = $1 AND we2.exercise_id = $2
             ORDER BY ws.set_number`,
            [prevW.rows[0].id, ex.exercise_id]
          );
          prevSets = prevRes.rows.map(r => ({ set_number: r.set_number, reps: r.reps_completed, weight: parseFloat(r.weight_used) }));
          if (prevSets.length > 0) target = { target_sets: prevSets.length, sets: prevSets };
        }
      }

      const sets = [];
      const summary = { logged: 0, target_sets: target?.target_sets ?? null, hit: 0, missed: 0, exceeded: 0, unlogged: 0 };
      for (const st of ex.logged_sets) {
        let status = null;
        // User-classified sets (warm-up, drop, failure, ...) keep their type.
        if (st.set_type === 'normal' && target) {
          if (source === 'stored') {
            const reps = st.reps_completed;
            const weight = parseFloat(st.weight_used);
            const judge = judgeRepsVs(reps, ex.target_reps_min, ex.target_reps_max);
            if (judge === 'missed' || (target.target_weight != null && weight < target.target_weight)) status = 'missed';
            else if (judge === 'exceeded') status = 'exceeded';
            else if (judge === 'hit' || (judge === null && target.target_weight != null && weight >= target.target_weight)) status = 'hit';
          } else {
            // 'previous': compare with the same-index set of the last session.
            const ref = prevSets[st.set_number - 1];
            if (ref) {
              status = st.reps_completed < ref.reps ? 'missed'
                : st.reps_completed > ref.reps ? 'exceeded'
                : 'hit';
            }
          }
        }
        if (status) {
          summary.logged += 1;
          summary[status] += 1;
        }
        sets.push({ set_number: st.set_number, reps_completed: st.reps_completed, weight_used: parseFloat(st.weight_used), set_type: st.set_type, status });
      }
      if (summary.target_sets != null) {
        summary.unlogged = Math.max(0, summary.target_sets - summary.logged);
      }
      // Phase 4-3 follow-on: mean RPE across the logged sets that carried one
      // (normal or user-classified — it's descriptive, not judged). Null when
      // nothing was rated, so the post-finish line stays neutral.
      const rpes = ex.logged_sets.map(st => st.rpe).filter(r => r != null);
      summary.rpe_avg = rpes.length
        ? Math.round((rpes.reduce((a, r) => a + Number(r), 0) / rpes.length) * 10) / 10
        : null;
      out.push({
        workout_exercise_id: ex.id,
        exercise_id: ex.exercise_id,
        exercise_name: ex.exercise_name,
        role: ex.role,
        target,
        sets,
        summary,
      });
    }

    res.json({ target_source: source, exercises: out });
  } catch (error) {
    console.error('Target analysis error:', error);
    res.status(500).json({ error: 'Failed to analyse sets' });
  }
};

const updateExerciseNotes = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const { notes } = req.body;
  const user_id = req.user.userId;

  try {
    const workoutCheck = await pool.query(
      `SELECT id FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );

    if (workoutCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }

    // Frontend sends complete notes string (including set numbers)
    // Just store it as-is
    const result = await pool.query(
      `UPDATE workout_exercises 
       SET exercise_notes = $1 
       WHERE id = $2 AND workout_id = $3
       RETURNING *`,
      [notes, exerciseId, workoutId]
    );
    if (result.rows[0]) {   // Phase 1A-2 note tags (set lines and general lines)
      await retagSafely(pool, { userId: user_id, workoutId: result.rows[0].workout_id, sourceType: 'exercise', sourceId: result.rows[0].id, text: notes });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Update notes error:', error);
    res.status(500).json({ error: 'Failed to update notes' });
  }
};


// GET /api/v1/workouts/history
const getCombinedHistory = async (req, res) => {
  const user_id = req.user.userId;
  const { limit = 50, offset = 0, programId } = req.query;
  const isAllPrograms = programId === 'all';
  const pid = (!isAllPrograms && programId) ? parseInt(programId) : null;
  try {
    // History lists every status (cancelled / in progress are tagged in the
    // UI); totals elsewhere count completed only.
    await sweepStaleWorkouts(pool, user_id);
    const strengthResult = await pool.query(
      `SELECT
        w.id,
        COALESCE(w.workout_type, 'strength') AS type,
        to_char(w.workout_date, 'YYYY-MM-DD') AS date,
        w.start_time, w.end_time,
        ${durationSql('w')} AS duration_seconds,
        COALESCE(w.workout_title, wr.name, 'Open Session') AS title,
        COUNT(DISTINCT we.id) AS exercise_count,
        w.overall_notes, w.status,
        ${activitySql('w')} AS has_activity,
        w.session_rating, w.session_notes,
        'workout' AS source
       FROM workouts w
       LEFT JOIN workout_routines wr ON w.routine_id = wr.id
       LEFT JOIN workout_exercises we ON w.id = we.workout_id
       WHERE w.deleted_at IS NULL AND w.user_id = $1 ${pid ? 'AND w.program_id = $2' : isAllPrograms ? 'AND w.program_id IS NOT NULL' : ''}
       GROUP BY w.id, wr.name
       ORDER BY w.workout_date DESC, w.start_time DESC`,
      pid ? [user_id, pid] : [user_id]
    );
    // cardio_sessions has no program_id — a program-scoped history (single or 'all') can never include it
    const cardioResult = (pid || isAllPrograms)
      ? { rows: [] }
      : await pool.query(
      `SELECT
        id, 'cardio' AS type, to_char(session_date, 'YYYY-MM-DD') AS date,
        start_time, end_time, duration_seconds,
        cardio_type AS title, distance, distance_unit,
        calories_burned, avg_heart_rate,
        pre_session_notes, mid_session_notes, post_session_notes,
        status, session_rating, session_notes,
        (COALESCE(duration_seconds, 0) > 0 OR COALESCE(distance, 0) > 0) AS has_activity,
        'cardio_session' AS source
       FROM cardio_sessions
       WHERE user_id = $1
       ORDER BY session_date DESC, start_time DESC`,
      [user_id]
    );
    const combined = [
      ...strengthResult.rows,
      ...cardioResult.rows,
    ].sort((a, b) => {
      const da = new Date(a.start_time || a.date);
      const db = new Date(b.start_time || b.date);
      return db - da;
    });
    res.json({
      total: combined.length,
      entries: combined.slice(parseInt(offset), parseInt(offset) + parseInt(limit)),
    });
  } catch (err) {
    console.error('Combined history error:', err);
    res.status(500).json({ error: 'Failed to fetch workout history' });
  }
};

// GET /api/v1/workouts/history/:id  (strength workout detail)
const getWorkoutDetail = async (req, res) => {
  const { id } = req.params;
  const user_id = req.user.userId;
  try {
    const workoutResult = await pool.query(
      `SELECT w.*, COALESCE(w.workout_title, wr.name, 'Open Session') AS routine_name,
              ${durationSql('w')} AS duration_seconds
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       LEFT JOIN workout_routines wr ON w.routine_id = wr.id
       WHERE w.id = $1 AND w.user_id = $2`,
      [id, user_id]
    );
    if (workoutResult.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }
    const exercisesResult = await pool.query(
      `SELECT
        we.id, we.exercise_id, we.order_index, we.exercise_notes,
        we.target_sets, we.target_reps_min, we.target_reps_max, we.target_weight, we.target_rpe,
        e.name AS exercise_name, e.category,
        json_agg(
          json_build_object(
            'set_number', ws.set_number,
            'reps', ws.reps_completed,
            'weight', ws.weight_used,
            'rpe', ws.rpe,
            'set_type', ws.set_type
          ) ORDER BY ws.set_number
        ) FILTER (WHERE ws.id IS NOT NULL) AS sets
       FROM workout_exercises we
       JOIN exercises e ON we.exercise_id = e.id
       LEFT JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
       WHERE we.workout_id = $1
       GROUP BY we.id, we.exercise_id, we.order_index, we.exercise_notes, e.name, e.category
       ORDER BY we.order_index`,
      [id]
    );
    // Cardio segments (Phase 0B-2), for any workout that has them: Quick
    // Cardio, or a cardio exercise inside an Open / routine workout. Added
    // data only: each exercise gains `segments` (empty when none) and the
    // response gains `cardio_segments` (every segment, in exercise order).
    const segmentsResult = await pool.query(
      `SELECT wcs.id, wcs.workout_exercise_id, we.exercise_id, e.name AS exercise_name,
              wcs.segment_number, wcs.segment_label, wcs.duration_seconds,
              wcs.distance, wcs.distance_unit, wcs.pace, wcs.pace_unit, wcs.reps
       FROM (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) wcs
       JOIN workout_exercises we ON we.id = wcs.workout_exercise_id
       JOIN exercises e ON e.id = we.exercise_id
       WHERE wcs.workout_id = $1
       ORDER BY we.order_index, wcs.segment_number, wcs.id`,
      [id]
    );
    const cardioSegments = segmentsResult.rows.map(r => ({
      ...r,
      distance: r.distance == null ? null : Number(r.distance),
      pace: r.pace == null ? null : Number(r.pace),
    }));
    const exercisesWithSegments = exercisesResult.rows.map(ex => ({
      ...ex,
      segments: cardioSegments.filter(sg => sg.workout_exercise_id === ex.id),
    }));
    const history = await sessionHistory(pool, id, user_id);
    const canReopen = workoutResult.rows[0].status === 'cancelled'
      && await reopenEligibility(pool, user_id, id);
    res.json({
      ...workoutResult.rows[0],
      exercises: exercisesWithSegments,
      cardio_segments: cardioSegments,
      circuits: await loadCircuits(pool, { workoutId: workoutResult.rows[0].id }),   // Phase 1A-1
      ...history,
      can_reopen: canReopen,
    });
  } catch (err) {
    console.error('Workout detail error:', err);
    res.status(500).json({ error: 'Failed to fetch workout detail' });
  }
};

// POST /api/v1/workouts/start-free  (open session / quick cardio)
const startFreeLift = async (req, res) => {
  const { workout_date, workout_title, workout_type = 'open' } = req.body;
  // Quick cardio's pre-session note, saved with the row so it is in this
  // first response (it used to be a separate PUT after the start).
  const overallNotes = typeof req.body.overall_notes === 'string' && req.body.overall_notes.trim()
    ? req.body.overall_notes : null;
  const user_id = req.user.userId;
  if (!workout_date) {
    return res.status(400).json({ error: 'workout_date required' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO workouts (user_id, workout_date, routine_id, start_time, workout_title, workout_type, status, overall_notes)
       VALUES ($1, $2, NULL, $3, $4, $5, 'in_progress', $6) RETURNING *`,
      [user_id, workout_date, new Date().toISOString(), workout_title || null, workout_type, overallNotes]
    );
    await recordSessionEvent(client, result.rows[0].id, 'started');
    if (overallNotes) {   // Phase 1A-2 note tags
      await retagSafely(client, { userId: user_id, workoutId: result.rows[0].id, sourceType: 'workout_overall', sourceId: result.rows[0].id, text: overallNotes });
    }
    await client.query('COMMIT');
    res.status(201).json({
      workout: result.rows[0],
      routine_name: workout_title || 'Open Session',
      exercises: [],
      last_workout_date: null,
      previous_overall_notes: null,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Start workout error:', err);
    res.status(500).json({ error: 'Failed to start workout' });
  } finally {
    client.release();
  }
};

// POST /api/v1/workouts/:workoutId/exercises/:exerciseId/cardio-segments
const logCardioSegment = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const user_id = req.user.userId;
  const {
    segment_number, segment_label,
    duration_seconds, distance, distance_unit,
    pace, pace_unit, pace_overridden,
    reps, avg_speed, max_speed, notes,
  } = req.body;

  try {
    const workoutCheck = await pool.query(
      `SELECT id, status FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );
    if (workoutCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }
    if (workoutCheck.rows[0].status !== 'in_progress') {
      return res.status(409).json({ error: WORKOUT_CLOSED_MESSAGE, status: workoutCheck.rows[0].status });
    }

    const result = await pool.query(
      `INSERT INTO workout_cardio_segments (
        workout_exercise_id, workout_id, segment_number, segment_label,
        duration_seconds, distance, distance_unit,
        pace, pace_unit, pace_overridden, reps,
        avg_speed, max_speed, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [
        exerciseId, workoutId, segment_number, segment_label || 'Segment',
        duration_seconds || null, distance || null, distance_unit || null,
        pace || null, pace_unit || null, pace_overridden || false,
        reps || null, avg_speed || null, max_speed || null, notes || null,
      ]
    );
    if (notes) {   // Phase 1A-2 note tags
      await retagSafely(pool, { userId: user_id, workoutId: result.rows[0].workout_id, sourceType: 'segment', sourceId: result.rows[0].id, text: notes });
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Log cardio segment error:', error);
    res.status(500).json({ error: 'Failed to log cardio segment' });
  }
};

// GET /api/v1/workouts/:workoutId/exercises/:exerciseId/cardio-segments
const getCardioSegments = async (req, res) => {
  const { workoutId, exerciseId } = req.params;
  const user_id = req.user.userId;

  try {
    const workoutCheck = await pool.query(
      `SELECT id FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [workoutId, user_id]
    );
    if (workoutCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Workout not found' });
    }

    const result = await pool.query(
      `SELECT * FROM workout_cardio_segments
       WHERE deleted_at IS NULL AND workout_exercise_id = $1 AND workout_id = $2
       ORDER BY segment_number`,
      [exerciseId, workoutId]
    );

    res.json({ segments: result.rows });
  } catch (error) {
    console.error('Get cardio segments error:', error);
    res.status(500).json({ error: 'Failed to fetch cardio segments' });
  }
};

// PUT /api/v1/workouts/:workoutId/type
// Called when exercises are added/removed to keep workout_type accurate
const updateWorkoutType = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;
  try {
    // Determine type from current exercise categories
    const result = await pool.query(
      `SELECT DISTINCT e.category
       FROM workout_exercises we
       JOIN exercises e ON we.exercise_id = e.id
       WHERE we.workout_id = $1`,
      [workoutId]
    );
    const categories = result.rows.map(r => r.category);
    const hasStrength = categories.some(c => c !== 'Cardio');
    const hasCardio = categories.some(c => c === 'Cardio');
    let workout_type = 'open';
    if (hasStrength && hasCardio) workout_type = 'mixed';
    else if (hasCardio) workout_type = 'cardio';
    else if (hasStrength) workout_type = 'strength';

    await pool.query(
      `UPDATE workouts SET workout_type = $1 WHERE id = $2 AND user_id = $3`,
      [workout_type, workoutId, user_id]
    );
    res.json({ workout_type });
  } catch (err) {
    console.error('Update workout type error:', err);
    res.status(500).json({ error: 'Failed to update workout type' });
  }
};

/**
 * Notes from the most recent completed workout that included this exercise.
 * GET /api/v1/workouts/previous-notes?exerciseId=123[&scope=all|program|non_program][&programId=9]
 *
 * scope defaults to the user's previous_notes_scope preference. 'program'
 * needs a programId: an explicit request without one is a 400, but when the
 * scope only came from the preference (e.g. a standalone workout for a user who
 * prefers program notes) it falls back to 'all'. The applied scope is echoed
 * back so the client can show it.
 */
const NOTE_SCOPES = new Set(['all', 'program', 'non_program']);

const getPreviousExerciseNotes = async (req, res) => {
  const user_id = req.user.userId;
  const exerciseId = parseInt(req.query.exerciseId, 10);
  const programId = parseInt(req.query.programId, 10) || null;
  // The workout being logged right now, which must not be its own "previous".
  const currentWorkoutId = parseInt(req.query.workoutId, 10) || null;

  if (!exerciseId) {
    return res.status(400).json({ error: 'exerciseId required' });
  }

  let scope = req.query.scope;
  const explicitScope = scope !== undefined;
  if (explicitScope && !NOTE_SCOPES.has(scope)) {
    return res.status(400).json({ error: 'scope must be all, program or non_program' });
  }

  try {
    if (!explicitScope) {
      const pref = await pool.query('SELECT previous_notes_scope FROM users WHERE id = $1', [user_id]);
      scope = pref.rows[0]?.previous_notes_scope || 'all';
    }
    if (scope === 'program' && !programId) {
      if (explicitScope) return res.status(400).json({ error: 'programId required when scope=program' });
      scope = 'all';
    }

    const params = [user_id, exerciseId, currentWorkoutId];
    let scopeSql = '';
    if (scope === 'program') {
      params.push(programId);
      scopeSql = `AND w.program_id = $${params.length}`;
    } else if (scope === 'non_program') {
      scopeSql = 'AND w.program_id IS NULL';
    }

    // exercise_notes only — workouts.overall_notes is session-level and is
    // served to the client separately (previous_overall_notes on workout start).
    // workout_date goes out as a bare YYYY-MM-DD string: pg would otherwise turn
    // the DATE into a JS Date and serialise it as a UTC timestamp.
    const result = await pool.query(
      `SELECT w.id AS workout_id,
              to_char(w.workout_date, 'YYYY-MM-DD') AS workout_date,
              w.workout_title,
              w.status,
              we.exercise_notes
       FROM workout_exercises we
       JOIN (SELECT * FROM workouts WHERE deleted_at IS NULL) w ON w.id = we.workout_id
       WHERE w.user_id = $1
         AND we.exercise_id = $2
         -- Any prior session containing the exercise, cancelled ones included
         -- (Phase 0A-1); only the workout currently being logged is skipped.
         AND w.id IS DISTINCT FROM $3::integer
         -- ...except a cancelled session with nothing for this exercise: no
         -- set logged and no note (Phase 0A-2). It would hide older notes.
         AND NOT (
           w.status = 'cancelled'
           AND NULLIF(BTRIM(COALESCE(we.exercise_notes, '')), '') IS NULL
           AND NOT EXISTS (SELECT 1 FROM (SELECT * FROM workout_sets WHERE deleted_at IS NULL) pn_ws WHERE pn_ws.workout_exercise_id = we.id)
         )
         ${scopeSql}
       ORDER BY w.workout_date DESC, w.id DESC
       LIMIT 1`,
      params
    );

    if (result.rows.length === 0) {
      return res.json({ workout_id: null, workout_date: null, exercise_notes: null, status: null, scope });
    }

    res.json({ ...result.rows[0], scope });
  } catch (error) {
    console.error('Get previous exercise notes error:', error);
    res.status(500).json({ error: 'Failed to get previous notes' });
  }
};

// ============================================================================
// Session recovery (Phase 0A-2)
// ============================================================================

/**
 * Close the pause still open on a workout, if any: add its length to
 * total_paused_seconds, clear paused_at and write a `resumed` event. `db`
 * must be the caller's transaction client. Returns the seconds added.
 */
async function closeOpenPause(db, workoutId, reason = null) {
  const result = await db.query(
    `WITH p AS (
       SELECT w.id, ${openPauseSecondsSql('w')} AS secs
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w WHERE w.id = $1 AND w.paused_at IS NOT NULL
     )
     UPDATE workouts w
     SET total_paused_seconds = COALESCE(w.total_paused_seconds, 0) + p.secs,
         paused_at = NULL
     FROM p WHERE w.id = p.id
     RETURNING p.secs`,
    [workoutId]
  );
  if (result.rows.length === 0) return 0;
  const secs = result.rows[0].secs;
  await recordSessionEvent(db, workoutId, 'resumed',
    reason ? { paused_seconds: secs, reason } : { paused_seconds: secs });
  return secs;
}

const num = v => (v == null ? v : Number(v));

/**
 * The active-workout payload, in the shape the start endpoints return
 * (routine / program / start-free), so the client can hand it straight to
 * setActiveWorkout. Adds what a start never has: logged_sets and
 * cardio_segments per exercise, in workout order.
 */
async function buildActivePayload(db, workoutId) {
  const wRes = await db.query(
    `SELECT w.*, wr.name AS routine_name_join, p.name AS program_name
     FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
     LEFT JOIN workout_routines wr ON wr.id = w.routine_id
     LEFT JOIN programs p ON p.id = w.program_id
     WHERE w.id = $1`,
    [workoutId]
  );
  if (wRes.rows.length === 0) return null;
  const { routine_name_join, program_name, ...workout } = wRes.rows[0];

  const exRes = await db.query(
    `SELECT we.*,
            e.name AS exercise_name, e.category, e.subcategory, e.equipment_type,
            e.video_url_male, e.video_url_female,
            re.id AS re_id, re.superset_group, re.cooldown_seconds, re.notes AS re_notes,
            re.overload_strategy, re.overload_increment, re.overload_schedule, re.overload_week_targets,
            re.tempo_eccentric, re.tempo_pause, re.tempo_concentric,
            re.target_rpe AS re_target_rpe, re.micro_overload AS re_micro_overload,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'id', ws.id, 'set_number', ws.set_number,
                       'reps_completed', ws.reps_completed, 'weight_used', ws.weight_used,
                       'rpe', ws.rpe, 'set_type', ws.set_type)
                     ORDER BY ws.set_number, ws.id)
              FROM (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws WHERE ws.workout_exercise_id = we.id
            ), '[]'::json) AS logged_sets,
            COALESCE((
              SELECT json_agg(wcs.* ORDER BY wcs.segment_number, wcs.id)
              FROM (SELECT * FROM workout_cardio_segments WHERE deleted_at IS NULL) wcs WHERE wcs.workout_exercise_id = we.id
            ), '[]'::json) AS cardio_segments
     FROM workout_exercises we
     JOIN (SELECT * FROM workouts WHERE deleted_at IS NULL) w ON w.id = we.workout_id
     JOIN exercises e ON e.id = we.exercise_id
     LEFT JOIN LATERAL (
       SELECT r.* FROM routine_exercises r
       WHERE r.routine_id = w.routine_id AND r.exercise_id = we.exercise_id
       ORDER BY (r.order_index = we.order_index) DESC, r.order_index
       LIMIT 1
     ) re ON TRUE
     WHERE we.workout_id = $1
     ORDER BY we.order_index, we.id`,
    [workoutId]
  );

  // "Last time": the same rule as the start endpoints (last completed session
  // of this routine on or before this workout's date).
  let last = null;
  if (workout.routine_id) {
    const lastRes = await db.query(
      `SELECT w.id, w.workout_date, w.overall_notes FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w
       WHERE w.user_id = $1 AND w.routine_id = $2 AND w.workout_date <= $3
         AND w.status = 'completed' AND w.id <> $4
       ORDER BY w.workout_date DESC, w.start_time DESC LIMIT 1`,
      [workout.user_id, workout.routine_id, workout.workout_date, workout.id]
    );
    if (lastRes.rows.length > 0) {
      const lw = lastRes.rows[0];
      const lastEx = await db.query(
        `SELECT we.exercise_id, we.exercise_notes,
                json_agg(json_build_object('set_number', ws.set_number, 'reps', ws.reps_completed,
                                           'weight', ws.weight_used, 'rpe', ws.rpe) ORDER BY ws.set_number) AS sets_completed
         FROM workout_exercises we
         JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
         WHERE we.workout_id = $1
         GROUP BY we.id, we.exercise_id, we.exercise_notes`,
        [lw.id]
      );
      last = { workout_date: lw.workout_date, overall_notes: lw.overall_notes, exercises: lastEx.rows };
    }
  }

  const exercises = exRes.rows.map(row => {
    const {
      re_id, superset_group, cooldown_seconds, re_notes,
      overload_strategy, overload_increment, overload_schedule, overload_week_targets,
      tempo_eccentric, tempo_pause, tempo_concentric, re_target_rpe, re_micro_overload,
      logged_sets, cardio_segments, ...we
    } = row;
    const fromRoutine = re_id != null;
    return {
      ...we,
      target_weight: num(we.target_weight),
      template: {
        target_sets: we.target_sets,
        target_reps_min: we.target_reps_min,
        target_reps_max: we.target_reps_max,
        target_weight: num(we.target_weight),
        superset_group: fromRoutine ? superset_group : null,
        cooldown_seconds: fromRoutine ? cooldown_seconds : null,
        notes: fromRoutine ? re_notes : null,
        overload_strategy: fromRoutine ? overload_strategy : null,
        overload_increment: fromRoutine ? overload_increment : null,
        overload_schedule: fromRoutine ? overload_schedule : null,
        overload_week_targets: fromRoutine ? overload_week_targets : null,
        tempo_eccentric: fromRoutine ? tempo_eccentric : null,
        tempo_pause: fromRoutine ? tempo_pause : null,
        tempo_concentric: fromRoutine ? tempo_concentric : null,
        target_rpe: we.target_rpe ?? (fromRoutine ? re_target_rpe : null),
        micro_overload: fromRoutine ? re_micro_overload : null,
        goal_duration_seconds: we.goal_duration_seconds,
        goal_distance: num(we.goal_distance),
        goal_distance_unit: we.goal_distance_unit,
        goal_pace: num(we.goal_pace),
        goal_pace_unit: we.goal_pace_unit,
        goal_laps: we.goal_laps,
        goal_lap_distance: num(we.goal_lap_distance),
      },
      last_performance: last?.exercises.find(le => le.exercise_id === we.exercise_id) || null,
      // Added during the session (not from the routine). The quick-cardio
      // exercise of a standalone cardio session is part of its setup.
      is_ad_hoc: workout.routine_id ? !fromRoutine : workout.workout_type !== 'cardio',
      logged_sets: (logged_sets || []).map(st => ({ ...st, weight_used: num(st.weight_used) })),
      cardio_segments: cardio_segments || [],
    };
  });

  return {
    workout,
    routine_name: routine_name_join || workout.workout_title || 'Open Session',
    program_name: program_name || null,
    program_id: workout.program_id || null,
    program_routine_id: workout.program_routine_id || null,
    exercises,
    circuits: await loadCircuits(db, { workoutId: workout.id }),   // Phase 1A-1
    last_workout_date: last?.workout_date || null,
    previous_overall_notes: last?.overall_notes || null,
  };
}

/**
 * GET /api/v1/workouts/active
 * The user's newest in_progress workout (after the stale sweep) as an
 * active-workout payload, or { workout: null }.
 */
const getActiveWorkout = async (req, res) => {
  const user_id = req.user.userId;
  try {
    await sweepStaleWorkouts(pool, user_id);
    const rows = await listAttentionWorkouts(pool, user_id, { status: 'in_progress' });
    if (rows.length === 0) return res.json({ workout: null });
    const payload = await buildActivePayload(pool, rows[0].id);
    res.json(payload || { workout: null });
  } catch (err) {
    console.error('Get active workout error:', err);
    res.status(500).json({ error: 'Failed to load the active workout' });
  }
};

/**
 * GET /api/v1/workouts/attention
 * In-progress workouts plus cancelled ones still inside the user's
 * workout_age_limit_hours (data for the later reminder UI).
 */
const getAttentionWorkouts = async (req, res) => {
  const user_id = req.user.userId;
  try {
    await sweepStaleWorkouts(pool, user_id);
    const rows = await listAttentionWorkouts(pool, user_id);
    res.json({
      workouts: rows.map(r => ({
        id: r.id,
        title: r.title,
        status: r.status,
        workout_type: r.workout_type,
        start_time: r.start_time,
        last_activity_at: r.last_activity_at,
        paused: r.paused,
        paused_at: r.paused_at,
        set_count: r.set_count,
        cancelled_at: r.cancelled_at,
      })),
    });
  } catch (err) {
    console.error('Get attention workouts error:', err);
    res.status(500).json({ error: 'Failed to load workouts' });
  }
};

const NOT_IN_PROGRESS = 'This workout is not in progress.';

/**
 * PUT /api/v1/workouts/:workoutId/pause   and   /resume
 * Server-side pause. Both are idempotent: pausing a paused workout or
 * resuming a running one changes nothing and returns the current row.
 */
const pauseWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT * FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [workoutId, user_id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    const w = existing.rows[0];
    if (w.status !== 'in_progress') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: NOT_IN_PROGRESS, workout: w });
    }
    if (w.paused_at) {
      await client.query('ROLLBACK');
      return res.json(w);
    }
    const result = await client.query(
      `UPDATE workouts SET paused_at = NOW() WHERE id = $1 RETURNING *`,
      [workoutId]
    );
    await recordSessionEvent(client, workoutId, 'paused');
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Pause workout error:', err);
    res.status(500).json({ error: 'Failed to pause workout' });
  } finally {
    client.release();
  }
};

const resumeWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT * FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [workoutId, user_id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    const w = existing.rows[0];
    if (w.status !== 'in_progress') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: NOT_IN_PROGRESS, workout: w });
    }
    if (!w.paused_at) {
      await client.query('ROLLBACK');
      return res.json(w);
    }
    await closeOpenPause(client, workoutId);
    const result = await client.query(`SELECT * FROM workouts WHERE id = $1`, [workoutId]);
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Resume workout error:', err);
    res.status(500).json({ error: 'Failed to resume workout' });
  } finally {
    client.release();
  }
};

const CURRENT_WORKOUT_OPEN = 'Finish or cancel your current workout first.';

/**
 * Can this cancelled workout be reopened by its owner right now? Same rule
 * for PUT /reopen and the detail page's can_reopen.
 */
async function reopenEligibility(db, userId, workoutId) {
  const rows = await listAttentionWorkouts(db, userId, { workoutId, status: 'cancelled' });
  return rows.length > 0;
}

/**
 * PUT /api/v1/workouts/:workoutId/reopen
 * Resume a cancelled workout: back to in_progress, with the cancel→reopen
 * gap added to total_paused_seconds so duration excludes it.
 */
const reopenWorkout = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One reopen at a time per user, so two can't both pass the
    // "no other workout in progress" check.
    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [user_id]);
    await sweepStaleWorkouts(client, user_id);

    const existing = await client.query(
      `SELECT * FROM workouts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [workoutId, user_id]
    );
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout not found' });
    }
    if (existing.rows[0].status !== 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Only a cancelled workout can be resumed.' });
    }
    if (!(await reopenEligibility(client, user_id, workoutId))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This workout is too old to resume.' });
    }
    const other = await client.query(
      `SELECT id FROM workouts WHERE user_id = $1 AND status = 'in_progress' AND id <> $2 LIMIT 1`,
      [user_id, workoutId]
    );
    if (other.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: CURRENT_WORKOUT_OPEN, active_workout_id: other.rows[0].id });
    }

    const gapRes = await client.query(
      `SELECT GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - ${cancelTimeSql('w')}))))::INTEGER AS gap
       FROM (SELECT * FROM workouts WHERE deleted_at IS NULL) w WHERE w.id = $1`,
      [workoutId]
    );
    const gap = gapRes.rows[0].gap;
    await client.query(
      `UPDATE workouts
       SET status = 'in_progress', end_time = NULL, paused_at = NULL,
           total_paused_seconds = COALESCE(total_paused_seconds, 0) + $2
       WHERE id = $1`,
      [workoutId, gap]
    );
    await recordSessionEvent(client, workoutId, 'reopened', { gap_seconds: gap });
    const payload = await buildActivePayload(client, workoutId);
    await client.query('COMMIT');
    res.json(payload);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Reopen workout error:', err);
    res.status(500).json({ error: 'Failed to resume workout' });
  } finally {
    client.release();
  }
};

/**
 * PUT /api/v1/workouts/:workoutId/exercises/order
 * Body: { order: [workout_exercise_id, ...] } — the full new order.
 * order_index becomes 1..n in that order.
 */
const reorderWorkoutExercises = async (req, res) => {
  const { workoutId } = req.params;
  const user_id = req.user.userId;
  const order = req.body?.order;
  if (!Array.isArray(order) || order.length === 0 || !order.every(id => Number.isInteger(id) && id > 0)
      || new Set(order).size !== order.length) {
    return res.status(400).json({ error: 'order must be a list of workout exercise ids' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const check = await client.query(
      `SELECT we.id FROM workout_exercises we
       JOIN (SELECT * FROM workouts WHERE deleted_at IS NULL) w ON w.id = we.workout_id
       WHERE we.workout_id = $1 AND w.user_id = $2`,
      [workoutId, user_id]
    );
    const ids = new Set(check.rows.map(r => r.id));
    if (ids.size === 0 || ids.size !== order.length || !order.every(id => ids.has(id))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'order must list every exercise in this workout exactly once' });
    }
    await client.query(
      `UPDATE workout_exercises we SET order_index = o.pos
       FROM unnest($2::int[]) WITH ORDINALITY AS o(id, pos)
       WHERE we.id = o.id AND we.workout_id = $1`,
      [workoutId, order]
    );
    await client.query('COMMIT');
    res.json({ order });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Reorder workout exercises error:', err);
    res.status(500).json({ error: 'Failed to save exercise order' });
  } finally {
    client.release();
  }
};

/**
 * Session history for the detail page: every event in order, and each pause
 * (paused → the next resumed, or the cancel/finish that ended it) at or above
 * the owner's pause_note_minutes.
 */
async function sessionHistory(db, workoutId, userId) {
  const evRes = await db.query(
    `SELECT id, event_type, occurred_at, metadata
     FROM workout_session_events WHERE workout_id = $1
     ORDER BY occurred_at, id`,
    [workoutId]
  );
  const thRes = await db.query(`SELECT pause_note_minutes FROM users WHERE id = $1`, [userId]);
  const thresholdSeconds = (thRes.rows[0]?.pause_note_minutes ?? 15) * 60;
  const events = evRes.rows;
  const longPauses = [];
  let open = null;
  for (const ev of events) {
    if (ev.event_type === 'paused') {
      if (!open) open = ev;
    } else if (open && ['resumed', 'cancelled', 'auto_cancelled', 'finished'].includes(ev.event_type)) {
      const seconds = ev.event_type === 'resumed' && Number.isInteger(ev.metadata?.paused_seconds)
        ? ev.metadata.paused_seconds
        : Math.max(0, Math.floor((new Date(ev.occurred_at) - new Date(open.occurred_at)) / 1000));
      if (seconds >= thresholdSeconds) {
        longPauses.push({ started_at: open.occurred_at, ended_at: ev.occurred_at, seconds });
      }
      open = null;
    }
  }
  return { session_events: events, long_pauses: longPauses, pause_note_minutes: thresholdSeconds / 60 };
}

/**
 * Any logged-in user can flag a problem with an exercise entry.
 * POST /api/v1/workouts/exercises/:id/report
 */
const reportExercise = async (req, res) => {
  const user_id = req.user.userId;
  const exerciseId = parseInt(req.params.id, 10);
  const reportText = (req.body.report_text || '').trim();

  if (!exerciseId) return res.status(400).json({ error: 'Invalid exercise id' });
  if (!reportText) return res.status(400).json({ error: 'report_text required' });

  try {
    const exists = await pool.query('SELECT id FROM exercises WHERE id = $1', [exerciseId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'Exercise not found' });
    }

    const result = await pool.query(
      `INSERT INTO exercise_reports (exercise_id, user_id, report_text)
       VALUES ($1, $2, $3) RETURNING *`,
      [exerciseId, user_id, reportText]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Report exercise error:', error);
    res.status(500).json({ error: 'Failed to submit report' });
  }
};

/**
 * Resolve a typed exercise name to an exercise, creating a minimal record if
 * none matches. Used when attaching an exercise to a timer block.
 * POST /api/v1/workouts/exercises/find-or-create  { name }
 *
 * Matching is case-insensitive on the trimmed name. exercises.name has no
 * unique constraint, so this looks up first rather than relying on
 * ON CONFLICT (which would never fire and would insert duplicates).
 */
const findOrCreateExercise = async (req, res) => {
  const name = cleanExerciseName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (name.length > 255) return res.status(400).json({ error: 'name is too long' });

  try {
    // Same rule as before Phase 1A-1, now shared with program create/update.
    const ex = await findOrCreateExerciseByName(pool, name, req.user.userId);
    res.status(ex.created ? 201 : 200).json(ex);
  } catch (error) {
    console.error('Find-or-create exercise error:', error);
    res.status(500).json({ error: 'Failed to resolve exercise' });
  }
};

// ── Exercise history for the trend squares (Phase 3-1 fix) ──
// GET /workouts/exercises/:id/history — the caller's most recent completed
// sessions containing this exercise, oldest first, for sparklines. Each
// session carries its logged sets (reps/weight) and date.
async function getExerciseHistory(req, res) {
  const exerciseId = parseInt(req.params.id, 10);
  if (!exerciseId) return res.status(400).json({ error: 'Invalid exercise id' });

  try {
    const result = await pool.query(
      `SELECT w.id AS workout_id, w.workout_date,
              json_agg(json_build_object('reps', ws.reps_completed, 'weight', ws.weight_used)
                       ORDER BY ws.set_number) AS sets
       FROM workout_exercises we
       JOIN (SELECT * FROM workouts WHERE deleted_at IS NULL) w ON we.workout_id = w.id
       JOIN (SELECT * FROM workout_sets WHERE deleted_at IS NULL) ws ON we.id = ws.workout_exercise_id
       WHERE w.user_id = $1 AND we.exercise_id = $2
         AND w.status = 'completed' AND ws.reps_completed IS NOT NULL
       GROUP BY w.id, w.workout_date
       ORDER BY w.workout_date DESC, w.id DESC
       LIMIT 8`,
      [req.user.userId, exerciseId]
    );
    // Oldest first so the sparkline reads left-to-right as time passes.
    res.json({ sessions: result.rows.reverse() });
  } catch (err) {
    console.error('getExerciseHistory error:', err);
    res.status(500).json({ error: 'Failed to load exercise history' });
  }
}

module.exports = {
  updateExerciseTargets,
  updateExerciseRole,
  getTargetAnalysis,
  updateWorkoutSet,
  searchExercises,
  getExerciseCredits,
  getExerciseById,
  getExerciseHistory,
  browseExercises,
  logWorkout,
  getWorkouts,
  logWorkoutSet,
  updateExerciseNotes,
  updateWorkoutNotes,
  finishWorkout,
  cancelWorkout,
  addExerciseToWorkout,
  deleteExerciseFromWorkout,
  getCombinedHistory,
  getWorkoutDetail,
  startFreeLift,
  logCardioSegment,
  getCardioSegments,
  updateWorkoutType,
  getPreviousExerciseNotes,
  reportExercise,
  findOrCreateExercise,
  getActiveWorkout,
  getAttentionWorkouts,
  pauseWorkout,
  resumeWorkout,
  reopenWorkout,
  reorderWorkoutExercises,
};
