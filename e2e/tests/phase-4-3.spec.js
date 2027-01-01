// Phase 4-3: RPE target (Steve's backlog #5 / phase-plan 3-2). The
// routine_exercises / workout_exercises target_rpe columns existed since
// migration 035, but nothing in the app could set or show one. These tests
// pin the chain: builder input → routine storage → session template →
// post-finish target analysis. All assertions are deltas against a shared
// test user (suite test-order rule).
const { test, expect } = require('@playwright/test');
const { today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

test.describe('RPE target', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
  });

  test('routine stores it, session template carries it, analysis reports it', async ({ request }) => {
    const name = `E2E RPE ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name, exercises: [{
        exercise_id: bench, order_index: 1, target_sets: 3,
        target_reps_min: 8, target_reps_max: 10, target_rpe: 8,
      }],
    });
    expect(created.exercises?.[0]?.target_rpe ?? null).toBeTruthy();

    const { workout } = await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    const benchEx = active.exercises.find(e => e.exercise_name === 'Bench Press');
    expect(benchEx.template.target_rpe).toBe(8);

    // Log two rated sets (7 and 9) plus one unrated → mean 8.0 over rated sets.
    await api(request, token, 'POST', `/workouts/${workout.id}/sets`, { workout_exercise_id: benchEx.id, reps_completed: 9, weight_used: 135, rpe: 7 });
    await api(request, token, 'POST', `/workouts/${workout.id}/sets`, { workout_exercise_id: benchEx.id, reps_completed: 8, weight_used: 135, rpe: 9 });
    await api(request, token, 'POST', `/workouts/${workout.id}/sets`, { workout_exercise_id: benchEx.id, reps_completed: 8, weight_used: 135 });
    await api(request, token, 'PUT', `/workouts/${workout.id}/finish`, {});

    const analysis = await api(request, token, 'GET', `/workouts/${workout.id}/target-analysis`);
    const a = analysis.exercises.find(e => e.workout_exercise_id === benchEx.id);
    expect(a.target.target_rpe).toBe(8);
    expect(a.summary.rpe_avg).toBe(8);
  });

  test('UI: builder RPE input validates and the saved routine carries the target', async ({ page, request }) => {
    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Exercises');

    await page.getByPlaceholder('Search exercises...').fill('Bench Press');
    await page.locator('.browser-exercise-row').filter({ hasText: 'Bench Press' }).first().click();
    await page.getByRole('button', { name: '+ Add to New Routine' }).click();

    const name = `E2E RPE UI ${Date.now()}`;
    await page.getByPlaceholder(/Routine name/).fill(name);

    const rpeInput = page.getByLabel('Bench Press target RPE');
    await expect(rpeInput).toBeVisible();

    // Out-of-range is rejected client-side before any save.
    await rpeInput.fill('12');
    await page.getByRole('button', { name: 'Save Routine' }).click();
    await expect(page.locator('.routine-builder-error')).toContainText('1 to 11');

    // Valid value saves; the stored routine carries it.
    await rpeInput.fill('8');
    await page.getByRole('button', { name: 'Save Routine' }).click();
    // Wait for the builder to close (the save completed) before querying —
    // racing the save produces "saved routine not found" flakes.
    await expect(page.getByRole('heading', { name: 'Create New Routine' })).toBeHidden({ timeout: 20000 });

    // Find the saved routine through the API (the builder closes on save).
    const list = await api(request, token, 'GET', '/routines');
    const routines = list.routines || list;
    const saved = (Array.isArray(routines) ? routines : []).find(r => r.name === name);
    expect(saved, 'saved routine not found').toBeTruthy();
    const detail = await api(request, token, 'GET', `/routines/${saved.id}`);
    expect(detail.exercises[0].target_rpe).toBe(8);
  });

  test('UI: mid-workout RPE target editing on a free-standing workout', async ({ page, request }) => {
    // Steve 12/31/26: mid-workout target editing for free-standing workouts
    // only. A routine-started workout has no program, so it gets the editor.
    const name = `E2E RPE Edit ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name, exercises: [{
        exercise_id: bench, order_index: 1, target_sets: 3,
        target_reps_min: 8, target_reps_max: 10, target_rpe: 8,
      }],
    });
    await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });

    await preparePage(page, token);
    await openApp(page, { resume: true });

    const input = page.getByLabel('RPE target', { exact: true });
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('8');

    // Raise the target to 10; the session row on the server follows.
    await input.fill('10');
    await input.press('Enter');
    await expect(input).toBeEnabled();                       // save finished
    let active = await api(request, token, 'GET', '/workouts/active');
    expect(active.exercises.find(e => e.exercise_name === 'Bench Press').template.target_rpe).toBe(10);

    // Blank reverts to the routine's target (the session template falls back
    // to the routine row when the workout row holds no override).
    await input.fill('');
    await input.press('Enter');
    await expect(input).toBeEnabled();
    active = await api(request, token, 'GET', '/workouts/active');
    expect(active.exercises.find(e => e.exercise_name === 'Bench Press').template.target_rpe).toBe(8);

    await cancelActive(request, token);
  });
});
