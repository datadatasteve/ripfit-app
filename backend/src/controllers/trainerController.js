// backend/src/controllers/trainerController.js
// Phase 1C-1: the trainer flag, invite links, and trainer-client relationships.
//
// Invites are links (a long random token, single use, with an expiry):
//   kind 'client'  — made by a trainer with the categories it needs. A logged-in
//                    user accepts it (becoming the client), or a new person
//                    creates their own account from it.
//   kind 'trainer' — made by a client. A trainer accepts it and declares the
//                    categories; the client then accepts them as a whole.
// The token is shown once; only its SHA-256 hash is stored. Nothing is ever
// sent by email: the creator shares the link.
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/database');
const V = require('../utils/validate');
const T = require('../utils/trainerAccess');
const { PASSWORD_REGEX } = require('./authController');
const { sendVerificationEmail } = require('../utils/emailService');
const R = require('../utils/retention');
const { buildClientCopy } = require('../utils/clientCopy');
const { endAssignmentsForRelationship } = require('../utils/assignments');

const { httpError, idOf } = T;
const INVITE_DAYS_DEFAULT = 7;
const INVITE_DAYS_MAX = 30;

function fail(res, err, what) {
  if ([400, 401, 403, 404, 409, 410].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message, ...(err.extra || {}) });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}
async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
async function displayName(db, uid) {
  const r = await db.query('SELECT COALESCE(NULLIF(btrim(display_name), \'\'), username) AS name FROM users WHERE id = $1', [uid]);
  return r.rows[0]?.name || 'Someone';
}
const listText = cats => cats.map(c => T.CATEGORY_LABEL[c]).join(', ');

// ── Admin: the trainer flag ──────────────────────────────────────────────────

// PUT /admin/users/:id/trainer  { is_trainer: true|false } — admins only
const adminSetTrainer = async (req, res) => {
  try {
    const admin = await pool.query('SELECT is_admin FROM users WHERE id = $1', [req.user.userId]);
    if (!admin.rows[0]?.is_admin) throw httpError(403, 'Admin access required');
    const flag = V.take(V.bool(req.body?.is_trainer, 'is_trainer'));
    if (flag === null) throw V.badRequest('is_trainer must be true or false');
    const r = await pool.query('UPDATE users SET is_trainer = $2 WHERE id = $1 AND NOT is_dummy RETURNING id, username, is_trainer', [idOf(req.params.id), flag]);
    if (!r.rows[0]) throw httpError(404, 'User not found');
    res.json({ user: r.rows[0] });
  } catch (err) { fail(res, err, 'set trainer flag'); }
};

// ── Invites ──────────────────────────────────────────────────────────────────

function inviteStatus(inv) {
  if (inv.used_at) return 'used';
  if (inv.cancelled_at) return 'cancelled';
  if (new Date(inv.expires_at) <= new Date()) return 'expired';
  return 'open';
}
const inviteOut = inv => ({
  id: inv.id, kind: inv.kind, categories: inv.categories, note: inv.note, status: inviteStatus(inv),
  expires_at: inv.expires_at, used_at: inv.used_at, cancelled_at: inv.cancelled_at, created_at: inv.created_at,
});

