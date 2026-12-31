#!/usr/bin/env node
/**
 * Phase 2-2 content seeding (build doc section 02.3–02.7).
 *
 *   node backend/scripts/one-off/seed-content-2-2.js [--dry-run] [--only=yoga,pilates,conditioning,stretches,base,circuits]
 *
 * Rerunnable: exercises are matched on lowercased name and never duplicated;
 * existing rows are never modified. Everything inserted here starts as
 * review_status = 'draft' so the owner can approve it in Admin → Coverage.
 *
 * Sources (see dec-build/2-2-license-check-log.md for the full vet):
 *  - yoga / pilates / conditioning / base versions: original RipFit content,
 *    generated for this run (data/*.json in this folder).
 *  - stretches: longhaul-fitness/exercises flexibility.json (MIT, © 2023
 *    Longhaul Fitness), fetched at run time; attribution required and stored
 *    per exercise for the Credits page and the detail-page line.
 *  - starter circuits: original compositions built only from exercises that
 *    already exist, seeded as demo content (1C-2 pattern) in a demo routine.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { pool } = require('../../src/config/database');

const DRY_RUN = process.argv.includes('--dry-run');
const onlyArg = (process.argv.find(a => a.startsWith('--only=')) || '').split('=')[1];
const ONLY = onlyArg ? onlyArg.split(',').map(s => s.trim()) : null;
const wanted = name => !ONLY || ONLY.includes(name);

const DATA_DIR = path.join(__dirname, 'data');
const LONGHAUL_URL = 'https://raw.githubusercontent.com/longhaul-fitness/exercises/main/flexibility.json';
const LONGHAUL_CACHE = path.join(DATA_DIR, 'longhaul-flexibility.json');

const ORIGINAL_SOURCE = {
  source_name: 'RipFit original content',
  source_url: null,
  source_license: 'RipFit original (generated for the app)',
  source_author: 'RipFit',
  attribution_text: null,
};
const LONGHAUL_SOURCE = {
  source_name: 'longhaul-fitness/exercises',
  source_url: 'https://github.com/longhaul-fitness/exercises',
  source_license: 'MIT',
  source_author: 'Longhaul Fitness',
  attribution_text: 'Stretch data: longhaul-fitness/exercises (MIT License, © 2023 Longhaul Fitness)',
};

// longhaul muscle names → canonical slugs (frontend/src/muscles.js).
// rotator cuff has no canonical region; nearest is the matching deltoid.
const LONGHAUL_MUSCLES = {
  'lower back': 'lower-back', glute: 'gluteal', hamstring: 'hamstring', trap: 'trapezius',
  oblique: 'obliques', 'shoulder - back': 'back-deltoids', 'shoulder - front': 'front-deltoids',
  quad: 'quadriceps', calf: 'calves', chest: 'chest', lat: 'upper-back', bicep: 'biceps',
  tricep: 'triceps', 'forearm - inner': 'forearm', 'forearm - outer': 'forearm',
  'thigh - outer': 'abductors', 'thigh - inner': 'adductor', abdominal: 'abs',
  'rotator cuff - front': 'front-deltoids', 'rotator cuff - back': 'back-deltoids', neck: 'neck',
};

const CANONICAL = new Set([
  'trapezius', 'upper-back', 'lower-back', 'chest', 'biceps', 'triceps', 'forearm',
  'front-deltoids', 'back-deltoids', 'abs', 'obliques', 'adductor', 'abductors',
  'hamstring', 'quadriceps', 'calves', 'gluteal', 'neck',
]);

function mapMuscles(list, mapper) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const k = String(raw || '').trim().toLowerCase();
    if (!k) continue;
    const mapped = mapper ? mapper(k) : (CANONICAL.has(k) ? k : null);
    if (mapped && CANONICAL.has(mapped) && !out.includes(mapped)) out.push(mapped);
  }
  return out;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode !== 200) return reject(new Error(`${url} → HTTP ${res.statusCode}`));
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

function readData(file) {
  const p = path.join(DATA_DIR, file);
  if (!fs.existsSync(p)) { console.log(`  (missing data file ${file} — skipped)`); return null; }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function countsByCategory(label) {
  const { rows } = await pool.query(
    `SELECT COALESCE(category, '(none)') AS category, COUNT(*)::int AS n FROM exercises GROUP BY 1 ORDER BY 1`);
  console.log(`\n${label}:`);
  for (const r of rows) console.log(`  ${r.category}: ${r.n}`);
  const { rows: [t] } = await pool.query(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE review_status='draft')::int AS drafts FROM exercises`);
  console.log(`  total: ${t.n} (draft: ${t.drafts})`);
  return rows;
}

async function existingNames() {
  const { rows } = await pool.query(`SELECT lower(name) AS n FROM exercises`);
  return new Set(rows.map(r => r.n));
}

/** Insert one exercise row if its lowercased name is not present. Returns 'inserted' | 'exists' | 'dry'. */
async function insertExercise(ex, source, existing) {
  const key = String(ex.name || '').trim().toLowerCase();
  if (!key) throw new Error('exercise without a name');
  if (existing.has(key)) return 'exists';
  if (DRY_RUN) return 'dry';
  const primary = mapMuscles(ex.muscles_primary);
  let secondary = mapMuscles(ex.muscles_secondary).filter(m => !primary.includes(m));
  await pool.query(
    `INSERT INTO exercises (name, description, category, subcategory, equipment_type, level,
                            muscles_primary, muscles_secondary, instructions,
                            source_name, source_url, source_license, source_author, attribution_text,
                            review_status, is_custom, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft',FALSE,'admin')`,
    [String(ex.name).trim(), ex.description || null, ex.category || null, ex.subcategory || null,
     ex.equipment_type || null, ex.level || null, primary, secondary,
     Array.isArray(ex.instructions) ? ex.instructions : null,
     source.source_name, source.source_url, source.source_license, source.source_author, source.attribution_text]);
  existing.add(key);
  return 'inserted';
}

