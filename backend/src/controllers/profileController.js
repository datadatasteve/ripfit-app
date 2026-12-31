// backend/src/controllers/profileController.js
const pool = require('../config/database');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { sendVerificationEmail } = require('../utils/emailService');
const { isValidTimezone, AGE_LIMIT_HOURS_OPTIONS, PAUSE_NOTE_MINUTES_OPTIONS } = require('../utils/workoutStatus');

// ── GET /users/me ──────────────────────────────────────────────────────────
// Returns the current user's profile. Never returns password_hash.
async function getProfile(req, res) {
  try {
    const result = await pool.query(
      `SELECT
         id, username, email, display_name, profile_picture,
         height_cm, weight_kg, date_of_birth, gender,
         units_weight, units_distance, theme_preference, goals,
         initials, email_verified, is_admin, workout_rating_prefs, created_at,
         reorder_mode, previous_notes_scope, tempo_visual_enabled, tempo_audio_enabled,
         timezone, workout_age_limit_hours, pause_note_minutes,
         log_set_button_position, tempo_countdown_beeps,
         tempo_click_track_enabled, tempo_track_with_timers,
         exercise_video_visible, exercise_video_demo,
         rest_default_seconds, drop_set_default_count, drop_set_default_reduction,
         set_target_source
       FROM users WHERE id = $1`,
      [req.user.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('getProfile error:', err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
}

// ── PUT /users/me ──────────────────────────────────────────────────────────
// Updates editable profile fields. Email change re-triggers verification.
async function updateProfile(req, res) {
  const {
    display_name, initials, height_cm, weight_kg, date_of_birth, gender,
    units_weight, units_distance, theme_preference, goals, email
  } = req.body;

  try {
    // If email is changing, check it isn't already taken and queue re-verification.
    let emailChanged = false;
    let newVerifyToken = null;

    if (email) {
      const current = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.userId]);
      if (current.rows[0].email !== email) {
        const taken = await pool.query('SELECT id FROM users WHERE email = $1 AND id != $2', [email, req.user.userId]);
        if (taken.rows.length > 0) {
          return res.status(409).json({ error: 'Email already in use' });
        }
        emailChanged = true;
        newVerifyToken = crypto.randomUUID();
      }
    }

    // Param order:
    // $1 display_name  $2 initials      $3 height_cm    $4 weight_kg
    // $5 date_of_birth $6 gender        $7 units_weight  $8 units_distance
    // $9 theme         $10 goals        $11 email        $12 verifyToken
    // $13 userId
    const result = await pool.query(
      `UPDATE users SET
         display_name       = COALESCE($1,        display_name),
         initials           = COALESCE($2::TEXT,  initials),
         height_cm          = COALESCE($3,        height_cm),
         weight_kg          = COALESCE($4,        weight_kg),
         date_of_birth      = COALESCE($5,        date_of_birth),
         gender             = COALESCE($6,        gender),
         units_weight       = COALESCE($7,        units_weight),
         units_distance     = COALESCE($8,        units_distance),
         theme_preference   = COALESCE($9,        theme_preference),
         goals              = COALESCE($10,       goals),
         email              = COALESCE($11,       email),
         email_verified     = CASE WHEN $11 IS NOT NULL AND $11 != email THEN FALSE ELSE email_verified END,
         email_verify_token = CASE WHEN $12::TEXT IS NOT NULL THEN $12::TEXT ELSE email_verify_token END,
         email_verify_sent_at = CASE WHEN $12::TEXT IS NOT NULL THEN NOW() ELSE email_verify_sent_at END
       WHERE id = $13
       RETURNING id, username, email, display_name, initials, height_cm, weight_kg,
                 date_of_birth, gender, units_weight, units_distance,
                 theme_preference, goals, email_verified`,
      [
        display_name || null,   // $1
        initials     || null,   // $2
        height_cm    || null,   // $3
        weight_kg    || null,   // $4
        date_of_birth|| null,   // $5
        gender       || null,   // $6
        units_weight || null,   // $7
        units_distance||null,   // $8
        theme_preference||null, // $9
        goals ? JSON.stringify(goals) : null, // $10
        email        || null,   // $11
        newVerifyToken,         // $12
        req.user.userId         // $13
      ]
    );

    // Send new verification email if address changed
    if (emailChanged && newVerifyToken) {
      await sendVerificationEmail(email, newVerifyToken).catch(err => {
        console.error('Failed to send re-verification email:', err);
        // Don't block the response — profile was saved, email just didn't send
      });
    }

    res.json({
      ...result.rows[0],
      email_verification_sent: emailChanged
    });
  } catch (err) {
    console.error('updateProfile error:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
}

// ── PUT /users/me/picture ──────────────────────────────────────────────────
// Accepts a base64 image string. Enforces a ~2MB limit (base64 of 1.5MB file).
async function updateProfilePicture(req, res) {
  const { image } = req.body; // base64 string, data URI format: "data:image/jpeg;base64,..."

  if (!image) {
    return res.status(400).json({ error: 'No image provided' });
  }

  // Rough size check — base64 is ~4/3 the original bytes.
  // 2MB base64 string ≈ 1.5MB image, which is plenty for a profile pic.
  const MAX_BASE64_BYTES = 2 * 1024 * 1024;
  if (Buffer.byteLength(image, 'utf8') > MAX_BASE64_BYTES) {
    return res.status(413).json({ error: 'Image too large. Maximum size is ~1.5MB.' });
  }

  // Validate it's actually an image data URI
  if (!image.startsWith('data:image/')) {
    return res.status(400).json({ error: 'Invalid image format' });
  }

  try {
    await pool.query(
      'UPDATE users SET profile_picture = $1 WHERE id = $2',
      [image, req.user.userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('updateProfilePicture error:', err);
    res.status(500).json({ error: 'Failed to save profile picture' });
  }
}

// ── DELETE /users/me/picture ──────────────────────────────────────────────
async function removeProfilePicture(req, res) {
  try {
    await pool.query(
      'UPDATE users SET profile_picture = NULL WHERE id = $1',
      [req.user.userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('removeProfilePicture error:', err);
    res.status(500).json({ error: 'Failed to remove profile picture' });
  }
}

// ── PUT /users/me/password ─────────────────────────────────────────────────
async function updatePassword(req, res) {
  const { current_password, new_password } = req.body;

  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'current_password and new_password are required' });
  }

  // Same password requirements as registration
  const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).{8,}$/;
  if (!passwordRegex.test(new_password)) {
    return res.status(400).json({
      error: 'New password must be at least 8 characters with uppercase, lowercase, number, and special character'
    });
  }

  try {
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const valid = await bcrypt.compare(current_password, result.rows[0].password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newHash = await bcrypt.hash(new_password, 12);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, req.user.userId]);

    res.json({ ok: true, message: 'Password updated' });
  } catch (err) {
    console.error('updatePassword error:', err);
    res.status(500).json({ error: 'Failed to update password' });
  }
}

// ── GET /users/verify?token=... ────────────────────────────────────────────
// Called when user clicks the link in their verification email.
async function verifyEmail(req, res) {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({ error: 'Verification token required' });
  }

  try {
    const result = await pool.query(
      `UPDATE users
       SET email_verified = TRUE, email_verify_token = NULL
       WHERE email_verify_token = $1
       RETURNING id, email`,
      [token]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Invalid or expired verification token' });
    }

    // Redirect to the app with a success flag so the frontend can show a toast
    res.redirect(`${process.env.APP_URL || 'https://datadatasteve.github.io/ripfit-app'}?verified=true`);
  } catch (err) {
    console.error('verifyEmail error:', err);
    res.status(500).json({ error: 'Verification failed' });
  }
}

// ── POST /users/resend-verification ───────────────────────────────────────
// Lets an unverified user request a new verification email.
async function resendVerification(req, res) {
  try {
    const user = await pool.query(
      'SELECT email, email_verified, email_verify_sent_at FROM users WHERE id = $1',
      [req.user.userId]
    );

    if (user.rows[0].email_verified) {
      return res.status(400).json({ error: 'Email already verified' });
    }

    // Rate limit: don't resend more than once per minute
    const lastSent = user.rows[0].email_verify_sent_at;
    if (lastSent && (Date.now() - new Date(lastSent).getTime()) < 60_000) {
      return res.status(429).json({ error: 'Please wait before requesting another verification email' });
    }

    const token = crypto.randomUUID();
    await pool.query(
      `UPDATE users SET email_verify_token = $1, email_verify_sent_at = NOW() WHERE id = $2`,
      [token, req.user.userId]
    );

    await sendVerificationEmail(user.rows[0].email, token);
    res.json({ ok: true });
  } catch (err) {
    console.error('resendVerification error:', err);
    res.status(500).json({ error: 'Failed to resend verification email' });
  }
}

// ── POST /admin/verify-user ────────────────────────────────────────────────
// Dev/admin backdoor: manually verify any user by email.
// Protected by ADMIN_SECRET env var — not exposed to the frontend.
async function adminVerifyUser(req, res) {
  const { email, secret } = req.body;

  if (!secret || secret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (!email) {
    return res.status(400).json({ error: 'email required' });
  }

  try {
    const result = await pool.query(
      `UPDATE users SET email_verified = TRUE, email_verify_token = NULL
       WHERE email = $1 RETURNING id, email`,
      [email]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ ok: true, user: result.rows[0] });
  } catch (err) {
    console.error('adminVerifyUser error:', err);
    res.status(500).json({ error: 'Failed to verify user' });
  }
}

// ── PUT /users/me/preferences ──────────────────────────────────────────────
// Workout UI preferences. Only the keys present in the body are changed, and
// each is validated against the same set the column CHECK constraints allow.
const PREFERENCE_RULES = {
  reorder_mode:          v => ['drag', 'arrows'].includes(v),
  previous_notes_scope:  v => ['all', 'program', 'non_program'].includes(v),
  tempo_visual_enabled:  v => typeof v === 'boolean',
  tempo_audio_enabled:   v => typeof v === 'boolean',
  // IANA zone from the browser (Intl...resolvedOptions().timeZone). Used to
  // bucket stats by local hour/day; NULL means UTC.
  timezone:              v => isValidTimezone(v),
  // Phase 0A-2: one window for auto-cancel and for resuming a cancelled
  // workout, and the shortest pause noted on the detail page.
  workout_age_limit_hours: v => AGE_LIMIT_HOURS_OPTIONS.includes(v),
  pause_note_minutes:      v => PAUSE_NOTE_MINUTES_OPTIONS.includes(v),
  // Phase 0B-1: where Log Set sits on a phone, and the tempo lead-in beeps
  // (0 turns the lead-in off).
  log_set_button_position: v => ['inline', 'pinned'].includes(v),
  tempo_countdown_beeps:   v => Number.isInteger(v) && v >= 0 && v <= 5,
  tempo_click_track_enabled: v => typeof v === 'boolean',
  tempo_track_with_timers:   v => typeof v === 'boolean',
  // Phase 2-1: the in-workout video button (shown or hidden) and which demo.
  exercise_video_visible:    v => typeof v === 'boolean',
  exercise_video_demo:       v => ['male', 'female'].includes(v),
  // Phase 3-1: global fallback for the post-set rest timer (seconds, 0-600).
  rest_default_seconds:      v => Number.isInteger(v) && v >= 0 && v <= 600,
  // Phase 3-1 fix: drop-set quick-add is user-configurable, not hardcoded.
  drop_set_default_count:    v => Number.isInteger(v) && v >= 1 && v <= 10,
  drop_set_default_reduction: v => Number.isInteger(v) && v >= 1 && v <= 90,
  // Item 4: what auto set-tagging compares logged sets against.
  set_target_source:         v => ['stored', 'previous', 'off'].includes(v),
};

async function updatePreferences(req, res) {
  const sets = [];
  const values = [];

  for (const [key, isValid] of Object.entries(PREFERENCE_RULES)) {
    if (!(key in (req.body || {}))) continue;
    if (!isValid(req.body[key])) {
      return res.status(400).json({ error: `Invalid value for ${key}` });
    }
    values.push(req.body[key]);
    sets.push(`${key} = $${values.length}`);
  }

  if (sets.length === 0) {
    return res.status(400).json({ error: 'No preference fields supplied' });
  }

  try {
    // Postgres must know the zone too, or every stats query would fail on it.
    if ('timezone' in req.body) {
      const known = await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [req.body.timezone]);
      if (known.rows.length === 0) return res.status(400).json({ error: 'Invalid value for timezone' });
    }

    values.push(req.user.userId);
    const result = await pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length}
       RETURNING reorder_mode, previous_notes_scope, tempo_visual_enabled, tempo_audio_enabled, timezone,
                 workout_age_limit_hours, pause_note_minutes, log_set_button_position, tempo_countdown_beeps,
                 tempo_click_track_enabled, tempo_track_with_timers, exercise_video_visible, exercise_video_demo,
                 rest_default_seconds, drop_set_default_count, drop_set_default_reduction,
                 set_target_source`,
      values
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('updatePreferences error:', err);
    res.status(500).json({ error: 'Failed to update preferences' });
  }
}

// ── Tempo templates ────────────────────────────────────────────────────────
// GET /users/me/tempo-templates
async function listTempoTemplates(req, res) {
  try {
    const result = await pool.query(
      `SELECT id, name, eccentric, pause, concentric, created_at
       FROM tempo_templates WHERE user_id = $1 ORDER BY name ASC`,
      [req.user.userId]
    );
    res.json({ templates: result.rows });
  } catch (err) {
    console.error('listTempoTemplates error:', err);
    res.status(500).json({ error: 'Failed to load tempo templates' });
  }
}

// POST /users/me/tempo-templates  { name, eccentric, pause, concentric }
async function createTempoTemplate(req, res) {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name is required' });

  const phases = {};
  for (const key of ['eccentric', 'pause', 'concentric']) {
    const v = req.body?.[key];
    if (!Number.isInteger(v) || v < 0) {
      return res.status(400).json({ error: `${key} must be a whole number of 0 or more` });
    }
    phases[key] = v;
  }

  try {
    const result = await pool.query(
      `INSERT INTO tempo_templates (user_id, name, eccentric, pause, concentric)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, eccentric, pause, concentric, created_at`,
      [req.user.userId, name.slice(0, 100), phases.eccentric, phases.pause, phases.concentric]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('createTempoTemplate error:', err);
    res.status(500).json({ error: 'Failed to save tempo template' });
  }
}

// DELETE /users/me/tempo-templates/:id — only the owner's own template
async function deleteTempoTemplate(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Invalid template id' });

  try {
    const result = await pool.query(
      'DELETE FROM tempo_templates WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, req.user.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Template not found' });
    res.json({ ok: true, deleted_id: id });
  } catch (err) {
    console.error('deleteTempoTemplate error:', err);
    res.status(500).json({ error: 'Failed to delete tempo template' });
  }
}

// ── Drop-set templates (Phase 3-1 fix; same pattern as tempo templates) ──
// GET /users/me/drop-set-templates
async function listDropSetTemplates(req, res) {
  try {
    const result = await pool.query(
      `SELECT id, name, set_count, reduction_percent, created_at
       FROM drop_set_templates WHERE user_id = $1 ORDER BY name ASC`,
      [req.user.userId]
    );
    res.json({ templates: result.rows });
  } catch (err) {
    console.error('listDropSetTemplates error:', err);
    res.status(500).json({ error: 'Failed to load drop-set templates' });
  }
}

// POST /users/me/drop-set-templates  { name, set_count, reduction_percent }
async function createDropSetTemplate(req, res) {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'name is required' });

  const setCount = req.body?.set_count;
  const reduction = req.body?.reduction_percent;
  if (!Number.isInteger(setCount) || setCount < 1 || setCount > 10) {
    return res.status(400).json({ error: 'set_count must be a whole number 1-10' });
  }
  if (!Number.isInteger(reduction) || reduction < 1 || reduction > 90) {
    return res.status(400).json({ error: 'reduction_percent must be a whole number 1-90' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO drop_set_templates (user_id, name, set_count, reduction_percent)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, set_count, reduction_percent, created_at`,
      [req.user.userId, name.slice(0, 100), setCount, reduction]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('createDropSetTemplate error:', err);
    res.status(500).json({ error: 'Failed to save drop-set template' });
  }
}

// DELETE /users/me/drop-set-templates/:id — only the owner's own template
async function deleteDropSetTemplate(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Invalid template id' });

  try {
    const result = await pool.query(
      'DELETE FROM drop_set_templates WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, req.user.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Template not found' });
    res.json({ ok: true, deleted_id: id });
  } catch (err) {
    console.error('deleteDropSetTemplate error:', err);
    res.status(500).json({ error: 'Failed to delete drop-set template' });
  }
}

module.exports = {
  getProfile, updateProfile, updateProfilePicture, removeProfilePicture,
  updatePreferences, listTempoTemplates, createTempoTemplate, deleteTempoTemplate,
  listDropSetTemplates, createDropSetTemplate, deleteDropSetTemplate,
  updatePassword, verifyEmail, resendVerification, adminVerifyUser
};
