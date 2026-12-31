// Phase after 045 (Steve 12/31/26): trends tied into the stats center,
// warm-up / cool-down section brackets in the routine builder, and the three
// carry-overs — draft by-id gate, meal-delete-with-foods 500 (migration 046),
// and the durable e2e/reset-db.sh (script itself, not tested here).
const { test, expect } = require('@playwright/test');
const { today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

const API = process.env.E2E_API_URL || 'http://localhost:3000/api/v1';
const ADMIN = { email: 'e2e-admin@ripfit.test', password: 'E2e-Local-Pass1!' }; // seed/seed.sql

test.describe('stats verdicts + sections + carry-overs', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
  });

  test('stats center: exercise stats carry per-session target verdicts', async ({ request }) => {
    // Baseline: whatever the suite logged before, so the assertions below are
    // deltas and survive test-order effects.
    const before = await api(request, token, 'GET', `/stats/exercise/${bench}`);
    const base = before.target_summary;

    const name = `E2E SV ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 }],
    });
    const { workout } = await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    const benchEx = active.exercises.find(e => e.exercise_name === 'Bench Press');

    // 10 = hit, 5 = missed, 12 = exceeded vs 8–10; the drop set is exempt.
    for (const [reps, type] of [[10, 'normal'], [5, 'normal'], [12, 'normal'], [10, 'drop']]) {
      await api(request, token, 'POST', `/workouts/${workout.id}/sets`, {
        workout_exercise_id: benchEx.id, reps_completed: reps, weight_used: 100, set_type: type,
      });
    }
    await api(request, token, 'PUT', `/workouts/${workout.id}/finish`, {});

    const after = await api(request, token, 'GET', `/stats/exercise/${bench}`);
    expect(after.target_summary).toMatchObject({
      hit: base.hit + 1, missed: base.missed + 1, exceeded: base.exceeded + 1, judged: base.judged + 3,
    });

    // The newest session carries its own verdict breakdown.
    const last = after.per_session[after.per_session.length - 1];
    expect(last.verdicts).toEqual({ hit: 1, missed: 1, exceeded: 1 });
  });

  test('meal delete: a meal with foods deletes cleanly and the day summary updates (046)', async ({ request }) => {
    const foods = await api(request, token, 'GET', '/nutrition/foods/search?q=E2E Rolled Oats');
    const oats = foods.foods.find(f => f.name === 'E2E Rolled Oats');
    expect(oats, 'seed food missing').toBeTruthy();

    const date = today();
    // Delta-based: other suite tests also log meals today, so compare against
    // the day's total right before this meal rather than assuming zero.
    const beforeDaily = await api(request, token, 'GET', `/nutrition/daily/${date}`);
    const beforeCals = Number(beforeDaily.total_calories ?? 0);

    const logged = await api(request, token, 'POST', '/nutrition/meals', {
      meal_date: date, meal_type: 'breakfast', meal_name: `E2E del ${Date.now()}`,
      foods: [{ food_id: oats.id, serving_size: 40, serving_unit: 'g' }],
    });
    expect(logged.meal.id).toBeTruthy();

    // The carried bug: this DELETE returned a 500 whenever the meal had foods
    // (cascade + summary trigger with a vanished meal row).
    const del = await request.fetch(`${API}/nutrition/meals/${logged.meal.id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    });
    expect(del.status(), 'delete-with-foods must not 500').toBe(200);

    // And the daily summary was recalculated — back to what it was before.
    const daily = await api(request, token, 'GET', `/nutrition/daily/${date}`);
    expect(Number(daily.total_calories ?? 0)).toBe(beforeCals);
  });

  test('draft gate: by-id lookup 404s for non-admins, resolves for admins', async ({ request }) => {
    const adminRes = await request.post(`${API}/auth/login`, { data: ADMIN });
    expect(adminRes.ok()).toBeTruthy();
    const adminToken = (await adminRes.json()).token;

    try {
      await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${bench}`, { review_status: 'draft' });

      // Non-admin (and anonymous): a plain 404, same as search/browse hide it.
      const asUser = await request.fetch(`${API}/workouts/exercises/${bench}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(asUser.status()).toBe(404);
      const anon = await request.fetch(`${API}/workouts/exercises/${bench}`);
      expect(anon.status()).toBe(404);

      // Admin still resolves it.
      const asAdmin = await request.fetch(`${API}/workouts/exercises/${bench}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(asAdmin.status()).toBe(200);
    } finally {
      await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${bench}`, { review_status: 'reviewed' });
    }
  });

  test('UI: builder adds exercises into a warm-up section with a bracket header', async ({ page, request }) => {
    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Exercises');

    await page.getByPlaceholder('Search exercises...').fill('Bench Press');
    await page.locator('.browser-exercise-row').filter({ hasText: 'Bench Press' }).first().click();
    await page.getByRole('button', { name: '+ Add to New Routine' }).click();

    // The builder opens over the browser with Bench Press as a regular row.
    const name = `E2E Sec ${Date.now()}`;
    await page.getByPlaceholder(/Routine name/).fill(name);

    // "Add as: Warm-up" — everything added from here is tagged as it lands.
    await page.getByTestId('rb-add-as-warmup').click();
    await page.getByPlaceholder('Search exercises to add...').fill('Overhead');
    await page.getByRole('region', { name: 'Add exercises' }).getByRole('button', { name: 'Search', exact: true }).click();
    await page.locator('.search-result-row').filter({ hasText: 'Overhead Press' }).first().click();

    // The new row carries the tag, and the contiguous tagged block gets a
    // section header above it (the bracket).
    await expect(page.locator('.routine-builder-exercise-row').filter({ hasText: 'Overhead Press' }).locator('.role-badge.role-warmup')).toBeVisible();
    await expect(page.getByTestId('rb-section-warmup')).toContainText('Warm-up');

    // Toggling off stops the tagging; the next row lands regular.
    await page.getByTestId('rb-add-as-warmup').click();
    await page.getByPlaceholder('Search exercises to add...').fill('Cable');
    await page.getByRole('region', { name: 'Add exercises' }).getByRole('button', { name: 'Search', exact: true }).click();
    await page.locator('.search-result-row').filter({ hasText: 'Cable Triceps Pushdown' }).first().click();
    await expect(page.locator('.routine-builder-exercise-row').filter({ hasText: 'Cable Triceps' }).locator('.role-badge')).toHaveCount(0);

    // Nothing is saved — the test simply ends and the page is torn down.
  });
});
