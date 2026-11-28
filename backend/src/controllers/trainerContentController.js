// backend/src/controllers/trainerContentController.js
// Phase 1C-2: assignments (a trainer's program or routine copied to a client)
// and demo content (programs and routines any user can read for free).
const { pool } = require('../config/database');
const V = require('../utils/validate');
const T = require('../utils/trainerAccess');
const { copyProgram, copyRoutine } = require('../utils/contentCopy');
const { expireAssignments, todayIn } = require('../utils/assignments');
const { runAs } = require('./trainerDataController');
const programController = require('./programController');
const routineController = require('./routineController');
const { displayName } = require('./trainerController');

const { httpError, idOf } = T;
function fail(res, err, what) {
  if ([400, 403, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
  console.error(`${what} error:`, err);
  return res.status(500).json({ error: `Failed to ${what}` });
}
async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

const A_SELECT = `SELECT a.*, to_char(a.ends_on, 'YYYY-MM-DD') AS ends_on_text,
                         COALESCE(cp.name, cr.name) AS name
                  FROM trainer_assignments a
                  LEFT JOIN programs cp ON cp.id = a.client_program_id
                  LEFT JOIN workout_routines cr ON cr.id = a.client_routine_id`;
const assignmentOut = a => ({
  id: a.id, kind: a.kind, name: a.name, mode: a.mode, ends_on: a.ends_on_text, status: a.status, ended_at: a.ended_at, end_reason: a.end_reason,
  source_program_id: a.source_program_id, source_routine_id: a.source_routine_id,
  client_program_id: a.client_program_id, client_routine_id: a.client_routine_id, created_at: a.created_at,
  can_start: a.status === 'active',
});

// POST /trainer/clients/:clientId/assignments  { kind: program|routine, source_id, mode: permanent|revocable, ends_on? }
// Behind requireTrainerAccess('workout'). Copies the trainer's own program or
// routine into the client's account; the trainer's original is untouched.
const createAssignment = async (req, res) => {
  const rel = req.trainerAccess.relationship;
  try {
    const b = req.body || {};
    const kind = V.take(V.oneOf(b.kind, 'kind', ['program', 'routine'], { required: true }));
    const sourceId = V.take(V.intIn(b.source_id, 'source_id', 1, 2147483647, { required: true }));
    const mode = V.take(V.oneOf(b.mode, 'mode', ['permanent', 'revocable'], { required: true }));
    const endsOn = V.take(V.dateStr(b.ends_on, 'ends_on'));
    if (endsOn && mode !== 'revocable') throw V.badRequest('Only a revocable assignment can have an end date');
    if (endsOn) {
      const tz = (await pool.query('SELECT timezone FROM users WHERE id = $1', [rel.client_user_id])).rows[0]?.timezone;
      if (endsOn < todayIn(tz)) throw V.badRequest('ends_on cannot be in the past');
    }
    const table = kind === 'program' ? 'programs' : 'workout_routines';
    const src = (await pool.query(`SELECT id FROM ${table} WHERE id = $1 AND user_id = $2`, [sourceId, rel.trainer_user_id])).rows[0];
    if (!src) throw httpError(404, `That ${kind} is not one of yours`);
    const out = await tx(async db => {
      const a = (await db.query(
        `INSERT INTO trainer_assignments (trainer_user_id, client_user_id, relationship_id, kind, source_program_id, source_routine_id, mode, ends_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [rel.trainer_user_id, rel.client_user_id, rel.id, kind, kind === 'program' ? sourceId : null, kind === 'routine' ? sourceId : null, mode, endsOn]
      )).rows[0];
      if (kind === 'program') {
        const c = await copyProgram(db, sourceId, rel.client_user_id, { assignmentId: a.id });
        await db.query(`UPDATE trainer_assignments SET client_program_id = $2 WHERE id = $1`, [a.id, c.program.id]);
      } else {
        const c = await copyRoutine(db, sourceId, rel.client_user_id, { assignmentId: a.id });
        await db.query(`UPDATE trainer_assignments SET client_routine_id = $2 WHERE id = $1`, [a.id, c.id]);
      }
      const row = (await db.query(`${A_SELECT} WHERE a.id = $1`, [a.id])).rows[0];
      await T.notify(db, rel.client_user_id, 'assignment_created', `${await displayName(db, rel.trainer_user_id)} assigned you "${row.name}"`,
        mode === 'permanent' ? 'It is yours to keep.' : (endsOn ? `Available until ${endsOn}.` : 'Your trainer can end this assignment.'),
        { assignment_id: a.id, kind, mode });
      return row;
    });
    res.status(201).json({ assignment: assignmentOut(out) });
  } catch (err) { fail(res, err, 'assign'); }
};

// GET /trainer/clients/:clientId/assignments (behind requireTrainerAccess('workout'))
const listClientAssignments = async (req, res) => {
  const rel = req.trainerAccess.relationship;
  try {
    await expireAssignments(pool, rel.client_user_id);
    const r = await pool.query(`${A_SELECT} WHERE a.trainer_user_id = $1 AND a.client_user_id = $2 ORDER BY a.id DESC`, [rel.trainer_user_id, rel.client_user_id]);
    res.json({ assignments: r.rows.map(assignmentOut) });
  } catch (err) { fail(res, err, 'list assignments'); }
};

// POST /trainer/clients/:clientId/assignments/:assignmentId/revoke — revocable only
const revokeAssignment = async (req, res) => {
  const rel = req.trainerAccess.relationship;
  try {
    await expireAssignments(pool, rel.client_user_id);
    const out = await tx(async db => {
      const a = (await db.query(
        `SELECT * FROM trainer_assignments WHERE id = $1 AND trainer_user_id = $2 AND client_user_id = $3 FOR UPDATE`,
        [idOf(req.params.assignmentId), rel.trainer_user_id, rel.client_user_id]
      )).rows[0];
      if (!a) throw httpError(404, 'Assignment not found');
      if (a.mode === 'permanent') throw httpError(409, 'A permanent assignment cannot be revoked');
      if (a.status !== 'active') throw httpError(409, 'This assignment has already ended');
      await db.query(`UPDATE trainer_assignments SET status = 'ended', ended_at = NOW(), end_reason = 'trainer' WHERE id = $1`, [a.id]);
      const row = (await db.query(`${A_SELECT} WHERE a.id = $1`, [a.id])).rows[0];
      await T.notify(db, rel.client_user_id, 'assignment_ended', `"${row.name}" is no longer available to start`,
        'Your trainer ended this assignment. Your logged workouts are kept.', { assignment_id: a.id });
      return row;
    });
    res.json({ assignment: assignmentOut(out) });
  } catch (err) { fail(res, err, 'revoke assignment'); }
};

// GET /my-trainers/assignments — what trainers assigned to me
const listMyAssignments = async (req, res) => {
  try {
    await expireAssignments(pool, req.user.userId);
    const r = await pool.query(`${A_SELECT} WHERE a.client_user_id = $1 ORDER BY a.id DESC`, [req.user.userId]);
    const names = {};
    for (const a of r.rows) if (a.trainer_user_id && !names[a.trainer_user_id]) names[a.trainer_user_id] = await displayName(pool, a.trainer_user_id);
    res.json({ assignments: r.rows.map(a => ({ ...assignmentOut(a), trainer_display_name: a.trainer_user_id ? names[a.trainer_user_id] : null })) });
  } catch (err) { fail(res, err, 'list assignments'); }
};

// ── Demo content ─────────────────────────────────────────────────────────────

// PUT /trainer/content/:kind/:id/demo  { is_demo } — kind programs | routines (the trainer's own)
const setDemo = async (req, res) => {
  try {
    const table = { programs: 'programs', routines: 'workout_routines' }[req.params.kind];
    if (!table) throw httpError(404, 'Not found');
    const flag = V.take(V.bool(req.body?.is_demo, 'is_demo'));
    if (flag === null) throw V.badRequest('is_demo must be true or false');
    const r = await pool.query(`UPDATE ${table} SET is_demo = $3 WHERE id = $1 AND user_id = $2 AND assignment_id IS NULL RETURNING id, name, is_demo`,
      [idOf(req.params.id), req.user.userId, flag]);
    if (!r.rows[0]) throw httpError(404, 'Not found among your own (non-assigned) content');
    res.json({ item: r.rows[0] });
  } catch (err) { fail(res, err, 'set demo flag'); }
};

// GET /demo/programs, /demo/routines — demo content from any trainer (any logged-in user)
function listDemo(kind) {
  const table = kind === 'programs' ? 'programs' : 'workout_routines';
  return async (req, res) => {
    try {
      const r = await pool.query(
        `SELECT t.id, t.name, t.description, t.user_id AS owner_id, t.created_at, t.updated_at
                ${kind === 'programs' ? ', t.duration_weeks, t.schedule_mode, t.workouts_per_week, t.synopsis' : ', t.primary_muscles, t.secondary_muscles, t.tags'}
         FROM ${table} t JOIN users u ON u.id = t.user_id
         WHERE t.is_demo AND u.is_trainer ORDER BY t.updated_at DESC NULLS LAST, t.id DESC`
      );
      const items = [];
      for (const x of r.rows) {
        const { owner_id, ...rest } = x;
        items.push({ ...rest, trainer_display_name: await displayName(pool, owner_id) });
      }
      res.json({ [kind]: items });
    } catch (err) { fail(res, err, 'list demo content'); }
  };
}

async function demoOwner(table, id) {
  const r = await pool.query(`SELECT t.user_id FROM ${table} t JOIN users u ON u.id = t.user_id WHERE t.id = $1 AND t.is_demo AND u.is_trainer`, [idOf(id)]);
  return r.rows[0]?.user_id || null;
}

// GET /demo/programs/:id — the program as its trainer sees it, minus journal and pauses
const getDemoProgram = async (req, res) => {
  try {
    const owner = await demoOwner('programs', req.params.id);
    if (!owner) throw httpError(404, 'Demo program not found');
    const out = await runAs(programController.getProgramById, owner, { params: { id: req.params.id } });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    const { journal, pauses, user_id, ...rest } = out.body;
    res.json({ program: rest, trainer_display_name: await displayName(pool, owner) });
  } catch (err) { fail(res, err, 'get demo program'); }
};

// GET /demo/routines/:id
const getDemoRoutine = async (req, res) => {
  try {
    const owner = await demoOwner('workout_routines', req.params.id);
    if (!owner) throw httpError(404, 'Demo routine not found');
    const out = await runAs(routineController.getRoutineById, owner, { params: { id: req.params.id } });
    if (out.status !== 200) return res.status(out.status).json(out.body);
    const body = out.body.routine ? { ...out.body, routine: { ...out.body.routine } } : { ...out.body };
    if (body.routine) delete body.routine.user_id; else delete body.user_id;
    res.json({ ...body, trainer_display_name: await displayName(pool, owner) });
  } catch (err) { fail(res, err, 'get demo routine'); }
};

module.exports = { createAssignment, listClientAssignments, revokeAssignment, listMyAssignments, setDemo, listDemo, getDemoProgram, getDemoRoutine };