// POST /trainer-invites  { kind: client|trainer, categories? (kind client), expires_in_days? (1-30, default 7), note? }
const createInvite = async (req, res) => {
  const uid = req.user.userId;
  try {
    const b = req.body || {};
    const kind = V.take(V.oneOf(b.kind, 'kind', ['client', 'trainer'], { required: true }));
    let categories = null;
    if (kind === 'client') {
      if (!(await T.isTrainer(pool, uid))) throw httpError(403, 'Only a trainer can invite a client');
      categories = T.categoriesArg(b.categories);
    } else if (b.categories !== undefined) {
      throw V.badRequest('An invite to a trainer has no categories: the trainer declares them when accepting');
    }
    const days = b.expires_in_days === undefined ? INVITE_DAYS_DEFAULT : V.take(V.intIn(b.expires_in_days, 'expires_in_days', 1, INVITE_DAYS_MAX, { required: true }));
    const note = V.take(V.text(b.note, 'note', 500));
    const token = crypto.randomBytes(32).toString('base64url');
    const r = await pool.query(
      `INSERT INTO trainer_invites (created_by_user_id, kind, token_hash, categories, note, expires_at)
       VALUES ($1,$2,$3,$4,$5, NOW() + ($6 || ' days')::interval) RETURNING *`,
      [uid, kind, hashToken(token), categories, note, String(days)]
    );
    res.status(201).json({ invite: inviteOut(r.rows[0]), token, link_path: `/invite/${token}`, shown_once: true });
  } catch (err) { fail(res, err, 'create invite'); }
};

// GET /trainer-invites — the invites I made (never the tokens)
const listInvites = async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM trainer_invites WHERE created_by_user_id = $1 ORDER BY created_at DESC, id DESC`, [req.user.userId]);
    res.json({ invites: r.rows.map(inviteOut) });
  } catch (err) { fail(res, err, 'list invites'); }
};

// DELETE /trainer-invites/:id — cancel an open invite I made
const cancelInvite = async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE trainer_invites SET cancelled_at = NOW() WHERE id = $1 AND created_by_user_id = $2 AND used_at IS NULL AND cancelled_at IS NULL RETURNING *`,
      [idOf(req.params.id), req.user.userId]
    );
    if (!r.rows[0]) throw httpError(404, 'Open invite not found');
    res.json({ invite: inviteOut(r.rows[0]) });
  } catch (err) { fail(res, err, 'cancel invite'); }
};

/** The invite for a token, locked when db is a transaction; 404 unknown, 410 not open. */
async function openInvite(db, token, { lock = false } = {}) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw httpError(404, 'Invite not found');
  const r = await db.query(`SELECT * FROM trainer_invites WHERE token_hash = $1 ${lock ? 'FOR UPDATE' : ''}`, [hashToken(token)]);
  const inv = r.rows[0];
  if (!inv) throw httpError(404, 'Invite not found');
  const status = inviteStatus(inv);
  if (status !== 'open') throw Object.assign(httpError(410, `This invite is ${status}`), { extra: { status } });
  return inv;
}

// GET /trainer-invites/preview/:token (no login) — what accepting means
const previewInvite = async (req, res) => {
  try {
    const inv = await openInvite(pool, req.params.token);
    const from = await displayName(pool, inv.created_by_user_id);
    res.json({
      kind: inv.kind,
      from: { display_name: from, role: inv.kind === 'client' ? 'trainer' : 'client' },
      categories: inv.categories,
      categories_described: inv.categories ? inv.categories.map(c => ({ key: c, label: T.CATEGORY_LABEL[c] })) : null,
      sees: inv.kind === 'client'
        ? 'While the relationship is active, this trainer sees everything in these categories, with full history. You can revoke at any time.'
        : 'The trainer chooses the categories when accepting; you then accept or decline them.',
      note: inv.note, expires_at: inv.expires_at, status: 'open',
    });
  } catch (err) { fail(res, err, 'read invite'); }
};

async function openPairExists(db, trainerId, clientId) {
  const r = await db.query(
    `SELECT id FROM trainer_client_relationships WHERE trainer_user_id = $1 AND client_user_id = $2 AND status IN ('pending','active')`,
    [trainerId, clientId]
  );
  return !!r.rows[0];
}

