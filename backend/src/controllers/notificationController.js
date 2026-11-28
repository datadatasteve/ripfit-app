// backend/src/controllers/notificationController.js
// Phase 1C-1: in-app notifications (no email, no push). Each user reads only their own.
const { pool } = require('../config/database');
const { idOf } = require('../utils/trainerAccess');
const { retentionTick } = require('../utils/retention');

const out = r => ({ id: Number(r.id), type: r.type, title: r.title, body: r.body, data: r.data, created_at: r.created_at, read_at: r.read_at, read: !!r.read_at });

// GET /notifications?unread=true&limit=
async function listNotifications(req, res) {
  try {
    const uid = req.user.userId;
    await retentionTick();   // 30-day clock reminders and deletions (Phase 1C-1)
    const unread = req.query.unread === 'true';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const r = await pool.query(
      `SELECT * FROM notifications WHERE user_id = $1 AND ($2::boolean IS FALSE OR read_at IS NULL) ORDER BY created_at DESC, id DESC LIMIT $3`,
      [uid, unread, limit]
    );
    const c = await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [uid]);
    res.json({ unread_count: c.rows[0].n, notifications: r.rows.map(out) });
  } catch (err) {
    console.error('list notifications error:', err);
    res.status(500).json({ error: 'Failed to list notifications' });
  }
}

// PUT /notifications/:id/read
async function markRead(req, res) {
  try {
    const id = idOf(req.params.id);
    const r = id ? await pool.query(
      `UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = $1 AND user_id = $2 RETURNING *`, [id, req.user.userId]
    ) : { rows: [] };
    if (!r.rows[0]) return res.status(404).json({ error: 'Notification not found' });
    res.json({ notification: out(r.rows[0]) });
  } catch (err) {
    console.error('mark read error:', err);
    res.status(500).json({ error: 'Failed to mark notification read' });
  }
}

// PUT /notifications/read-all
async function markAllRead(req, res) {
  try {
    const r = await pool.query(`UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL RETURNING id`, [req.user.userId]);
    res.json({ marked: r.rows.length });
  } catch (err) {
    console.error('mark all read error:', err);
    res.status(500).json({ error: 'Failed to mark notifications read' });
  }
}

module.exports = { listNotifications, markRead, markAllRead };
