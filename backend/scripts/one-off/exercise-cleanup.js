#!/usr/bin/env node
// ============================================================================
// exercise-cleanup.js — WRITES exercises.equipment_type / subcategory and
// global exercise_aliases (Phase 2-1)
//
// Usage (Northflank shell, repo root), after migration 041 and AFTER
// exercise-muscles-backfill.js --write (the Legs step reads the muscles):
//   node backend/scripts/one-off/exercise-cleanup.js            (dry run: report only)
//   node backend/scripts/one-off/exercise-cleanup.js --write
//
//  1. Equipment: one canonical spelling per type (backend/src/utils/equipment.js;
//     the first nine match the Exercise Browser's filters). Values with no
//     known spelling (e.g. Treadmill) are left alone and listed.
//  2. Legs subcategory: Legs exercises with no subcategory get Quads,
//     Hamstrings, Glutes, Calves, Adductors or Abductors, from the first
//     primary muscle, else from the name. The rest are listed.
//  3. Starter aliases: at most 50 well-known synonyms, stored as global
//     aliases (exercise_aliases, user_id NULL). Added only when the target
//     exercise exists under exactly that name; missing targets are listed.
// Safe to run again: a second --write changes nothing.
// ============================================================================

const { pool } = require('../../src/config/database');
const { canonicalEquipment } = require('../../src/utils/equipment');

const LEGS_BY_MUSCLE = { quadriceps: 'Quads', hamstring: 'Hamstrings', gluteal: 'Glutes', calves: 'Calves', adductor: 'Adductors', abductors: 'Abductors' };
const LEGS_BY_NAME = [
  [/calf|calves/i, 'Calves'],
  [/hip thrust|glute|bridge|kickback/i, 'Glutes'],
  [/adduct/i, 'Adductors'],
  [/abduct/i, 'Abductors'],
  [/leg curl|hamstring|romanian|rdl|stiff[- ]leg|good morning|nordic/i, 'Hamstrings'],
  [/squat|lunge|leg press|leg extension|step[- ]up|split squat|hack/i, 'Quads'],
];

// alias → exercise name(s) it means (the first one that exists is used)
const STARTER_ALIASES = [
  ['Mason twist', ['Russian Twist']],
  ['Press-up', ['Pushups']],
  ['Push-up', ['Pushups']],
  ['Pull-up', ['Pullups']],
  ['Chin-up', ['Chin-Up']],
  ['RDL', ['Romanian Deadlift']],
  ['Stiff-leg deadlift', ['Stiff-Legged Barbell Deadlift']],
  ['Back squat', ['Barbell Squat']],
  ['Military press', ['Standing Military Press']],
  ['OHP', ['Standing Military Press', 'Barbell Shoulder Press']],
  ['Overhead press', ['Standing Military Press', 'Barbell Shoulder Press']],
  ['Skull crusher', ['EZ-Bar Skullcrusher', 'Lying Triceps Press']],
  ['Lateral raise', ['Side Lateral Raise']],
  ['Lat raise', ['Side Lateral Raise']],
  ['Hip thrust', ['Barbell Hip Thrust']],
  ['Shrug', ['Barbell Shrug']],
  ['Back extension', ['Hyperextensions (Back Extensions)']],
  ['Hyperextension', ['Hyperextensions (Back Extensions)']],
  ['Hamstring curl', ['Lying Leg Curls']],
  ['Leg curl', ['Lying Leg Curls']],
  ['Leg extension', ['Leg Extensions']],
  ['Calf raise', ['Standing Calf Raises']],
  ['Bent-over row', ['Bent Over Barbell Row']],
  ['Barbell row', ['Bent Over Barbell Row']],
  ['Sit-up', ['Sit-Up']],
  ['Crunch', ['Crunches']],
  ['Bench press', ['Barbell Bench Press - Medium Grip']],
  ['Flat bench press', ['Barbell Bench Press - Medium Grip']],
  ["Farmer's carry", ["Farmer's Walk"]],
  ['Farmer carry', ["Farmer's Walk"]],
  ['Front plank', ['Plank']],
  ['Glute bridge', ['Butt Lift (Bridge)']],
  ['Hip bridge', ['Butt Lift (Bridge)']],
  ['Triceps dip', ['Dips - Triceps Version']],
  ['Australian pull-up', ['Inverted Row']],
  ['Body row', ['Inverted Row']],
  ['Arnold press', ['Arnold Dumbbell Press']],
  ['Pec deck', ['Butterfly']],
  ['Chest fly', ['Dumbbell Flyes']],
  ['Mountain climber', ['Mountain Climbers']],
  ['Good morning', ['Good Morning']],
  ['Rope pushdown', ['Triceps Pushdown - Rope Attachment']],
  ['Preacher curl', ['Preacher Curl']],
  ['Hammer curl', ['Hammer Curls']],
  ['Cable fly', ['Cable Crossover']],
  ['Lat pull-down', ['Wide-Grip Lat Pulldown']],
  ['Front squat', ['Front Barbell Squat']],
  ['Sumo deadlift', ['Sumo Deadlift']],
  ['Box jump', ['Front Box Jump']],
  ['Jumping jack', ['Jumping Jacks']],
];

