// Trainer access (Phase 1C-1).
//
// checkTrainerAccess() is the ONE place that decides whether a trainer may
// read a client's data in a category: the caller must still be a trainer, the
// pair must have an active relationship, and the category must be switched on.
// Every trainer route that touches client data goes through
// requireTrainerAccess(category), which calls it on every request (so a
// revoke or a category switched off applies to the very next request) and
// writes the access log.

const CATEGORIES = ['workout', 'nutrition', 'body_composition'];
const CATEGORY_LABEL = { workout: 'Workouts and programs', nutrition: 'Nutrition', body_composition: 'Body composition' };

const httpError = (code, message) => Object.assign(new Error(message), { statusCode: code });
const idOf = raw => { const n = Number(raw); return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null; };

/** A clean, ordered category list from input; throws 400 on anything else. */
function categoriesArg(raw, field = 'categories', { allowEmpty = false } = {}) {
  if (!Array.isArray(raw)) throw httpError(400, `${field} must be a list: ${CATEGORIES.join(', ')}`);
  const bad = raw.filter(c => !CATEGORIES.includes(c));
  if (bad.length) throw httpError(400, `${field} has unknown categor${bad.length > 1 ? 'ies' : 'y'}: ${bad.join(', ')}. Allowed: ${CATEGORIES.join(', ')}`);
  const out = CATEGORIES.filter(c => raw.includes(c));
  if (!out.length && !allowEmpty) throw httpError(400, `${field} needs at least one of: ${CATEGORIES.join(', ')}`);
  return out;
}
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

async function isTrainer(db, uid) {
  const r = await db.query('SELECT is_trainer FROM users WHERE id = $1', [uid]);
  return !!r.rows[0]?.is_trainer;
}

/** The active relationship of a trainer and client, or null (shared by every trainer check). */
async function activeRelationship(db, trainerId, clientId) {
  const cid = idOf(clientId);
  if (!cid) return null;
  const r = await db.query(
    `SELECT * FROM trainer_client_relationships WHERE trainer_user_id = $1 AND client_user_id = $2 AND status = 'active'`,
    [trainerId, cid]
  );
  return r.rows[0] || null;
}

/**
 * The decision. Returns { relationship } when allowed; otherwise throws:
 *   403 the caller is not a trainer, or the category is switched off;
 *   404 no active relationship with that client (also for unknown users, so
 *       a trainer cannot probe which accounts exist).
 */
async function checkTrainerAccess(db, trainerId, clientId, category) {
  if (!CATEGORIES.includes(category)) throw new Error(`unknown category ${category}`);
  if (!(await isTrainer(db, trainerId))) throw httpError(403, 'Trainer access required');
  const cid = idOf(clientId);
  if (!cid) throw httpError(404, 'No active client relationship');
  const rel = await activeRelationship(db, trainerId, cid);
  if (!rel) throw httpError(404, 'No active client relationship');
  if (!rel.categories_enabled.includes(category)) {
    throw httpError(403, `${CATEGORY_LABEL[category]} is not shared with you for this client`);
  }
  return { relationship: rel, clientId: cid };
}

async function logAccess(db, rel, category, action, path) {
  await db.query(
    `INSERT INTO trainer_access_log (relationship_id, trainer_user_id, client_user_id, category, action, path) VALUES ($1,$2,$3,$4,$5,$6)`,
    [rel.id, rel.trainer_user_id, rel.client_user_id, category, action, path ? String(path).slice(0, 300) : null]
  );
}

/** Express middleware: the only gate in front of trainer reads of client data. */
function requireTrainerAccess(category, action = 'read') {
  const { pool } = require('../config/database');
  const mw = async (req, res, next) => {
    try {
      const out = await checkTrainerAccess(pool, req.user.userId, req.params.clientId, category);
      req.trainerAccess = { ...out, category };
      await logAccess(pool, out.relationship, category, action, req.baseUrl + req.path);
      next();
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
      console.error('trainer access error:', err);
      res.status(500).json({ error: 'Failed to check access' });
    }
  };
  mw.isTrainerAccess = true;      // lets the route test prove every client-data route uses this gate
  mw.category = category;
  return mw;
}

/** In-app notification (no email, no push). */
// Phase 1C-2: a dummy client never receives a notification.
async function notify(db, userId, type, title, body = null, data = null) {
  await db.query(
    `INSERT INTO notifications (user_id, type, title, body, data)
     SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = $1 AND is_dummy)`,
    [userId, type, title, body, data ? JSON.stringify(data) : null]
  );
}

module.exports = {
  CATEGORIES, CATEGORY_LABEL, categoriesArg, sameSet, isTrainer, activeRelationship, checkTrainerAccess, requireTrainerAccess, logAccess, notify, httpError, idOf,
};
