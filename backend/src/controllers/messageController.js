// backend/src/controllers/messageController.js
// Phase 1C-2: one text thread per trainer and client, with read state.
// Sending needs an active relationship (checked with the 1C-1 helper's
// activeRelationship). After a revoke the thread stays readable for both and
// nobody can send; for the trainer it is read-only, and the other side is
// shown as "Former client #N". No push, no attachments; every message makes
// an in-app notification for the recipient.
const { pool } = require('../config/database');
const V = require('../utils/validate');
const T = require('../utils/trainerAccess');
const { displayName } = require('./trainerController');

const { httpError, idOf } = T;
function fail(res, err, what) {
  if ([400, 403, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}

/** The active relationship between me and other, either way round, with my role. */
async function activePair(db, me, other) {
  const asTrainer = await T.activeRelationship(db, me, other);
  if (asTrainer) return { rel: asTrainer, trainerId: me, clientId: other, myRole: 'trainer' };
  const asClient = await T.activeRelationship(db, other, me);
  if (asClient) return { rel: asClient, trainerId: other, clientId: me, myRole: 'client' };
  return null;
}

async function threadBetween(db, me, other) {
  const r = await db.query(
    `SELECT * FROM message_threads WHERE (trainer_user_id = $1 AND client_user_id = $2) OR (trainer_user_id = $2 AND client_user_id = $1)
     ORDER BY id LIMIT 1`, [me, other]
  );
  return r.rows[0] || null;
}

/** How the other side of a thread is shown to me. A trainer sees a revoked client only as "Former client". */
async function otherParty(db, thread, me) {
  const iAmTrainer = thread.trainer_user_id === me;
  const otherId = iAmTrainer ? thread.client_user_id : thread.trainer_user_id;
  const pair = await activePair(db, me, otherId);
  if (iAmTrainer && !pair) {
    const last = await db.query(`SELECT id FROM trainer_client_relationships WHERE trainer_user_id = $1 AND client_user_id = $2 ORDER BY id DESC LIMIT 1`, [me, otherId]);
    return { id: null, display_name: `Former client #${last.rows[0]?.id ?? thread.id}`, role: 'client', can_send: false };
  }
  return { id: otherId, display_name: await displayName(db, otherId), role: iAmTrainer ? 'client' : 'trainer', can_send: !!pair };
}

// GET /messages/threads
const listThreads = async (req, res) => {
  const me = req.user.userId;
  try {
    const r = await pool.query(
      `SELECT t.*, (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.sender_user_id <> $1 AND m.read_at IS NULL)::int AS unread,
              (SELECT row_to_json(x) FROM (SELECT m.body, m.created_at, m.sender_user_id = $1 AS from_me FROM messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) x) AS last_message
       FROM message_threads t WHERE t.trainer_user_id = $1 OR t.client_user_id = $1
       ORDER BY (SELECT MAX(created_at) FROM messages m WHERE m.thread_id = t.id) DESC NULLS LAST, t.id DESC`, [me]
    );
    const threads = [];
    for (const t of r.rows) threads.push({ id: t.id, my_role: t.trainer_user_id === me ? 'trainer' : 'client', with: await otherParty(pool, t, me), unread: t.unread, last_message: t.last_message });
    res.json({ threads });
  } catch (err) { fail(res, err, 'list threads'); }
};

async function threadFor(req) {
  const me = req.user.userId;
  const t = (await pool.query(`SELECT * FROM message_threads WHERE id = $1 AND (trainer_user_id = $2 OR client_user_id = $2)`, [idOf(req.params.threadId), me])).rows[0];
  if (!t) throw httpError(404, 'Thread not found');
  return t;
}

// GET /messages/threads/:threadId — every message, oldest first
const getThread = async (req, res) => {
  const me = req.user.userId;
  try {
    const t = await threadFor(req);
    const m = await pool.query(
      `SELECT id, sender_user_id = $2 AS from_me, body, created_at, read_at FROM messages WHERE thread_id = $1 ORDER BY created_at, id`, [t.id, me]
    );
    res.json({ thread: { id: t.id, my_role: t.trainer_user_id === me ? 'trainer' : 'client', with: await otherParty(pool, t, me) },
      messages: m.rows.map(x => ({ ...x, id: Number(x.id) })) });
  } catch (err) { fail(res, err, 'read thread'); }
};

// POST /messages/with/:userId  { body } — needs an active relationship with that user
const sendMessage = async (req, res) => {
  const me = req.user.userId;
  const client = await pool.connect();
  try {
    const body = V.take(V.text(req.body?.body, 'body', 4000, { required: true }));
    const other = idOf(req.params.userId);
    const pair = other ? await activePair(client, me, other) : null;
    if (!pair) throw httpError(403, 'You can message only someone you have an active trainer relationship with');
    await client.query('BEGIN');
    let t = (await client.query(`SELECT * FROM message_threads WHERE trainer_user_id = $1 AND client_user_id = $2 FOR UPDATE`, [pair.trainerId, pair.clientId])).rows[0];
    if (!t) t = (await client.query(`INSERT INTO message_threads (trainer_user_id, client_user_id) VALUES ($1,$2) ON CONFLICT (trainer_user_id, client_user_id) DO UPDATE SET trainer_user_id = EXCLUDED.trainer_user_id RETURNING *`, [pair.trainerId, pair.clientId])).rows[0];
    const m = (await client.query(`INSERT INTO messages (thread_id, sender_user_id, body) VALUES ($1,$2,$3) RETURNING id, body, created_at, read_at`, [t.id, me, body])).rows[0];
    await T.notify(client, other, 'message', `New message from ${await displayName(client, me)}`, body.length > 140 ? body.slice(0, 137) + '…' : body,
      { thread_id: t.id, message_id: Number(m.id) });
    await client.query('COMMIT');
    res.status(201).json({ thread_id: t.id, message: { ...m, id: Number(m.id), from_me: true } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'send message');
  } finally { client.release(); }
};

// PUT /messages/threads/:threadId/read — marks the other side's messages read
const markThreadRead = async (req, res) => {
  const me = req.user.userId;
  try {
    const t = await threadFor(req);
    const r = await pool.query(`UPDATE messages SET read_at = NOW() WHERE thread_id = $1 AND sender_user_id <> $2 AND read_at IS NULL RETURNING id`, [t.id, me]);
    res.json({ thread_id: t.id, marked: r.rows.length });
  } catch (err) { fail(res, err, 'mark read'); }
};

module.exports = { listThreads, getThread, sendMessage, markThreadRead, threadBetween };
