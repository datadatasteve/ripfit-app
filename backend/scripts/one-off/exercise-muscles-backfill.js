#!/usr/bin/env node
// ============================================================================
// exercise-muscles-backfill.js — WRITES exercises.muscles_primary /
// muscles_secondary / instructions (Phase 2-1)
//
// Usage (Northflank shell, repo root), after migration 041:
//   node backend/scripts/one-off/exercise-muscles-backfill.js            (dry run: report only)
//   node backend/scripts/one-off/exercise-muscles-backfill.js --write    (fills the columns)
//   … --source=/path/to/exercises.json   (a local copy instead of the URL)
//
// Source: yuhonas/free-exercise-db dist/exercises.json (Unlicense, public
// domain) — the base dataset the app's 888 exercises came from. Matches by
// name (case and spaces ignored, built-in exercises only) and maps the
// dataset's muscle names to the canonical list (backend/src/utils/muscles.js =
// the diagram's regions).
//
// Writes only where the exercise has no valid muscle mapping yet (empty, or
// names the diagram can't draw). Never touches an admin edit
// (muscles_source = 'admin'). Fills instructions only where empty. Safe to run
// again: a second --write changes nothing. Uses the app's DB_* variables.
// ============================================================================

const fs = require('fs');
const { pool } = require('../../src/config/database');
const { musclesForRecord, isCanonicalList } = require('../../src/utils/muscles');

const URL_DEFAULT = 'https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/dist/exercises.json';
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

async function loadSource() {
  const arg = process.argv.find(a => a.startsWith('--source='));
  if (arg) return JSON.parse(fs.readFileSync(arg.slice('--source='.length), 'utf8'));
  const r = await fetch(URL_DEFAULT);
  if (!r.ok) throw new Error(`${URL_DEFAULT} → HTTP ${r.status}`);
  return r.json();
}

async function main() {
  const write = process.argv.includes('--write');
  const raw = await loadSource();
  const records = Array.isArray(raw) ? raw : Object.values(raw);
  const byName = new Map();
  for (const r of records) if (r && r.name) byName.set(norm(r.name), r);

  const client = await pool.connect();
  const report = { dataset_records: records.length, db_builtin: 0, matched: 0, updated_muscles: 0, updated_instructions: 0,
    skipped_admin: 0, already_mapped: 0, no_muscles_in_dataset: 0 };
  const unmappedNames = new Map();     // dataset muscle name → count
  const unmatchedDb = [];
  try {
    await client.query('BEGIN');
    const ex = (await client.query(
      `SELECT id, name, category, muscles_primary, muscles_secondary, muscles_source, instructions FROM exercises WHERE NOT COALESCE(is_custom, FALSE) ORDER BY id`
    )).rows;
    report.db_builtin = ex.length;
    for (const e of ex) {
      const rec = byName.get(norm(e.name));
      if (!rec) { unmatchedDb.push(`${e.name} [${e.category}]`); continue; }
      report.matched++;
      const m = musclesForRecord(rec);
      for (const u of m.unmapped) unmappedNames.set(u, (unmappedNames.get(u) || 0) + 1);
      const hasValid = Array.isArray(e.muscles_primary) && e.muscles_primary.length > 0 && isCanonicalList(e.muscles_primary) && isCanonicalList(e.muscles_secondary || []);
      if (e.muscles_source === 'admin') report.skipped_admin++;
      else if (hasValid) report.already_mapped++;
      else if (!m.primary.length) report.no_muscles_in_dataset++;
      else {
        await client.query(`UPDATE exercises SET muscles_primary = $2, muscles_secondary = $3, muscles_source = 'dataset' WHERE id = $1`, [e.id, m.primary, m.secondary]);
        report.updated_muscles++;
      }
      const ins = Array.isArray(rec.instructions) ? rec.instructions.filter(s => typeof s === 'string' && s.trim()) : [];
      if (ins.length && (!Array.isArray(e.instructions) || !e.instructions.length)) {
        await client.query(`UPDATE exercises SET instructions = $2 WHERE id = $1`, [e.id, ins]);
        report.updated_instructions++;
      }
    }
    await client.query(write ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  console.log(write ? 'WROTE muscles and instructions' : 'DRY RUN (nothing written; add --write)');
  console.table(report);
  console.log('Dataset muscle names with no diagram region (exercises affected):', JSON.stringify(Object.fromEntries(unmappedNames)));
  console.log(`Built-in exercises with no dataset match (${unmatchedDb.length}):`);
  for (const n of unmatchedDb) console.log('  ' + n);
  await pool.end();
}

main().catch(err => { console.error('Backfill failed:', err); process.exit(1); });
