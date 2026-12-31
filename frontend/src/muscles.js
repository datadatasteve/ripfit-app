// Canonical muscle list (Phase 2-1). Same list as backend/src/utils/muscles.js.
// Phase 2-2: the diagram is the Humanome muscle-map package; each canonical
// slug maps to that package's region ids below (mapping lives here, not in the DB).
export const CANONICAL_MUSCLES = [
  'trapezius', 'upper-back', 'lower-back', 'chest', 'biceps', 'triceps', 'forearm',
  'front-deltoids', 'back-deltoids', 'abs', 'obliques', 'adductor', 'abductors',
  'hamstring', 'quadriceps', 'calves', 'gluteal', 'neck',
];

// Plain-English labels for the slugs.
export const MUSCLE_LABELS = {
  trapezius: 'Traps', 'upper-back': 'Upper back', 'lower-back': 'Lower back', chest: 'Chest', biceps: 'Biceps',
  triceps: 'Triceps', forearm: 'Forearms', 'front-deltoids': 'Front delts', 'back-deltoids': 'Rear delts',
  abs: 'Abs', obliques: 'Obliques', adductor: 'Adductors', abductors: 'Abductors', hamstring: 'Hamstrings',
  quadriceps: 'Quads', calves: 'Calves', gluteal: 'Glutes', neck: 'Neck',
};

// Names older rows may still hold (the base dataset's own names) → slugs, so the
// diagram draws them instead of dropping them.
const LEGACY = {
  abdominals: ['abs'], adductors: ['adductor'], forearms: ['forearm'], glutes: ['gluteal'], hamstrings: ['hamstring'],
  lats: ['upper-back'], 'lower back': ['lower-back'], 'middle back': ['upper-back'], traps: ['trapezius'],
  shoulders: ['front-deltoids', 'back-deltoids'], quads: ['quadriceps'], glute: ['gluteal'],
};

// Phase 2-2: canonical slug → muscle-map region ids (the package's own names
// for the shapes it draws). Verified against muscle-map@1.2.2's find()/groups()
// output; ids the renderer does not know are ignored, so a few group names are
// kept in the lists harmlessly. Every choice is recorded in results-2-2.md.
export const MUSCLE_MAP_REGIONS = {
  trapezius: ['upper-trapezius', 'middle-trapezius', 'lower-trapezius'],
  'upper-back': ['upper-back', 'latissimus-dorsi', 'infraspinatus', 'teres-minor', 'teres-major', 'rhomboids', 'levator-scapulae'],
  'lower-back': ['lower-back', 'erector-spinae', 'quadratus-lumborum'],
  chest: ['chest', 'upper-chest', 'mid-chest', 'pectoralis-minor'],
  biceps: ['biceps-long-head', 'biceps-short-head', 'brachialis'],
  triceps: ['triceps-long-head', 'triceps-lateral-head', 'triceps-medial-head'],
  forearm: ['brachioradialis', 'wrist-flexors', 'pronators', 'wrist-extensors'],
  'front-deltoids': ['front-deltoid'],
  'back-deltoids': ['rear-deltoid'],
  abs: ['upper-abs', 'lower-abs', 'transversus-abdominis'],
  obliques: ['obliques'],
  adductor: ['main-adductors', 'gracilis'],
  abductors: ['gluteus-medius', 'gluteus-minimus', 'tensor-fasciae-latae'],
  hamstring: ['biceps-femoris', 'semitendinosus', 'semimembranosus'],
  quadriceps: ['rectus-femoris', 'vastus-lateralis', 'vastus-medialis', 'vastus-intermedius'],
  calves: ['calf-medial-head', 'calf-lateral-head', 'soleus', 'popliteus', 'deep-calf'],
  gluteal: ['gluteus-maximus', 'gluteus-medius', 'gluteus-minimus', 'deep-hip-rotators'],
  neck: ['levator-scapulae', 'sternocleidomastoid', 'deep-neck'],
};

/** Canonical slugs → the union of their muscle-map region ids. */
export function toRegions(slugs) {
  const out = [];
  for (const slug of Array.isArray(slugs) ? slugs : []) {
    for (const region of MUSCLE_MAP_REGIONS[slug] || []) {
      if (!out.includes(region)) out.push(region);
    }
  }
  return out;
}

/** Any list of muscle names → the diagram's slugs (unknown names dropped). */
export function toSlugs(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const k = String(raw || '').trim().toLowerCase();
    if (CANONICAL_MUSCLES.includes(k)) out.push(k);
    else if (LEGACY[k]) out.push(...LEGACY[k]);
  }
  return [...new Set(out)];
}
