// Canonical muscle list (Phase 2-1). Same list as backend/src/utils/muscles.js:
// the names are the muscle diagram's region slugs (react-body-highlighter).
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
