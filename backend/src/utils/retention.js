// Retained anonymized copies and their 30-day deletion clock (Phase 1C-1).
//
// A copy is made on revoke (what the trainer could see at that moment) and on
// every trainer export. It holds only anonymized data (clientCopy.js) and is
// not linked to the client's user id. retentionTick() runs on reads (the
// notification list and the trainer / client relationship lists), since the
// app has no scheduler:
//   - at 15, 7 and 1 days left, one in-app reminder to the trainer and to the
//     client (if several thresholds passed since the last tick, only the most
//     urgent is sent);
//   - at 30 days, data is deleted (set to NULL) and both are told. The row
//     stays as a dated record with no content.
const { pool } = require('../config/database');
const { buildClientCopy } = require('./clientCopy');
const { notify } = require('./trainerAccess');

const RETENTION_DAYS = 30;
const REMINDER_DAYS = [15, 7, 1];
const DAY_MS = 864e5;

async function makeRetainedCopy(db, rel, categories, reason) {
  const data = await buildClientCopy(db, rel.client_user_id, categories, { anonymize: true });
  const r = await db.query(
    `INSERT INTO retained_client_copies (relationship_id, trainer_user_id, subject_label, reason, categories, data, delete_after)
     VALUES ($1,$2,$3,$4,$5,$6, NOW() + ($7 || ' days')::interval) RETURNING *`,
    [rel.id, rel.trainer_user_id, `Former client #${rel.id}`, reason, categories, JSON.stringify(data), String(RETENTION_DAYS)]
  );
  return r.rows[0];
}

const daysLeft = row => Math.max(0, Math.ceil((new Date(row.delete_after).getTime() - Date.now()) / DAY_MS));

let running = null;
async function retentionTick(db = pool) {
  if (running) return running;              // one tick at a time per process
  running = (async () => {
    const open = (await db.query(
      `SELECT c.*, r.client_user_id FROM retained_client_copies c LEFT JOIN trainer_client_relationships r ON r.id = c.relationship_id
       WHERE c.deleted_at IS NULL ORDER BY c.id`
    )).rows;
    const out = { reminders: 0, deleted: 0 };
    for (const c of open) {
      const who = [c.trainer_user_id, c.client_user_id].filter(Boolean);
      const what = c.reason === 'export' ? 'An anonymized copy kept after a trainer export' : 'An anonymized copy kept after the relationship ended';
      if (new Date(c.delete_after).getTime() <= Date.now()) {
        const d = await db.query(`UPDATE retained_client_copies SET data = NULL, deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [c.id]);
        if (d.rows.length) {
          out.deleted++;
          for (const u of who) await notify(db, u, 'retained_copy_deleted', `${what} (${c.subject_label}) has been deleted`, '30 days have passed.', { retained_copy_id: c.id });
        }
        continue;
      }
      const left = daysLeft(c);
      const due = REMINDER_DAYS.filter(t => left <= t && !c.reminders_sent.includes(t));
      if (!due.length) continue;
      const most = Math.min(...due);
      const sent = [...new Set([...c.reminders_sent, ...REMINDER_DAYS.filter(t => t >= most)])].sort((a, b) => b - a);
      const u = await db.query(`UPDATE retained_client_copies SET reminders_sent = $2 WHERE id = $1 AND deleted_at IS NULL AND NOT ($3 = ANY(reminders_sent)) RETURNING id`, [c.id, sent, most]);
      if (!u.rows.length) continue;
      out.reminders++;
      for (const x of who) {
        await notify(db, x, 'retained_copy_reminder', `${what} (${c.subject_label}) will be deleted in ${most} day${most === 1 ? '' : 's'}`,
          'Export it before then if you need it.', { retained_copy_id: c.id, days_left: most, delete_after: c.delete_after });
      }
    }
    return out;
  })();
  try { return await running; } finally { running = null; }
}

function copyMeta(row) {
  return {
    id: row.id, subject_label: row.subject_label, reason: row.reason, categories: row.categories,
    created_at: row.created_at, delete_after: row.delete_after, days_left: row.deleted_at ? 0 : daysLeft(row),
    reminders_sent: row.reminders_sent, deleted_at: row.deleted_at, available: !row.deleted_at,
  };
}

module.exports = { makeRetainedCopy, retentionTick, copyMeta, RETENTION_DAYS, REMINDER_DAYS };
