const { pool } = require('../config/database');

const CARDIO_TYPES = [
  'Indoor Cycling', 'Outdoor Cycling', 'Treadmill', 'Outdoor Running',
  'Indoor Track', 'Walking', 'Hiking', 'Elliptical', 'Rowing Machine',
  'Swimming', 'Jump Rope', 'Stair Climber', 'HIIT', 'Sprints', 'Suicides',
];

const getCardioTypes = (req, res) => {
  res.json({ types: CARDIO_TYPES });
};

const startSession = async (req, res) => {
  const user_id = req.user.userId;
  const { cardio_type, goal_duration_seconds, goal_distance, goal_distance_unit, goal_speed, pre_session_notes } = req.body;
  if (!cardio_type) return res.status(400).json({ error: 'cardio_type is required' });
  if (!CARDIO_TYPES.includes(cardio_type)) return res.status(400).json({ error: 'Invalid cardio_type' });
  try {
    const result = await pool.query(
      `INSERT INTO cardio_sessions (
        user_id, session_date, cardio_type, start_time,
        goal_duration_seconds, goal_distance, goal_distance_unit, goal_speed,
        pre_session_notes, status
      ) VALUES ($1, CURRENT_DATE, $2, NOW(), $3, $4, $5, $6, $7, 'in_progress')
      RETURNING *`,
      [user_id, cardio_type, goal_duration_seconds || null, goal_distance || null,
       goal_distance_unit || 'mi', goal_speed || null, pre_session_notes || null]
    );
    res.status(201).json({ session: result.rows[0] });
  } catch (err) {
    console.error('Start cardio session error:', err);
    res.status(500).json({ error: 'Failed to start cardio session' });
  }
};

const updateNotes = async (req, res) => {
  const user_id = req.user.userId;
  const { id } = req.params;
  const { mid_session_notes } = req.body;
  try {
    const result = await pool.query(
      `UPDATE cardio_sessions SET mid_session_notes = $1 WHERE id = $2 AND user_id = $3 RETURNING id`,
      [mid_session_notes, id, user_id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ message: 'Notes updated' });
  } catch (err) {
    console.error('Update cardio notes error:', err);
    res.status(500).json({ error: 'Failed to update notes' });
  }
};

const finishSession = async (req, res) => {
  const user_id = req.user.userId;
  const { id } = req.params;
  const {
    duration_seconds, distance, distance_unit,
    avg_heart_rate, max_heart_rate, calories_burned,
    avg_speed, max_speed, elevation_gain,
    hr_zone_1_seconds, hr_zone_2_seconds, hr_zone_3_seconds,
    hr_zone_4_seconds, hr_zone_5_seconds, post_session_notes,
  } = req.body;
  try {
    const result = await pool.query(
      `UPDATE cardio_sessions SET
        end_time = NOW(), status = 'completed',
        duration_seconds = $1, distance = $2, distance_unit = $3,
        avg_heart_rate = $4, max_heart_rate = $5, calories_burned = $6,
        avg_speed = $7, max_speed = $8, elevation_gain = $9,
        hr_zone_1_seconds = $10, hr_zone_2_seconds = $11,
        hr_zone_3_seconds = $12, hr_zone_4_seconds = $13,
        hr_zone_5_seconds = $14, post_session_notes = $15
       WHERE id = $16 AND user_id = $17 RETURNING *`,
      [
        duration_seconds || null, distance || null, distance_unit || 'mi',
        avg_heart_rate || null, max_heart_rate || null, calories_burned || null,
        avg_speed || null, max_speed || null, elevation_gain || null,
        hr_zone_1_seconds || null, hr_zone_2_seconds || null,
        hr_zone_3_seconds || null, hr_zone_4_seconds || null,
        hr_zone_5_seconds || null, post_session_notes || null,
        id, user_id,
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ session: result.rows[0] });
  } catch (err) {
    console.error('Finish cardio session error:', err);
    res.status(500).json({ error: 'Failed to finish cardio session' });
  }
};

