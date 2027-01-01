// Phase 4-4: cardio target auto-calc. Quick Cardio's goals phase pre-fills
// from the user's last five completed sessions of that type.
//
// The suite shares one growing test user, so these tests use "Jump Rope" —
// a type no other spec touches — and soft-delete any leftover Jump Rope
// workouts in beforeEach, which keeps the expected averages exact across
// repeated runs (workers: 1, so nothing runs in parallel).
const { test, expect } = require('@playwright/test');
const { apiLogin, api, cancelActive, exerciseId, preparePage, openApp, today, goTo } = require('./helpers');

const TYPE = 'Jump Rope';

async function quickCardio(request, token, title, segments) {
  const exId = await exerciseId(request, TYPE);
  const { workout } = await api(request, token, 'POST', '/workouts/start-free',
    { workout_date: today(), workout_type: 'cardio', workout_title: title });
  const we = await api(request, token, 'POST', `/workouts/${workout.id}/exercises`, { exercise_id: exId, order_index: 1 });
  for (const [i, s] of segments.entries()) {
    await api(request, token, 'POST', `/workouts/${workout.id}/exercises/${we.id}/cardio-segments`,
      { segment_number: i + 1, distance_unit: 'mi', ...s });
  }
  await api(request, token, 'PUT', `/workouts/${workout.id}/finish`, {});
  return workout.id;
}

/** Soft-deletes every workout that logged a Jump Rope exercise. */
async function clearJumpRope(request, token) {
  for (let offset = 0; ; offset += 100) {
    const { entries } = await api(request, token, 'GET', `/workouts/history?limit=100&offset=${offset}`);
    const cardioWorkouts = entries.filter(e => e.source === 'workout' && e.type === 'cardio');
    for (const entry of cardioWorkouts) {
      const detail = await api(request, token, 'GET', `/workouts/history/${entry.id}`);
      if ((detail.exercises || []).some(ex => ex.exercise_name === TYPE)) {
        await api(request, token, 'DELETE', `/workouts/${entry.id}`, { reason: 'E2E: cardio target test cleanup' });
      }
    }
    if (entries.length < 100) break;
  }
}

test.describe('cardio target auto-calc', () => {
  let token;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    await clearJumpRope(request, token);
  });

  test('API: suggestion averages the last five sessions of the type', async ({ request }) => {
    const stamp = Date.now();
    await quickCardio(request, token, `E2E CardioT A ${stamp}`, [{ duration_seconds: 1800, distance: 3 }]);
    await quickCardio(request, token, `E2E CardioT B ${stamp}`, [{ duration_seconds: 1200, distance: 2 }]);

    const { suggestion } = await api(request, token, 'GET', `/cardio/suggested-target?cardio_type=${TYPE}`);
    expect(suggestion).not.toBeNull();
    expect(suggestion.sessions).toBe(2);
    expect(suggestion.duration_minutes).toBe(25);        // (1800+1200)/2/60
    expect(suggestion.distance).toBe(2.5);               // (3+2)/2
    expect(suggestion.distance_unit).toBe('mi');
    expect(suggestion.pace_seconds).toBe(600);           // 3000s / 5mi
    expect(suggestion.pace).toBe('10:00');
  });

  test('API: no history gives no suggestion; missing type is refused', async ({ request }) => {
    const { suggestion } = await api(request, token, 'GET', '/cardio/suggested-target?cardio_type=Elliptical');
    expect(suggestion).toBeNull();

    const res = await request.fetch(`${process.env.E2E_API_URL || 'http://localhost:3000/api/v1'}/cardio/suggested-target`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status()).toBe(400);
  });

  test('UI: goals phase pre-fills from history and says so', async ({ page, request }) => {
    const stamp = Date.now();
    await quickCardio(request, token, `E2E CardioUI ${stamp}`, [{ duration_seconds: 1500, distance: 2.5 }]);

    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Workouts');

    await page.getByRole('button', { name: 'Quick Cardio' }).click();
    await page.getByRole('button', { name: TYPE, exact: true }).click();
    await page.getByRole('button', { name: 'Next' }).click();

    await expect(page.locator('.cardio-suggestion-hint')).toContainText('Pre-filled from your last 1 Jump Rope session');
    // Jump Rope goals are duration + reps; only duration has a suggestion.
    // The label and input are plain siblings (no htmlFor), so use the adjacency.
    await expect(page.locator('.cardio-form label:has-text("Goal duration") + input')).toHaveValue('25');
  });
});