// ── 1. Generated content files (yoga, pilates, conditioning, base versions) ──

const GENERATED_FILES = {
  yoga: { file: 'yoga-entries.json', label: 'Yoga' },
  pilates: { file: 'pilates-entries.json', label: 'Pilates' },
  conditioning: { file: 'conditioning-entries.json', label: 'Conditioning' },
  base: { file: 'base-versions.json', label: 'Base versions' },
};

async function seedGenerated(key) {
  const { file, label } = GENERATED_FILES[key];
  const entries = readData(file);
  if (!entries) return;
  const existing = await existingNames();
  const report = { inserted: 0, exists: 0, dry: 0, invalid: [] };
  for (const ex of entries) {
    const problems = [];
    if (!ex.name) problems.push('no name');
    for (const m of [...(ex.muscles_primary || []), ...(ex.muscles_secondary || [])]) {
      if (!CANONICAL.has(String(m).toLowerCase())) problems.push(`bad muscle "${m}"`);
    }
    if (problems.length) { report.invalid.push(`${ex.name || '?'}: ${problems.join(', ')}`); continue; }
    const r = await insertExercise(ex, ORIGINAL_SOURCE, existing);
    report[r]++;
  }
  console.log(`\n${label}: ${report.inserted} inserted, ${report.exists} already present, ${report.dry} would insert${DRY_RUN ? ' (dry run)' : ''}`);
  if (report.invalid.length) console.log(`  INVALID (not inserted):\n    ${report.invalid.join('\n    ')}`);
}

// ── 2. Stretches from longhaul-fitness/exercises (MIT) ──