const cancelSession = async (req, res) => {
  const user_id = req.user.userId;
  const { id } = req.params;
  try {
    const result = await pool.query(
      `UPDATE cardio_sessions SET status = 'cancelled', end_time = NOW() WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, user_id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    res.json({ message: 'Session cancelled' });
  } catch (err) {
    console.error('Cancel cardio session error:', err);
    res.status(500).json({ error: 'Failed to cancel session' });
  }
};

const getHistory = async (req, res) => {
  const user_id = req.user.userId;
  const { limit = 20, offset = 0 } = req.query;
  try {
    const result = await pool.query(
      `SELECT * FROM cardio_sessions WHERE user_id = $1 AND status = 'completed'
       ORDER BY session_date DESC, created_at DESC LIMIT $2 OFFSET $3`,
      [user_id, limit, offset]
    );
    res.json({ sessions: result.rows });
  } catch (err) {
    console.error('Cardio history error:', err);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
};

// GET /api/v1/cardio/:id — full detail for a single cardio session
const getSessionById = async (req, res) => {
  const user_id = req.user.userId;
  const { id } = req.params;
  try {
    const result = await pool.query(
      `SELECT * FROM cardio_sessions WHERE id = $1 AND user_id = $2`,
      [id, user_id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Session not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Get cardio session error:', err);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
};

// GET /api/v1/cardio/suggested-target?cardio_type=Treadmill
// Phase 4-4: cardio target auto-calc. Averages the user's last five completed
// Quick Cardio sessions of that type (workouts with workout_type 'cardio',
// their segments summed per session). Returns null when there is no history.
const getSuggestedTarget = async (req, res) => {
  const user_id = req.user.userId;
  const cardioType = req.query.cardio_type;
  if (!cardioType) return res.status(400).json({ error: 'cardio_type is required' });
  try {
    const { rows } = await pool.query(
      `SELECT s.duration_seconds, s.distance, s.distance_unit
         FROM (
           SELECT w.id AS workout_id,
                  COALESCE(SUM(wcs.duration_seconds), 0) AS duration_seconds,
                  SUM(wcs.distance) FILTER (WHERE wcs.distance IS NOT NULL) AS distance,
                  (ARRAY_AGG(wcs.distance_unit) FILTER (WHERE wcs.distance IS NOT NULL AND wcs.distance_unit IS NOT NULL))[1] AS distance_unit
             FROM workouts w
             JOIN workout_exercises we ON we.workout_id = w.id
             JOIN exercises e ON e.id = we.exercise_id AND e.name = $2
             JOIN workout_cardio_segments wcs ON wcs.workout_exercise_id = we.id AND wcs.deleted_at IS NULL
            WHERE w.user_id = $1 AND w.workout_type = 'cardio' AND w.status = 'completed' AND w.deleted_at IS NULL
            GROUP BY w.id
            ORDER BY MAX(w.workout_date) DESC, w.id DESC
            LIMIT 5
         ) s`,
      [user_id, cardioType]
    );
    if (rows.length === 0) return res.json({ suggestion: null });

    const sessions = rows.length;
    const totalDuration = rows.reduce((a, r) => a + Number(r.duration_seconds || 0), 0);
    const durationMinutes = totalDuration > 0 ? Math.round(totalDuration / sessions / 60) : null;

    const withDist = rows.filter(r => r.distance != null && Number(r.distance) > 0);
    let distance = null; let distanceUnit = null; let paceSeconds = null;
    if (withDist.length > 0) {
      const totalDist = withDist.reduce((a, r) => a + Number(r.distance), 0);
      distance = Math.round((totalDist / withDist.length) * 100) / 100;
      distanceUnit = withDist[0].distance_unit || 'mi';
      const distDuration = withDist.reduce((a, r) => a + Number(r.duration_seconds || 0), 0);
      if (distDuration > 0) paceSeconds = Math.round(distDuration / totalDist);
    }
    const pace = paceSeconds != null
      ? `${Math.floor(paceSeconds / 60)}:${String(paceSeconds % 60).padStart(2, '0')}`
      : null;

    res.json({ suggestion: { sessions, duration_minutes: durationMinutes, distance, distance_unit: distanceUnit, pace_seconds: paceSeconds, pace } });
  } catch (err) {
    console.error('Suggested cardio target error:', err);
    res.status(500).json({ error: 'Failed to fetch suggested cardio target' });
  }
};

module.exports = { getCardioTypes, startSession, updateNotes, finishSession, cancelSession, getHistory, getSessionById, getSuggestedTarget };