/** Client accepts a trainer's link: the categories sent must be exactly the declared ones. */
async function joinAsClient(db, inv, clientId, categoriesRaw) {
  if (inv.created_by_user_id === clientId) throw V.badRequest('You cannot accept your own invite');
  if (!(await T.isTrainer(db, inv.created_by_user_id))) throw Object.assign(httpError(410, 'This invite is no longer valid'), { extra: { status: 'invalid' } });
  const cats = T.categoriesArg(categoriesRaw, 'categories');
  if (!T.sameSet(cats, inv.categories)) {
    throw V.badRequest(`Accept the categories as a whole: send categories exactly as the invite lists them (${inv.categories.join(', ')})`);
  }
  if (await openPairExists(db, inv.created_by_user_id, clientId)) throw httpError(409, 'You already have a relationship with this trainer');
  const r = await db.query(
    `INSERT INTO trainer_client_relationships (trainer_user_id, client_user_id, status, initiated_by, invite_id, categories_requested, categories_enabled, accepted_at)
     VALUES ($1,$2,'active','trainer',$3,$4,$4,NOW()) RETURNING *`,
    [inv.created_by_user_id, clientId, inv.id, inv.categories]
  );
  await db.query(`UPDATE trainer_invites SET used_at = NOW(), used_by_user_id = $2 WHERE id = $1`, [inv.id, clientId]);
  await T.notify(db, inv.created_by_user_id, 'relationship_accepted', `${await displayName(db, clientId)} accepted your invite`,
    `Shared: ${listText(inv.categories)}.`, { relationship_id: r.rows[0].id });
  return r.rows[0];
}

// POST /trainer-invites/accept/:token  { categories }
//   kind client:  the logged-in user becomes the client (categories = the declared ones, as a whole).
//   kind trainer: the logged-in trainer declares the categories; the client then accepts or declines.
const acceptInvite = async (req, res) => {
  const uid = req.user.userId;
  try {
    const out = await tx(async db => {
      const inv = await openInvite(db, req.params.token, { lock: true });
      if (inv.kind === 'client') return { relationship: await joinAsClient(db, inv, uid, req.body?.categories) };
      if (!(await T.isTrainer(db, uid))) throw httpError(403, 'Only a trainer can accept this invite');
      if (inv.created_by_user_id === uid) throw V.badRequest('You cannot accept your own invite');
      const cats = T.categoriesArg(req.body?.categories, 'categories');
      if (await openPairExists(db, uid, inv.created_by_user_id)) throw httpError(409, 'You already have a relationship with this client');
      const r = await db.query(
        `INSERT INTO trainer_client_relationships (trainer_user_id, client_user_id, status, initiated_by, invite_id, categories_requested, categories_enabled)
         VALUES ($1,$2,'pending','client',$3,$4,$4) RETURNING *`,
        [uid, inv.created_by_user_id, inv.id, cats]
      );
      await db.query(`UPDATE trainer_invites SET used_at = NOW(), used_by_user_id = $2 WHERE id = $1`, [inv.id, uid]);
      await T.notify(db, inv.created_by_user_id, 'relationship_request', `${await displayName(db, uid)} accepted your invite and asks to see: ${listText(cats)}`,
        'Accept to share these categories (everything in them, with full history), or decline.', { relationship_id: r.rows[0].id, categories: cats });
      return { relationship: r.rows[0] };
    });
    res.status(201).json({ relationship: await relationshipOut(pool, out.relationship, uid) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'You already have a relationship with this person' });
    fail(res, err, 'accept invite');
  }
};

