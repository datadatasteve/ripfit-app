// Canonical equipment spellings (Phase 2-1). The first nine are the Exercise
// Browser's filter pills, so a normalized value always matches a filter.
const CANONICAL_EQUIPMENT = [
  'Barbell', 'Dumbbell', 'Cable', 'Machine', 'Kettlebell', 'Bodyweight', 'Resistance Band', 'Pull-up bar', 'EZ Bar',
  'Medicine Ball', 'Exercise Ball', 'Foam Roller', 'Smith Machine', 'Trap Bar', 'Bench', 'Mat', 'Other', 'None',
];

// Lower-case spelling → canonical. Anything not listed (for example the cardio
// machines from migration 015: Treadmill, Elliptical …) is left as it is.
const EQUIPMENT_ALIASES = {
  barbell: 'Barbell', barbells: 'Barbell', 'olympic bar': 'Barbell',
  dumbbell: 'Dumbbell', dumbbells: 'Dumbbell', db: 'Dumbbell',
  cable: 'Cable', cables: 'Cable', 'cable machine': 'Cable',
  machine: 'Machine', machines: 'Machine',
  kettlebell: 'Kettlebell', kettlebells: 'Kettlebell',
  bodyweight: 'Bodyweight', 'body weight': 'Bodyweight', 'body only': 'Bodyweight', 'body-weight': 'Bodyweight',
  'resistance band': 'Resistance Band', 'resistance bands': 'Resistance Band', 'resistance-band': 'Resistance Band', band: 'Resistance Band', bands: 'Resistance Band',
  'pull-up bar': 'Pull-up bar', 'pull up bar': 'Pull-up bar', 'pullup bar': 'Pull-up bar', 'chin-up bar': 'Pull-up bar',
  'ez bar': 'EZ Bar', 'ez-bar': 'EZ Bar', 'e-z curl bar': 'EZ Bar', 'ez curl bar': 'EZ Bar',
  'medicine ball': 'Medicine Ball', 'med ball': 'Medicine Ball',
  'exercise ball': 'Exercise Ball', 'stability ball': 'Exercise Ball', 'swiss ball': 'Exercise Ball',
  'foam roll': 'Foam Roller', 'foam roller': 'Foam Roller',
  'smith machine': 'Smith Machine', smith: 'Smith Machine',
  'trap bar': 'Trap Bar', 'hex bar': 'Trap Bar',
  bench: 'Bench', mat: 'Mat', other: 'Other', none: 'None',
};

function canonicalEquipment(raw) {
  if (raw === null || raw === undefined) return null;
  const key = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
  return EQUIPMENT_ALIASES[key] || null;
}

module.exports = { CANONICAL_EQUIPMENT, EQUIPMENT_ALIASES, canonicalEquipment };
