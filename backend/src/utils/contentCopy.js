// Copying a trainer's program or routine into a client's account (Phase 1C-2).
//
// L1: nothing copied programs before. A copy duplicates the program row, its
// days, the routines those days use (with their exercises and circuits), and
// the program's phases, legend and sources. Exercises are the shared catalog,
// so exercise ids are referenced, not copied. Every column is copied except
// ids, owners and timestamps, and the overrides below, so columns added later
// are copied too.

const columnCache = {};
async function columnsOf(db, table) {
  if (!columnCache[table]) {
    const r = await db.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]
    );
    columnCache[table] = r.rows;
  }
  return columnCache[table];
}

const ALWAYS_SKIP = new Set(['id', 'created_at', 'updated_at']);

/** INSERT a copy of each source row with overrides; returns the new rows (same order). */
async function copyRows(db, table, rows, overrides) {
  if (!rows.length) return [];
  const meta = (await columnsOf(db, table)).filter(c => !ALWAYS_SKIP.has(c.column_name));
  const cols = meta.map(c => c.column_name);
  const isJson = new Set(meta.filter(c => c.data_type === 'json' || c.data_type === 'jsonb').map(c => c.column_name));
  const out = [];
  for (const row of rows) {
    const o = typeof overrides === 'function' ? overrides(row) : overrides;
    const vals = cols.map(c => (c in o ? o[c] : row[c]));
    const r = await db.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      vals.map((v, i) => (isJson.has(cols[i]) && v !== null && v !== undefined ? JSON.stringify(v) : v))
    );
    out.push(r.rows[0]);
  }
  return out;
}

async function copyRoutine(db, routineId, toUserId, { assignmentId = null } = {}) {
  const src = (await db.query(`SELECT * FROM workout_routines WHERE id = $1`, [routineId])).rows[0];
  if (!src) return null;
  const [copy] = await copyRows(db, 'workout_routines', [src], {
    user_id: toUserId, source_routine_id: src.id, assignment_id: assignmentId, is_demo: false,
  });
  const exs = (await db.query(`SELECT * FROM routine_exercises WHERE routine_id = $1 ORDER BY order_index, id`, [src.id])).rows;
  await copyRows(db, 'routine_exercises', exs, { routine_id: copy.id });
  const circuits = (await db.query(`SELECT * FROM circuits WHERE routine_id = $1 ORDER BY order_index NULLS LAST, id`, [src.id])).rows;
  for (const c of circuits) {
    const [nc] = await copyRows(db, 'circuits', [c], { user_id: toUserId, routine_id: copy.id, workout_id: null, source_circuit_id: null, completed_at: null });
    const mv = (await db.query(`SELECT * FROM circuit_movements WHERE circuit_id = $1 ORDER BY order_index, id`, [c.id])).rows;
    await copyRows(db, 'circuit_movements', mv, { circuit_id: nc.id });
  }
  return copy;
}

async function copyProgram(db, programId, toUserId, { assignmentId = null } = {}) {
  const src = (await db.query(`SELECT * FROM programs WHERE id = $1`, [programId])).rows[0];
  if (!src) return null;
  const [copy] = await copyRows(db, 'programs', [src], {
    user_id: toUserId, source_program_id: src.id, assignment_id: assignmentId, is_demo: false,
    status: 'draft', start_date: null, is_pinned: false, pinned_at: null,
  });
  const days = (await db.query(`SELECT * FROM program_routines WHERE program_id = $1 ORDER BY week_number, day_of_week, order_index, id`, [src.id])).rows;
  const routineMap = new Map();
  for (const d of days) {
    if (d.routine_id && !routineMap.has(d.routine_id)) {
      const r = await copyRoutine(db, d.routine_id, toUserId, { assignmentId });
      routineMap.set(d.routine_id, r ? r.id : null);
    }
  }
  await copyRows(db, 'program_routines', days, d => ({ program_id: copy.id, routine_id: d.routine_id ? routineMap.get(d.routine_id) : null }));
  for (const t of ['program_phases', 'program_legend_items', 'program_sources']) {
    const rows = (await db.query(`SELECT * FROM ${t} WHERE program_id = $1 ORDER BY order_index, id`, [src.id])).rows;
    await copyRows(db, t, rows, { program_id: copy.id });
  }
  return { program: copy, routines: [...routineMap.values()].filter(Boolean) };
}

module.exports = { copyRoutine, copyProgram, copyRows, columnsOf };