// POST /trainer-invites/signup/:token  { username, email, password, categories } (no login)
// A new person creates their own account from a trainer's link. They choose
// their own password; the account is theirs and stays after the relationship
// ends. Same rules as /auth/register (including the verification email).
const signupFromInvite = async (req, res) => {
  try {
    const b = req.body || {};
    const username = V.take(V.text(b.username, 'username', 50, { required: true }));
    const email = V.take(V.text(b.email, 'email', 255, { required: true })).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw V.badRequest('email must be an email address');
    if (typeof b.password !== 'string' || !PASSWORD_REGEX.test(b.password)) {
      throw V.badRequest('Password must be at least 8 characters and include uppercase, lowercase, a number, and a special character');
    }
    const passwordHash = await bcrypt.hash(b.password, 12);
    const verifyToken = crypto.randomUUID();
    const out = await tx(async db => {
      const inv = await openInvite(db, req.params.token, { lock: true });
      if (inv.kind !== 'client') throw V.badRequest('This invite is for a trainer with an account; log in and accept it instead');
      const exists = await db.query('SELECT 1 FROM users WHERE username = $1 OR lower(email) = $2', [username, email]);
      if (exists.rows.length) throw httpError(409, 'Username or email already exists. If it is yours, log in and accept the invite instead');
      const u = await db.query(
        `INSERT INTO users (username, email, password_hash, email_verify_token, email_verify_sent_at, created_via_invite_id)
         VALUES ($1,$2,$3,$4,NOW(),$5) RETURNING id, username, email`,
        [username, email, passwordHash, verifyToken, inv.id]
      );
      const rel = await joinAsClient(db, inv, u.rows[0].id, b.categories);
      return { user: u.rows[0], relationship: rel };
    });
    sendVerificationEmail(out.user.email, verifyToken).catch(e => console.error('Failed to send verification email on invite signup:', e.message));
    const token = jwt.sign({ userId: out.user.id, username: out.user.username }, process.env.JWT_SECRET, { expiresIn: '30d' });
    res.status(201).json({
      token, user: out.user, email_verification_sent: true,
      relationship: await relationshipOut(pool, out.relationship, out.user.id),
      message: 'Account created. Check your email to verify your account before logging in.',
    });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Username or email already exists' });
    fail(res, err, 'create account');
  }
};

// ── Relationships ────────────────────────────────────────────────────────────

/** A relationship as the given user may see it. A trainer sees a revoked client only as "Former client". */
async function relationshipOut(db, rel, viewerId) {
  const asClient = rel.client_user_id === viewerId;
  const out = {
    id: rel.id, status: rel.status, initiated_by: rel.initiated_by, my_role: asClient ? 'client' : 'trainer',
    categories_requested: rel.categories_requested, categories_enabled: rel.categories_enabled,
    created_at: rel.created_at, accepted_at: rel.accepted_at, declined_at: rel.declined_at, revoked_at: rel.revoked_at,
  };
  if (asClient) {
    out.trainer = { id: rel.trainer_user_id, display_name: await displayName(db, rel.trainer_user_id) };
    out.revoke_message = rel.revoke_message;
  } else {
    out.client = ['active', 'pending'].includes(rel.status)
      ? { id: rel.client_user_id, display_name: await displayName(db, rel.client_user_id),
          is_dummy: !!(await db.query('SELECT is_dummy FROM users WHERE id = $1', [rel.client_user_id])).rows[0]?.is_dummy }
      : { id: null, display_name: `Former client #${rel.id}` };
    if (rel.status === 'revoked') out.revoke_message = rel.revoke_message;
  }
  return out;
}

// GET /my-trainers — relationships where I am the client
const listMyTrainers = async (req, res) => {
  try {
    await R.retentionTick();
    const r = await pool.query(`SELECT * FROM trainer_client_relationships WHERE client_user_id = $1 ORDER BY created_at DESC, id DESC`, [req.user.userId]);
    res.json({ relationships: await Promise.all(r.rows.map(x => relationshipOut(pool, x, req.user.userId))) });
  } catch (err) { fail(res, err, 'list trainers'); }
};

