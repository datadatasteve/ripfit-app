// Canonical muscle list (Phase 2-1).
//
// The canonical names ARE the muscle diagram's region slugs
// (react-body-highlighter), so what is stored is exactly what the diagram
// draws. The frontend keeps the same list in src/muscles.js; keep both in step.
const CANONICAL_MUSCLES = [
  'trapezius', 'upper-back', 'lower-back', 'chest', 'biceps', 'triceps', 'forearm',
  'front-deltoids', 'back-deltoids', 'abs', 'obliques', 'adductor', 'abductors',
  'hamstring', 'quadriceps', 'calves', 'gluteal', 'neck',
];
const CANONICAL_SET = new Set(CANONICAL_MUSCLES);

// free-exercise-db muscle names (its schema enum, 17 values) → canonical slugs.
// "shoulders" has no single region: see deltoidsFor().
const DATASET_TO_CANONICAL = {
  abdominals: ['abs'],
  abductors: ['abductors'],
  adductors: ['adductor'],
  biceps: ['biceps'],
  calves: ['calves'],
  chest: ['chest'],
  forearms: ['forearm'],
  glutes: ['gluteal'],
  hamstrings: ['hamstring'],
  lats: ['upper-back'],
  'lower back': ['lower-back'],
  'middle back': ['upper-back'],
  neck: ['neck'],
  quadriceps: ['quadriceps'],
  shoulders: null,
  traps: ['trapezius'],
  triceps: ['triceps'],
  // Not in the dataset's enum, but common elsewhere:
  obliques: ['obliques'],
  deltoids: null,
  delts: null,
  glute: ['gluteal'],
  quads: ['quadriceps'],
  hamstring: ['hamstring'],
  trapezius: ['trapezius'],
};

/** "shoulders" by exercise name: rear-delt moves, front / pressing moves, else both views. */
function deltoidsFor(exerciseName = '') {
  const n = String(exerciseName).toLowerCase();
  if (/\b(rear|reverse fly|reverse flye|face pull|rear delt|bent[- ]over (lateral|raise))/.test(n)) return ['back-deltoids'];
  if (/\b(front raise|overhead|military|shoulder press|arnold|push press|landmine press)/.test(n)) return ['front-deltoids'];
  return ['front-deltoids', 'back-deltoids'];
}

/**
 * Maps a list of dataset (or free-text) muscle names to canonical slugs.
 * Returns { slugs, unmapped } — unmapped keeps every name that has no region.
 */
function mapMuscles(names, exerciseName = '') {
  const slugs = [];
  const unmapped = [];
  for (const raw of Array.isArray(names) ? names : []) {
    const key = String(raw || '').trim().toLowerCase();
    if (!key) continue;
    if (CANONICAL_SET.has(key)) { slugs.push(key); continue; }
    if (!(key in DATASET_TO_CANONICAL)) { unmapped.push(key); continue; }
    const m = DATASET_TO_CANONICAL[key] || deltoidsFor(exerciseName);
    slugs.push(...m);
  }
  return { slugs: [...new Set(slugs)], unmapped: [...new Set(unmapped)] };
}

/** Primary and secondary for one dataset record; a slug in both stays primary only. */
function musclesForRecord(rec) {
  const p = mapMuscles(rec.primaryMuscles, rec.name);
  const s = mapMuscles(rec.secondaryMuscles, rec.name);
  // Twisting core moves also work the obliques.
  if (p.slugs.includes('abs') && /\b(twist|oblique|side bend|woodchop|wood chop|side plank)/i.test(rec.name || '') && !p.slugs.includes('obliques')) p.slugs.push('obliques');
  const secondary = s.slugs.filter(x => !p.slugs.includes(x));
  return { primary: p.slugs, secondary, unmapped: [...new Set([...p.unmapped, ...s.unmapped])] };
}

const isCanonicalList = list => Array.isArray(list) && list.every(m => CANONICAL_SET.has(m));

module.exports = { CANONICAL_MUSCLES, CANONICAL_SET, DATASET_TO_CANONICAL, mapMuscles, musclesForRecord, deltoidsFor, isCanonicalList };
