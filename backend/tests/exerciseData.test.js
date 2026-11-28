// Phase 2-1: the canonical muscle map and the video-link rule.
const { mapMuscles, musclesForRecord, CANONICAL_MUSCLES, DATASET_TO_CANONICAL } = require('../src/utils/muscles');
const { checkVideoLink } = require('../src/utils/videoLink');
const { canonicalEquipment } = require('../src/utils/equipment');

// The 17 muscle names in free-exercise-db's schema.
const DATASET = ['abdominals', 'abductors', 'adductors', 'biceps', 'calves', 'chest', 'forearms', 'glutes', 'hamstrings',
  'lats', 'lower back', 'middle back', 'neck', 'quadriceps', 'shoulders', 'traps', 'triceps'];

describe('muscles', () => {
  test('every dataset muscle name maps to a diagram region', () => {
    for (const n of DATASET) {
      const { slugs, unmapped } = mapMuscles([n], 'Some Exercise');
      expect(unmapped).toEqual([]);
      expect(slugs.length).toBeGreaterThan(0);
      for (const s of slugs) expect(CANONICAL_MUSCLES).toContain(s);
    }
    expect(Object.keys(DATASET_TO_CANONICAL)).toEqual(expect.arrayContaining(DATASET));
  });
  test('shoulders by movement', () => {
    expect(mapMuscles(['shoulders'], 'Reverse Flyes').slugs).toEqual(['back-deltoids']);
    expect(mapMuscles(['shoulders'], 'Standing Military Press').slugs).toEqual(['front-deltoids']);
    expect(mapMuscles(['shoulders'], 'Side Lateral Raise').slugs).toEqual(['front-deltoids', 'back-deltoids']);
  });
  test('a muscle in both lists stays primary; unknown names are reported', () => {
    const m = musclesForRecord({ name: 'X', primaryMuscles: ['lats'], secondaryMuscles: ['middle back', 'biceps', 'hip flexors'] });
    expect(m).toEqual({ primary: ['upper-back'], secondary: ['biceps'], unmapped: ['hip flexors'] });
  });
});

describe('video links', () => {
  test.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ', 'https://youtube.com/shorts/abcdEFG1234',
    'https://vimeo.com/123456789', 'https://cdn.example.org/v/squat.mp4', 'http://x.org/a/b.webm',
  ])('accepts %s', l => expect(checkVideoLink(l).value).toBe(l));
  test.each([
    ['ftp://x.org/a.mp4', /http/], ['javascript:alert(1)', /http/], ['https://example.com/page', /not a video link/],
    ['https://www.youtube.com/watch', /no video id/], ['nope', /full link/],
  ])('refuses %s', (l, re) => expect(checkVideoLink(l).error).toMatch(re));
  test('blank clears', () => expect(checkVideoLink('  ').value).toBeNull());
});

describe('equipment', () => {
  test('spellings merge', () => {
    expect(canonicalEquipment('body only')).toBe('Bodyweight');
    expect(canonicalEquipment('Dumbbells')).toBe('Dumbbell');
    expect(canonicalEquipment('e-z curl bar')).toBe('EZ Bar');
    expect(canonicalEquipment('Treadmill')).toBeNull();
  });
});