async function main() {
  const write = process.argv.includes('--write');
  if (STARTER_ALIASES.length > 50) throw new Error('At most 50 starter aliases');
  const client = await pool.connect();
  const equipMerged = {}; const equipUnknown = {};
  const legsSet = {}; const legsLeft = [];
  const aliasAdded = []; const aliasExisting = []; const aliasMissing = [];
  try {
    await client.query('BEGIN');
    // 1. Equipment
    const eq = (await client.query(`SELECT id, equipment_type FROM exercises WHERE equipment_type IS NOT NULL`)).rows;
    for (const e of eq) {
      const c = canonicalEquipment(e.equipment_type);
      if (!c) { equipUnknown[e.equipment_type] = (equipUnknown[e.equipment_type] || 0) + 1; continue; }
      if (c !== e.equipment_type) {
        const k = `${e.equipment_type} → ${c}`;
        equipMerged[k] = (equipMerged[k] || 0) + 1;
        await client.query(`UPDATE exercises SET equipment_type = $2 WHERE id = $1`, [e.id, c]);
      }
    }
    // 2. Legs subcategory
    const legs = (await client.query(
      `SELECT id, name, muscles_primary FROM exercises WHERE category = 'Legs' AND NULLIF(btrim(subcategory), '') IS NULL ORDER BY name`
    )).rows;
    for (const e of legs) {
      let sub = (e.muscles_primary || []).map(m => LEGS_BY_MUSCLE[m]).find(Boolean) || null;
      if (!sub) sub = (LEGS_BY_NAME.find(([re]) => re.test(e.name)) || [])[1] || null;
      if (!sub) { legsLeft.push(e.name); continue; }
      legsSet[sub] = (legsSet[sub] || 0) + 1;
      await client.query(`UPDATE exercises SET subcategory = $2 WHERE id = $1`, [e.id, sub]);
    }
    // 3. Starter aliases (global)
    for (const [alias, targets] of STARTER_ALIASES) {
      let target = null;
      for (const t of targets) {
        const r = await client.query(`SELECT id, name FROM exercises WHERE lower(name) = lower($1) AND NOT COALESCE(is_custom, FALSE) ORDER BY id LIMIT 1`, [t]);
        if (r.rows[0]) { target = r.rows[0]; break; }
      }
      if (!target) { aliasMissing.push(`${alias} → ${targets.join(' / ')}`); continue; }
      const has = await client.query(`SELECT 1 FROM exercise_aliases WHERE user_id IS NULL AND exercise_id = $1 AND lower(alias) = lower($2)`, [target.id, alias]);
      if (has.rows.length) { aliasExisting.push(`${alias} → ${target.name}`); continue; }
      await client.query(`INSERT INTO exercise_aliases (exercise_id, user_id, alias) VALUES ($1, NULL, $2)`, [target.id, alias]);
      aliasAdded.push(`${alias} → ${target.name}`);
    }
    await client.query(write ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  console.log(write ? 'WROTE cleanup' : 'DRY RUN (nothing written; add --write)');
  console.log('Equipment merged (from → to: rows):', JSON.stringify(equipMerged));
  console.log('Equipment left as is (no canonical spelling):', JSON.stringify(equipUnknown));
  console.log('Legs subcategory set:', JSON.stringify(legsSet));
  console.log(`Legs exercises left without a subcategory (${legsLeft.length}):`, JSON.stringify(legsLeft));
  console.log(`Aliases added (${aliasAdded.length}):`); for (const a of aliasAdded) console.log('  ' + a);
  console.log(`Aliases already there (${aliasExisting.length}):`); for (const a of aliasExisting) console.log('  ' + a);
  console.log(`Aliases skipped, target not found (${aliasMissing.length}):`); for (const a of aliasMissing) console.log('  ' + a);
  await pool.end();
}

main().catch(err => { console.error('Cleanup failed:', err); process.exit(1); });