async function clientRelationship(db, id, uid, { lock = false } = {}) {
  const r = await db.query(`SELECT * FROM trainer_client_relationships WHERE id = $1 AND client_user_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [idOf(id), uid]);
  if (!r.rows[0]) throw httpError(404, 'Relationship not found');
  return r.rows[0];
}

// POST /my-trainers/:id/accept  { categories } — accept a trainer's pending request as a whole
const clientAccept = async (req, res) => {
  const uid = req.user.userId;
  try {
    const rel = await tx(async db => {
      const cur = await clientRelationship(db, req.params.id, uid, { lock: true });
      if (cur.status !== 'pending') throw httpError(409, `This relationship is ${cur.status}`);
      const cats = T.categoriesArg(req.body?.categories, 'categories');
      if (!T.sameSet(cats, cur.categories_requested)) {
        throw V.badRequest(`Accept the categories as a whole: send categories exactly as requested (${cur.categories_requested.join(', ')})`);
      }
      const r = await db.query(
        `UPDATE trainer_client_relationships SET status = 'active', accepted_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [cur.id]
      );
      await T.notify(db, cur.trainer_user_id, 'relationship_accepted', `${await displayName(db, uid)} accepted your request`,
        `Shared: ${listText(cur.categories_requested)}.`, { relationship_id: cur.id });
      return r.rows[0];
    });
    res.json({ relationship: await relationshipOut(pool, rel, uid) });
  } catch (err) { fail(res, err, 'accept request'); }
};

