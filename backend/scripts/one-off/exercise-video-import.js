#!/usr/bin/env node
// ============================================================================
// exercise-video-import.js — WRITES exercises.video_url_male / _female and
// instructions (Phase 2-1)
//
// Usage (Northflank shell, repo root), after migration 041:
//   node backend/scripts/one-off/exercise-video-import.js --source=<url or file>            (dry run)
//   node backend/scripts/one-off/exercise-video-import.js --source=<url or file> --write
//
// For a video set that extends free-exercise-db: a JSON list of records with
// `name` and video links (video_url_male / video_url_female, or videoUrlMale /
// videoUrlFemale, or videos: { male, female }), and optional `instructions`.
// Phase 2-1 could not reach the expected fork (free-exercise-db-with-videos,
// under both owner names): both GitHub pages answered 404, so no source is
// built in. Pass --source once a verified, licensed copy exists.
//
// Matching (built-in exercises only):
//   confident  — same name ignoring case, spaces and punctuation (and a
//                trailing "s"), with exactly one candidate → imported
//   uncertain  — every word matches but the order or extra words differ, or
//                several candidates → listed, NOT imported
//   unmatched  — listed
// Every link is checked with the same rule as the admin screen. Only empty
// video columns are filled (an existing link is never replaced), and
// instructions only where empty. Safe to run again: nothing changes.
// ============================================================================

const fs = require('fs');
const { pool } = require('../../src/config/database');
const { checkVideoLink } = require('../../src/utils/videoLink');

const key = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(w => w.replace(/s$/, '')).join(' ');
const words = s => new Set(key(s).split(' ').filter(Boolean));

async function loadSource() {
  const arg = process.argv.find(a => a.startsWith('--source='));
  if (!arg) throw new Error('Pass --source=<url or file> (no default: the expected fork was not reachable in Phase 2-1)');
  const src = arg.slice('--source='.length);
  if (/^https?:\/\//.test(src)) {
    const r = await fetch(src);
    if (!r.ok) throw new Error(`${src} → HTTP ${r.status}`);
    return r.json();
  }
  return JSON.parse(fs.readFileSync(src, 'utf8'));
}

function linksOf(rec) {
  return {
    male: rec.video_url_male || rec.videoUrlMale || rec.videos?.male || null,
    female: rec.video_url_female || rec.videoUrlFemale || rec.videos?.female || null,
  };
}

async function main() {
  const write = process.argv.includes('--write');
  const raw = await loadSource();
  const records = Array.isArray(raw) ? raw : Object.values(raw);
  const client = await pool.connect();
  const out = { confident: [], uncertain: [], unmatched: [], bad_link: [], filled: 0, already_had_video: 0 };
  try {
    await client.query('BEGIN');
    const ex = (await client.query(`SELECT id, name, video_url_male, video_url_female, instructions FROM exercises WHERE NOT COALESCE(is_custom, FALSE)`)).rows;
    const byKey = new Map();
    for (const e of ex) { const k = key(e.name); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(e); }
    for (const rec of records) {
      if (!rec || !rec.name) continue;
      const { male, female } = linksOf(rec);
      const exact = byKey.get(key(rec.name)) || [];
      let target = null;
      if (exact.length === 1) target = exact[0];
      else {
        const w = words(rec.name);
        const cands = exact.length > 1 ? exact : ex.filter(e => { const x = words(e.name); return x.size === w.size ? false : [...w].every(t => x.has(t)) || [...x].every(t => w.has(t)); });
        const sameWords = ex.filter(e => { const x = words(e.name); return x.size === w.size && [...w].every(t => x.has(t)); });
        const all = [...new Set([...cands, ...sameWords])];
        if (all.length) { out.uncertain.push(`${rec.name} ≈ ${all.slice(0, 3).map(e => e.name).join(' | ')}`); continue; }
        out.unmatched.push(rec.name); continue;
      }
      const m = checkVideoLink(male, 'male'), f = checkVideoLink(female, 'female');
      if (m.error || f.error || (!m.value && !f.value)) { out.bad_link.push(`${rec.name}: ${m.error || f.error || 'no video link'}`); continue; }
      out.confident.push(`${rec.name} → ${target.name}`);
      const setMale = !target.video_url_male && m.value ? m.value : null;
      const setFemale = !target.video_url_female && f.value ? f.value : null;
      if (!setMale && !setFemale) { out.already_had_video++; continue; }
      const ins = Array.isArray(rec.instructions) && rec.instructions.length && !(target.instructions || []).length ? rec.instructions : null;
      await client.query(
        `UPDATE exercises SET video_url_male = COALESCE(video_url_male, $2), video_url_female = COALESCE(video_url_female, $3),
                              instructions = CASE WHEN COALESCE(cardinality(instructions), 0) = 0 AND $4::text[] IS NOT NULL THEN $4::text[] ELSE instructions END
         WHERE id = $1`,
        [target.id, setMale, setFemale, ins]
      );
      out.filled++;
    }
    await client.query(write ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  console.log(write ? 'WROTE video links' : 'DRY RUN (nothing written; add --write)');
  console.log(`records ${records.length}; confident ${out.confident.length} (filled ${out.filled}, already had a video ${out.already_had_video}); uncertain ${out.uncertain.length} (not imported); unmatched ${out.unmatched.length}; bad links ${out.bad_link.length}`);
  for (const [label, list] of [['CONFIDENT', out.confident], ['UNCERTAIN (not imported)', out.uncertain], ['UNMATCHED', out.unmatched], ['BAD LINK', out.bad_link]]) {
    console.log(`--- ${label} ---`); for (const x of list) console.log('  ' + x);
  }
  await pool.end();
}

main().catch(err => { console.error('Import failed:', err); process.exit(1); });
