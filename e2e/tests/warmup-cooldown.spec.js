// Migration 045: the routine cooldown NULL fix (Steve approved 12/31/26),
// warm-up / cool-down roles on routine and workout exercises, and the
// post-finish target comparison (never highlighted mid-workout).
const { test, expect } = require('@playwright/test');
const { today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp } = require('./helpers');

const API = process.env.E2E_API_URL || 'http://localhost:3000/api/v1';

test.describe('warm-up / cool-down + cooldown fix (045)', () => {
  let token, bench, ohp;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
    ohp = await exerciseId(request, 'Overhead Press');
  });

  test('cooldown fix: a routine with no cooldown uses the global rest default', async ({ page, request }) => {
    await api(request, token, 'PUT', '/users/me/preferences', { rest_default_seconds: 120 });

    // A routine exercise created without a cooldown: since 045 the column
    // default is gone, so "no cooldown chosen" is a real NULL.
    const name = `E2E CD ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 1, target_reps_min: 5, target_reps_max: 5 }],
    });
    const detail = await api(request, token, 'GET', `/routines/${created.routine.id}`);
    expect(detail.exercises[0].cooldown_seconds).toBeNull();

    await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });

    // The carried bug: routine workouts always resolved to the old 60s column
    // default and never reached the user's global default. Now they do.
    await preparePage(page, token);
    await openApp(page, { resume: true });
    await expect(page.getByRole('button', { name: /Cooldown 120s/ })).toBeVisible();

    await cancelActive(request, token);
    await api(request, token, 'PUT', '/users/me/preferences', { rest_default_seconds: 60 });
  });

  test('roles: routine tagging, workout tagging endpoint, validation', async ({ request }) => {
    const name = `E2E Role ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name,
      exercises: [
        { exercise_id: ohp, order_index: 1, target_sets: 2, target_reps_min: 8, target_reps_max: 8, role: 'warmup' },
        { exercise_id: bench, order_index: 2, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
      ],
    });
    const detail = await api(request, token, 'GET', `/routines/${created.routine.id}`);
    expect(detail.exercises[0].role).toBe('warmup');
    expect(detail.exercises[1].role).toBeNull();

    // Starting the workout copies the role onto the session.
    await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    const ohpEx = active.exercises.find(e => e.exercise_name === 'Overhead Press');
    const benchEx = active.exercises.find(e => e.exercise_name === 'Bench Press');
    expect(ohpEx.role).toBe('warmup');
    expect(benchEx.role).toBeNull();

    // Mid-workout tagging (post-editable): tag, then clear.
    const tagged = await api(request, token, 'PUT', `/workouts/${active.workout.id}/exercises/${benchEx.id}/role`, { role: 'cooldown' });
    expect(tagged.role).toBe('cooldown');
    const cleared = await api(request, token, 'PUT', `/workouts/${active.workout.id}/exercises/${benchEx.id}/role`, { role: null });
    expect(cleared.role).toBeNull();

    // Anything else is rejected.
    const bad = await request.fetch(`${API}/workouts/${active.workout.id}/exercises/${benchEx.id}/role`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}` }, data: { role: 'stretch' },
    });
    expect(bad.status()).toBe(400);

    await cancelActive(request, token);
  });

  test('target analysis: stored targets judge sets; warm-up and manual types exempt', async ({ request }) => {
    const name = `E2E TA ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name,
      exercises: [
        { exercise_id: ohp, order_index: 1, target_sets: 1, target_reps_min: 8, target_reps_max: 8, role: 'warmup' },
        { exercise_id: bench, order_index: 2, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
      ],
    });
    const { workout } = await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    const ohpEx = active.exercises.find(e => e.exercise_name === 'Overhead Press');
    const benchEx = active.exercises.find(e => e.exercise_name === 'Bench Press');

    // Bench: 10 (hit), 5 (missed), 12 (exceeded) plus one drop set the user
    // classified themselves — it keeps its tag and gets no auto verdict.
    for (const [reps, type] of [[10, 'normal'], [5, 'normal'], [12, 'normal'], [10, 'drop']]) {
      await api(request, token, 'POST', `/workouts/${workout.id}/sets`, {
        workout_exercise_id: benchEx.id, reps_completed: reps, weight_used: 100, set_type: type,
      });
    }
    // Warm-up slot: logged but never judged against a target.
    await api(request, token, 'POST', `/workouts/${workout.id}/sets`, {
      workout_exercise_id: ohpEx.id, reps_completed: 1, weight_used: 20,
    });

    const analysis = await api(request, token, 'GET', `/workouts/${workout.id}/target-analysis`);
    expect(analysis.target_source).toBe('stored');
    expect(analysis.exercises.map(e => e.exercise_name)).toEqual(['Bench Press']);
    const b = analysis.exercises[0];
    expect(b.summary).toMatchObject({ logged: 3, hit: 1, missed: 1, exceeded: 1, unlogged: 0 });
    const drop = b.sets.find(s => s.set_type === 'drop');
    expect(drop.status).toBeNull();

    // 'off' never compares; a bad value is rejected server-side.
    await api(request, token, 'PUT', '/users/me/preferences', { set_target_source: 'off' });
    const off = await api(request, token, 'GET', `/workouts/${workout.id}/target-analysis`);
    expect(off).toEqual({ target_source: 'off', exercises: [] });
    const bad = await request.fetch(`${API}/users/me/preferences`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}` }, data: { set_target_source: 'vibes' },
    });
    expect(bad.status()).toBe(400);
    await api(request, token, 'PUT', '/users/me/preferences', { set_target_source: 'stored' });

    await cancelActive(request, token);
  });

  test('UI: role chips tag mid-workout; the summary shows the comparison after finishing', async ({ page, request }) => {
    const name = `E2E UI ${Date.now()}`;
    await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 2, target_reps_min: 8, target_reps_max: 8 }],
    });

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    const card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    // Tag the exercise as a warm-up mid-workout, then clear it again.
    await page.getByTestId('role-tag-warmup').click();
    await expect(page.getByTestId('role-tag-warmup')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.role-badge.role-warmup')).toBeVisible();
    await page.getByTestId('role-tag-warmup').click();
    await expect(page.getByTestId('role-tag-warmup')).toHaveAttribute('aria-pressed', 'false');

    // Two sets: one on target, one short. Nothing is highlighted mid-workout.
    await page.getByPlaceholder(/^Reps/).fill('8');
    await page.getByPlaceholder(/^Weight/).fill('100');
    await page.getByRole('button', { name: 'Complete Set' }).click();
    // Let the first set's log/refresh settle before refilling, so the form
    // clear can't race with the next entry.
    await page.waitForTimeout(1200);
    await page.getByPlaceholder(/^Reps/).fill('5');
    await page.getByPlaceholder(/^Weight/).fill('100');
    await page.getByRole('button', { name: 'Complete Set' }).click();
    await expect(page.getByTestId('summary-target-line')).toHaveCount(0);

    await page.getByRole('button', { name: 'Finish workout' }).click();
    await page.locator('.modal-content').getByRole('button', { name: /^Finish (Workout|Anyway)$/ }).click();

    const line = page.getByTestId('summary-target-line');
    await expect(line).toContainText('target 2 × 8');
    await expect(line).toContainText('1 hit');
    await expect(line).toContainText('1 short of target');
  });
});