// POST /my-trainers/:id/decline
const clientDecline = async (req, res) => {
  const uid = req.user.userId;
  try {
    const rel = await tx(async db => {
      const cur = await clientRelationship(db, req.params.id, uid, { lock: true });
      if (cur.status !== 'pending') throw httpError(409, `This relationship is ${cur.status}`);
      const r = await db.query(`UPDATE trainer_client_relationships SET status = 'declined', declined_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [cur.id]);
      await T.notify(db, cur.trainer_user_id, 'relationship_declined', 'A client declined your request', null, { relationship_id: cur.id });
      return r.rows[0];
    });
    res.json({ relationship: await relationshipOut(pool, rel, uid) });
  } catch (err) { fail(res, err, 'decline request'); }
};

// GET /my-trainers/:id/access-log — every read, export and settings change by that trainer
const clientAccessLog = async (req, res) => {
  const uid = req.user.userId;
  try {
    const rel = await clientRelationship(pool, req.params.id, uid);
    const r = await pool.query(
      `SELECT category, action, path, accessed_at FROM trainer_access_log WHERE relationship_id = $1 AND client_user_id = $2 ORDER BY accessed_at DESC, id DESC LIMIT 500`,
      [rel.id, uid]
    );
    res.json({ relationship_id: rel.id, entries: r.rows });
  } catch (err) { fail(res, err, 'read access log'); }
};

// GET /my-trainers/setting-changes — settings my trainers changed for me
const clientSettingChanges = async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT c.id, c.relationship_id, c.trainer_user_id, c.setting, c.old_value, c.new_value, c.changed_at
       FROM trainer_setting_changes c WHERE c.client_user_id = $1 ORDER BY c.changed_at DESC, c.id DESC`,
      [req.user.userId]
    );
    const names = {};
    for (const row of r.rows) if (row.trainer_user_id && !names[row.trainer_user_id]) names[row.trainer_user_id] = await displayName(pool, row.trainer_user_id);
    res.json({ changes: r.rows.map(x => ({ ...x, trainer_display_name: x.trainer_user_id ? names[x.trainer_user_id] : null })) });
  } catch (err) { fail(res, err, 'list setting changes'); }
};

// POST /my-trainers/:id/revoke  { message? } — the client ends an active relationship, at once.
// The trainer loses access on its very next request (the access check reads
// the status every time), is notified with the message, and keeps only an
// anonymized copy of what it could see, deleted after 30 days. Nothing of the
// client's own data is changed or deleted.
const clientRevoke = async (req, res) => {
  const uid = req.user.userId;
  try {
    const message = V.take(V.text(req.body?.message, 'message', 1000));
    const out = await tx(async db => {
      const cur = await clientRelationship(db, req.params.id, uid, { lock: true });
      if (cur.status !== 'active') throw httpError(409, cur.status === 'pending' ? 'This request is pending: decline it instead' : `This relationship is already ${cur.status}`);
      const r = await db.query(
        `UPDATE trainer_client_relationships SET status = 'revoked', revoked_at = NOW(), revoke_message = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [cur.id, message]
      );
      // Phase 1C-2: revocable assignments end with the relationship; permanent ones stay.
      const endedAssignments = await endAssignmentsForRelationship(db, cur.id);
      const copy = await R.makeRetainedCopy(db, cur, cur.categories_enabled, 'revoke');
      await T.notify(db, cur.trainer_user_id, 'relationship_revoked', `${await displayName(db, uid)} ended your access`,
        message ? `Their message: ${message}` : null,
        { relationship_id: cur.id, retained_copy_id: copy.id, delete_after: copy.delete_after });
      await T.notify(db, uid, 'relationship_revoked_by_you', 'You ended a trainer\'s access',
        `The trainer can no longer see your data. An anonymized copy (no names, email or notes) is kept for ${R.RETENTION_DAYS} days, then deleted.`,
        { relationship_id: cur.id, retained_copy_id: copy.id, delete_after: copy.delete_after });
      return { rel: r.rows[0], copy, endedAssignments };
    });
    res.json({ relationship: await relationshipOut(pool, out.rel, uid), retained_copy: R.copyMeta(out.copy), assignments_ended: out.endedAssignments });
  } catch (err) { fail(res, err, 'revoke'); }
};

// GET /my-trainers/:id/retained — the anonymized copies kept for that relationship
const clientRetained = async (req, res) => {
  const uid = req.user.userId;
  try {
    await R.retentionTick();
    const rel = await clientRelationship(pool, req.params.id, uid);
    const r = await pool.query(`SELECT * FROM retained_client_copies WHERE relationship_id = $1 ORDER BY id`, [rel.id]);
    res.json({ relationship_id: rel.id, retained: r.rows.map(R.copyMeta) });
  } catch (err) { fail(res, err, 'list retained copies'); }
};

// GET /my-trainers/:id/retained/:copyId — exactly what is kept about me
const clientRetainedView = async (req, res) => {
  const uid = req.user.userId;
  try {
    await R.retentionTick();
    const rel = await clientRelationship(pool, req.params.id, uid);
    const r = await pool.query(`SELECT * FROM retained_client_copies WHERE id = $1 AND relationship_id = $2`, [idOf(req.params.copyId), rel.id]);
    if (!r.rows[0]) throw httpError(404, 'Copy not found');
    if (r.rows[0].deleted_at) throw httpError(410, 'This copy has been deleted');
    res.json({ retained_copy: R.copyMeta(r.rows[0]), data: r.rows[0].data });
  } catch (err) { fail(res, err, 'read retained copy'); }
};

// GET /my-trainers/:id/export — the client's own data in that relationship's categories (not anonymized: it is theirs)
const clientExport = async (req, res) => {
  const uid = req.user.userId;
  try {
    const rel = await clientRelationship(pool, req.params.id, uid);
    const data = await buildClientCopy(pool, uid, rel.categories_requested, { anonymize: false });
    res.set('Content-Disposition', `attachment; filename="ripfit-export-${rel.id}.json"`);
    res.json(data);
  } catch (err) { fail(res, err, 'export'); }
};

// ── Trainer side ─────────────────────────────────────────────────────────────

/** Every /trainer route: the caller must be a trainer right now. */
async function requireTrainer(req, res, next) {
  try {
    if (!(await T.isTrainer(pool, req.user.userId))) return res.status(403).json({ error: 'Trainer access required' });
    next();
  } catch (err) { fail(res, err, 'check trainer'); }
}

// GET /trainer/clients
const listClients = async (req, res) => {
  try {
    await R.retentionTick();
    const r = await pool.query(`SELECT * FROM trainer_client_relationships WHERE trainer_user_id = $1 ORDER BY created_at DESC, id DESC`, [req.user.userId]);
    res.json({ relationships: await Promise.all(r.rows.map(x => relationshipOut(pool, x, req.user.userId))) });
  } catch (err) { fail(res, err, 'list clients'); }
};

// PUT /trainer/clients/:clientId/categories  { categories_enabled } — switch declared categories off (or back on)
const setCategories = async (req, res) => {
  const uid = req.user.userId;
  try {
    const cats = T.categoriesArg(req.body?.categories_enabled, 'categories_enabled', { allowEmpty: true });
    const r = await pool.query(
      `SELECT * FROM trainer_client_relationships WHERE trainer_user_id = $1 AND client_user_id = $2 AND status = 'active'`, [uid, idOf(req.params.clientId)]
    );
    const rel = r.rows[0];
    if (!rel) throw httpError(404, 'No active client relationship');
    const extra = cats.filter(c => !rel.categories_requested.includes(c));
    if (extra.length) throw V.badRequest(`Only categories the client accepted can be on: ${rel.categories_requested.join(', ')}`);
    const u = await pool.query(`UPDATE trainer_client_relationships SET categories_enabled = $2, updated_at = NOW() WHERE id = $1 RETURNING *`, [rel.id, cats]);
    res.json({ relationship: await relationshipOut(pool, u.rows[0], uid) });
  } catch (err) { fail(res, err, 'set categories'); }
};

// GET /trainer/clients/:clientId/export/:category — behind requireTrainerAccess(category).
// Anonymized, exact values; RipFit keeps the same anonymized copy for 30 days.
function exportCategory(category) {
  return async (req, res) => {
    try {
      const rel = req.trainerAccess.relationship;
      // Phase 1C-2: dummy clients are never exported.
      const dummy = (await pool.query('SELECT is_dummy FROM users WHERE id = $1', [rel.client_user_id])).rows[0]?.is_dummy;
      if (dummy) return res.status(409).json({ error: 'Dummy clients are practice data and are not exported' });
      const copy = await R.makeRetainedCopy(pool, rel, [category], 'export');
      res.set('Content-Disposition', `attachment; filename="client-export-${copy.id}.json"`);
      res.json({ retained_copy: R.copyMeta(copy), data: copy.data });
    } catch (err) { fail(res, err, 'export'); }
  };
}

// GET /trainer/retained — the trainer's retained copies (anonymized)
const trainerRetained = async (req, res) => {
  try {
    await R.retentionTick();
    const r = await pool.query(`SELECT * FROM retained_client_copies WHERE trainer_user_id = $1 ORDER BY id DESC`, [req.user.userId]);
    res.json({ retained: r.rows.map(R.copyMeta) });
  } catch (err) { fail(res, err, 'list retained copies'); }
};

// GET /trainer/retained/:id/export — while the 30 days last
const trainerRetainedExport = async (req, res) => {
  try {
    await R.retentionTick();
    const r = await pool.query(`SELECT * FROM retained_client_copies WHERE id = $1 AND trainer_user_id = $2`, [idOf(req.params.id), req.user.userId]);
    if (!r.rows[0]) throw httpError(404, 'Copy not found');
    if (r.rows[0].deleted_at) throw httpError(410, 'This copy has been deleted');
    res.set('Content-Disposition', `attachment; filename="client-copy-${r.rows[0].id}.json"`);
    res.json({ retained_copy: R.copyMeta(r.rows[0]), data: r.rows[0].data });
  } catch (err) { fail(res, err, 'export retained copy'); }
};

module.exports = {
  clientRevoke, clientRetained, clientRetainedView, clientExport, exportCategory, trainerRetained, trainerRetainedExport,
  adminSetTrainer, createInvite, listInvites, cancelInvite, previewInvite, acceptInvite, signupFromInvite,
  relationshipOut, listMyTrainers, clientRelationship, clientAccept, clientDecline, clientAccessLog, clientSettingChanges,
  requireTrainer, listClients, setCategories, displayName, tx, fail,
};
