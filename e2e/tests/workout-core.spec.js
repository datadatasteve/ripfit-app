// Phase 3-1: the active-workout core — search fix, set-type chips,
// drop-set quick-add (configurable + templates), trend squares,
// rest-timer default.
const { test, expect } = require('@playwright/test');
const { USER, today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp } = require('./helpers');

test.describe('workout core (3-1)', () => {
  let token, benchId;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    benchId = await exerciseId(request, 'Bench Press');
  });

  test('search fix: biceps and triceps queries return results', async ({ request }) => {
    const q = async term => {
      const res = await request.get(`${process.env.E2E_API_URL || 'http://localhost:3000/api/v1'}/workouts/exercises/search?q=${encodeURIComponent(term)}`);
      expect(res.ok()).toBeTruthy();
      return (await res.json()).exercises;
    };
    // The carried bug: "Triceps Pushdown" returned zero rows.
    const pushdown = await q('Triceps Pushdown');
    expect(pushdown.map(e => e.name)).toContain('Cable Triceps Pushdown');
    // The same bug hit every bicep/tricep word; all four must be non-empty.
    for (const term of ['Bicep Curl', 'biceps', 'triceps', 'db bicep']) {
      const rows = await q(term);
      expect(rows.length, `"${term}" returned no exercises`).toBeGreaterThan(0);
    }
    expect((await q('biceps')).map(e => e.name)).toContain('Incline Dumbbell Bicep Curl');
  });

  test('set-type chips: log a failure set, chips reset to Normal', async ({ page, request }) => {
    const bench = await exerciseId(request, 'Bench Press');
    const name = `E2E Chips ${Date.now()}`;
    await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 1, target_reps_min: 8, target_reps_max: 8 }],
    });

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    const card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    await page.getByTestId('set-chip-failure').click();
    await expect(page.getByTestId('set-chip-failure')).toHaveAttribute('aria-pressed', 'true');
    await page.getByPlaceholder(/^Reps/).fill('8');
    await page.getByPlaceholder(/^Weight/).fill('135');
    await page.getByRole('button', { name: 'Complete Set' }).click();
    await expect(page.getByText('(failure)')).toBeVisible();
    // The chip selection resets to Normal after the set is logged.
    await expect(page.getByTestId('set-chip-normal')).toHaveAttribute('aria-pressed', 'true');

    // The server kept the type.
    const active = await api(request, token, 'GET', '/workouts/active');
    const set = active.exercises[0].logged_sets[0];
    expect(set.set_type).toBe('failure');

    await cancelActive(request, token);
  });

  test('drop-set quick-add: one tap logs three sets at 80%', async ({ page, request }) => {
    const bench = await exerciseId(request, 'Bench Press');
    const name = `E2E Drop ${Date.now()}`;
    await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 4, target_reps_min: 10, target_reps_max: 10 }],
    });

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    const card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    // The button appears only once a weight is known.
    await expect(page.getByTestId('drop-sets-btn')).toHaveCount(0);
    await page.getByPlaceholder(/^Reps/).fill('10');
    await page.getByPlaceholder(/^Weight/).fill('100');
    await page.getByRole('button', { name: 'Complete Set' }).click();

    const btn = page.getByTestId('drop-sets-btn');
    await expect(btn).toContainText('80 lbs');
    await btn.click();
    await expect(page.locator('.set-entry', { hasText: '(drop)' })).toHaveCount(3);

    const active = await api(request, token, 'GET', '/workouts/active');
    const drops = active.exercises[0].logged_sets.filter(s => s.set_type === 'drop');
    expect(drops).toHaveLength(3);
    for (const s of drops) {
      expect(Number(s.weight_used)).toBe(80);
      expect(s.reps_completed).toBe(10);
    }

    await cancelActive(request, token);
  });

  test('trend squares: history sparklines with tap-to-copy, ghost placeholders', async ({ page, request }) => {
    const bench = await exerciseId(request, 'Bench Press');
    const name = `E2E Prev ${Date.now()}`;
    await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 1, target_reps_min: 8, target_reps_max: 8 }],
    });

    // Session 1: log one set and finish, so session 2 has history to trend.
    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    let card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();
    await page.getByPlaceholder(/^Reps/).fill('8');
    await page.getByPlaceholder(/^Weight/).fill('95');
    await page.getByRole('button', { name: 'Complete Set' }).click();
    await page.getByRole('button', { name: 'Finish workout' }).click();
    await page.locator('.modal-content').getByRole('button', { name: /^Finish (Workout|Anyway)$/ }).click();

    // Session 2: the two trend squares show the logged values; tapping the
    // weight square copies 95 into the field. Nothing logs itself.
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    const squares = page.getByTestId('trend-squares');
    await expect(squares).toBeVisible();
    await expect(page.getByTestId('trend-square-weight')).toContainText('95');
    await expect(page.getByTestId('trend-square-reps')).toContainText('8');

    // Ghost placeholder on the empty form (previous-session values).
    await expect(page.getByPlaceholder(/^Reps/)).toHaveAttribute('placeholder', 'Reps (last 8)');
    await expect(page.getByPlaceholder(/^Weight/)).toHaveAttribute('placeholder', 'Weight (last 95)');

    await page.getByTestId('trend-square-weight').click();
    await expect(page.getByPlaceholder(/^Weight/)).toHaveValue('95');
    await expect(page.getByText('No sets yet')).toBeVisible();

    await cancelActive(request, token);
  });

  test('drop-set templates: a saved preset changes count and reduction', async ({ page, request }) => {
    // Save a template through the API: 2 sets at −30%.
    const created = await api(request, token, 'POST', '/users/me/drop-set-templates', {
      name: `E2E Drop ${Date.now()}`, set_count: 2, reduction_percent: 30,
    });
    expect(created.id).toBeTruthy();

    const bench = await exerciseId(request, 'Bench Press');
    const name = `E2E DropTpl ${Date.now()}`;
    await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 4, target_reps_min: 10, target_reps_max: 10 }],
    });

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    const card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    await page.getByPlaceholder(/^Reps/).fill('10');
    await page.getByPlaceholder(/^Weight/).fill('100');
    await page.getByRole('button', { name: 'Complete Set' }).click();

    // The default button is 3 sets at −20%; the template chip switches it.
    const btn = page.getByTestId('drop-sets-btn');
    await expect(btn).toContainText('+3 drop sets −20%');
    await page.getByTestId('drop-template-chip').filter({ hasText: created.name }).click();
    await expect(btn).toContainText('+2 drop sets −30% (70 lbs)');
    await btn.click();
    await expect(page.locator('.set-entry', { hasText: '(drop)' })).toHaveCount(2);

    const active = await api(request, token, 'GET', '/workouts/active');
    const drops = active.exercises[0].logged_sets.filter(s => s.set_type === 'drop');
    expect(drops).toHaveLength(2);
    for (const s of drops) expect(Number(s.weight_used)).toBe(70);

    // Clean up the template.
    await api(request, token, 'DELETE', `/users/me/drop-set-templates/${created.id}`);
    await cancelActive(request, token);
  });

  test('draft exercises stay hidden from user search and browse', async ({ request }) => {
    const API_BASE = process.env.E2E_API_URL || 'http://localhost:3000/api/v1';
    // The admin marks Bench Press a draft, then both callers search.
    const adminRes = await request.post(`${API_BASE}/auth/login`, { data: { email: 'e2e-admin@ripfit.test', password: USER.password } });
    expect(adminRes.ok()).toBeTruthy();
    const adminToken = (await adminRes.json()).token;
    await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${benchId}`, { review_status: 'draft' });

    const searchNames = async (tok) => {
      const res = await request.get(`${API_BASE}/workouts/exercises/search?q=Bench%20Press`, { headers: { Authorization: `Bearer ${tok}` } });
      return (await res.json()).exercises.map(e => e.name);
    };
    expect(await searchNames(token)).not.toContain('Bench Press');
    expect(await searchNames(adminToken)).toContain('Bench Press');

    // Browse hides it for the user too.
    const browse = await request.get(`${API_BASE}/workouts/exercises/browse?category=Chest`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await browse.json()).exercises.map(e => e.name)).not.toContain('Bench Press');

    // Restore.
    await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${benchId}`, { review_status: 'reviewed' });
  });

  test('rest-timer default: user preference reaches the cooldown', async ({ page, request }) => {
    // Set the global default to 120s through the preferences endpoint.
    await api(request, token, 'PUT', '/users/me/preferences', { rest_default_seconds: 120 });

    const bench = await exerciseId(request, 'Bench Press');
    // A free workout: routine exercises always carry a 60s cooldown column
    // default, so the user default only applies where no routine/exercise
    // cooldown exists — a free lift is that case.
    const { workout } = await api(request, token, 'POST', '/workouts/start-free', {
      workout_date: today(), workout_title: `E2E Rest ${Date.now()}`,
    });
    await api(request, token, 'POST', `/workouts/${workout.id}/exercises`, {
      exercise_id: bench, order_index: 1, target_sets: 1, target_reps_min: 5, target_reps_max: 5,
    });

    await preparePage(page, token);
    await openApp(page, { resume: true });

    // No routine/exercise cooldown: the timer bar shows the user default.
    await expect(page.getByRole('button', { name: /Cooldown 120s/ })).toBeVisible();

    // The preference validates server-side.
    const bad = await request.fetch(`${process.env.E2E_API_URL || 'http://localhost:3000/api/v1'}/users/me/preferences`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}` }, data: { rest_default_seconds: 999 },
    });
    expect(bad.status()).toBe(400);

    // Restore the default for later suite runs.
    await api(request, token, 'PUT', '/users/me/preferences', { rest_default_seconds: 60 });
  });
});