async function seedStretches() {
  let data;
  try {
    data = await fetchJson(LONGHAUL_URL);
    fs.writeFileSync(LONGHAUL_CACHE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.log(`\nStretches: fetch failed (${err.message}); trying cache`);
    if (!fs.existsSync(LONGHAUL_CACHE)) { console.log('  no cache either — skipped'); return; }
    data = JSON.parse(fs.readFileSync(LONGHAUL_CACHE, 'utf8'));
  }
  const existing = await existingNames();
  const report = { inserted: 0, exists: 0, dry: 0, unmapped: new Set() };
  for (const ex of data) {
    const primary = mapMuscles(ex.primaryMuscles, k => LONGHAUL_MUSCLES[k] || (CANONICAL.has(k) ? k : null));
    const secondary = mapMuscles(ex.secondaryMuscles, k => LONGHAUL_MUSCLES[k] || (CANONICAL.has(k) ? k : null));
    for (const m of [...(ex.primaryMuscles || []), ...(ex.secondaryMuscles || [])]) {
      const k = String(m).trim().toLowerCase();
      if (k && !LONGHAUL_MUSCLES[k] && !CANONICAL.has(k)) report.unmapped.add(k);
    }
    const row = {
      name: ex.name,
      category: 'Stretch',
      subcategory: 'Stretch',
      equipment_type: /foam roller/i.test(ex.name) ? 'Foam Roller' : /band/i.test(ex.name) ? 'Resistance Band' : /bench/i.test(ex.name) ? 'Bench' : /dowel/i.test(ex.name) ? 'Other' : 'Mat',
      level: null,
      muscles_primary: primary,
      muscles_secondary: secondary.filter(m => !primary.includes(m)),
      description: ex.notes || null,
      instructions: Array.isArray(ex.steps) ? ex.steps : null,
    };
    const r = await insertExercise(row, LONGHAUL_SOURCE, existing);
    report[r]++;
  }
  console.log(`\nStretches (longhaul, MIT): ${report.inserted} inserted, ${report.exists} already present, ${report.dry} would insert${DRY_RUN ? ' (dry run)' : ''}`);
  if (report.unmapped.size) console.log(`  unmapped muscle names (dropped): ${[...report.unmapped].join(', ')}`);
}

// ── 3. Base versions (missing plain movements) ──
// base-versions.json is produced by the N2 audit (variants without a base);
// same shape as the generated files.
async function seedBase() { await seedGenerated('base'); }

// ── 4. Starter circuits (demo content, 1C-2 pattern) ──

const ROUTINE_NAME = 'Starter Circuits';

async function seedCircuits() {
  const circuits = readData('circuits.json');
  if (!circuits) return;
  // Demo content is owned by a trainer (GET /demo/routines filters on is_trainer).
  const { rows: owners } = await pool.query(
    `SELECT id, email FROM users WHERE is_trainer ORDER BY id LIMIT 1`);
  let owner = owners[0];
  if (!owner) {
    const admins = await pool.query(`SELECT id, email FROM users WHERE is_admin ORDER BY id LIMIT 1`);
    if (admins.rows[0]) {
      console.log('\nCircuits: no trainer user; skipping (demo content requires a trainer owner).');
      console.log(`  First admin: ${admins.rows[0].email}. Mark that user is_trainer and re-run, or seed manually.`);
      return;
    }
    console.log('\nCircuits: no trainer or admin user — skipped.');
    return;
  }
  // Demo routine (idempotent by name + owner).
  let routine = (await pool.query(
    `SELECT id FROM workout_routines WHERE user_id = $1 AND name = $2 AND is_demo`, [owner.id, ROUTINE_NAME])).rows[0];
  if (!routine && !DRY_RUN) {
    routine = (await pool.query(
      `INSERT INTO workout_routines (user_id, name, description, is_demo)
       VALUES ($1, $2, $3, TRUE) RETURNING id`,
      [owner.id, ROUTINE_NAME, 'Ten beginner-to-intermediate starter circuits. Demo content — read by every user.'])
    ).rows[0];
  }
  if (!routine) { console.log('\nCircuits: dry run — would create demo routine + circuits.'); return; }

  const existing = await existingNames();
  let inserted = 0, exists = 0, skippedMovements = [];
  for (const c of circuits) {
    const dupe = await pool.query(
      `SELECT id FROM circuits WHERE routine_id = $1 AND lower(name) = lower($2)`, [routine.id, c.name]);
    if (dupe.rows[0]) { exists++; continue; }
    if (DRY_RUN) { inserted++; continue; }
    const ins = await pool.query(
      `INSERT INTO circuits (user_id, routine_id, name, logging_mode, rounds, work_seconds, rest_seconds, order_index, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [owner.id, routine.id, c.name, c.logging_mode, c.rounds ?? null, c.work_seconds ?? null,
       c.rest_seconds ?? null, c.order_index ?? null, c.notes ?? null]);
    const circuitId = ins.rows[0].id;
    let order = 1;
    for (const mv of c.movements || []) {
      const exId = (await pool.query(`SELECT id FROM exercises WHERE lower(name) = lower($1)`, [mv.exercise])).rows[0]?.id;
      if (!exId) { skippedMovements.push(`${c.name}: "${mv.exercise}" (not found)`); continue; }
      await pool.query(
        `INSERT INTO circuit_movements (circuit_id, exercise_id, order_index, target_reps, target_seconds, notes)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [circuitId, exId, order++, mv.target_reps ?? null, mv.target_seconds ?? null, mv.notes ?? null]);
    }
    inserted++;
  }
  console.log(`\nStarter circuits: ${inserted} inserted, ${exists} already present, demo routine id ${routine.id} (owner ${owner.email})`);
  if (skippedMovements.length) console.log(`  movements skipped (exercise not found):\n    ${skippedMovements.join('\n    ')}`);
}

// ── main ──

(async () => {
  console.log(DRY_RUN ? '=== DRY RUN — no writes ===' : '=== seed-content-2-2 ===');
  await countsByCategory('Counts BEFORE');
  if (wanted('yoga')) await seedGenerated('yoga');
  if (wanted('pilates')) await seedGenerated('pilates');
  if (wanted('conditioning')) await seedGenerated('conditioning');
  if (wanted('stretches')) await seedStretches();
  if (wanted('base')) await seedBase();
  if (wanted('circuits')) await seedCircuits();
  await countsByCategory('Counts AFTER');
  await pool.end();
})().catch(err => { console.error(err); process.exit(1); });
