// Assignment rules (Phase 1C-2).
// A revocable assignment ends on its end date (the client's calendar date is
// past ends_on), when the trainer revokes it, or when the relationship is
// revoked. Permanent ones never end. After it ends the client keeps the copy
// and all logged history, but cannot start (or activate) it again.
const { todayIn } = require('./programSchedule');

const ENDED_MESSAGE = 'Your trainer\'s assignment of this has ended, so it can\'t be started again. Your logged workouts are kept.';

/** Marks revocable assignments past their end date as ended (by date). */
async function expireAssignments(db, clientId = null) {
  const r = await db.query(
    `UPDATE trainer_assignments a SET status = 'ended', ended_at = NOW(), end_reason = 'date'
     FROM users u
     WHERE u.id = a.client_user_id AND a.status = 'active' AND a.mode = 'revocable' AND a.ends_on IS NOT NULL
       AND a.ends_on < (NOW() AT TIME ZONE COALESCE(u.timezone, 'UTC'))::date
       AND ($1::int IS NULL OR a.client_user_id = $1)
     RETURNING a.id`,
    [clientId]
  );
  return r.rows.length;
}

/** null when the program / routine may be started; else the 409 message. */
async function assignmentBlock(db, { programId = null, routineId = null, userId }) {
  await expireAssignments(db, userId);
  const ids = [];
  if (programId) {
    const p = await db.query(`SELECT assignment_id FROM programs WHERE id = $1`, [programId]);
    if (p.rows[0]?.assignment_id) ids.push(p.rows[0].assignment_id);
  }
  if (routineId) {
    const r = await db.query(`SELECT assignment_id FROM workout_routines WHERE id = $1`, [routineId]);
    if (r.rows[0]?.assignment_id) ids.push(r.rows[0].assignment_id);
  }
  if (!ids.length) return null;
  const a = await db.query(`SELECT 1 FROM trainer_assignments WHERE id = ANY($1::int[]) AND status = 'ended'`, [ids]);
  return a.rows.length ? ENDED_MESSAGE : null;
}

/** On relationship revoke: revocable assignments end, permanent ones stay. */
async function endAssignmentsForRelationship(db, relationshipId) {
  const r = await db.query(
    `UPDATE trainer_assignments SET status = 'ended', ended_at = NOW(), end_reason = 'relationship_revoked'
     WHERE relationship_id = $1 AND status = 'active' AND mode = 'revocable' RETURNING id`,
    [relationshipId]
  );
  return r.rows.map(x => x.id);
}

module.exports = { expireAssignments, assignmentBlock, endAssignmentsForRelationship, ENDED_MESSAGE, todayIn };
