// Phase 4-3: degrees-of-failure refinement. Alongside the binary hit/missed/
// exceeded verdicts (item 4 / Phase 4-2), the exercise stats now carry how FAR
// judged sets landed from target: per-session avg_gap and a monthly gap_trend
// (mean reps short of target), surfaced in the Stats Center as an "Avg Reps
// Short" card and an "avg X short" suffix on the vs-Target column.
// All assertions are deltas against a shared test user (suite test-order rule).
const { test, expect } = require('@playwright/test');
const { today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

test.describe('degrees-of-failure gaps', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
  });

  test('stats: per-session avg_gap and monthly gap_trend track reps short of target', async ({ request }) => {
    const before = await api(request, token, 'GET', `/stats/exercise/${bench}`);
    const curMonth = today().slice(0, 7);
    const beforeMonth = before.gap_trend.find(m => m.month === curMonth);

    // Routine targets 8–10; log 10 (hit), 5 (missed by 3), 12 (exceeded),
    // plus a drop set the user classified — it stays exempt (item 4 rules).
    const name = `E2E Gap ${Date.now()}`;
    const created = await api(request, token, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 }],
    });
    const { workout } = await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    const benchEx = active.exercises.find(e => e.exercise_name === 'Bench Press');

    for (const [reps, type] of [[10, 'normal'], [5, 'normal'], [12, 'normal'], [10, 'drop']]) {
      await api(request, token, 'POST', `/workouts/${workout.id}/sets`, {
        workout_exercise_id: benchEx.id, reps_completed: reps, weight_used: 100, set_type: type,
      });
    }
    await api(request, token, 'PUT', `/workouts/${workout.id}/finish`, {});

    const after = await api(request, token, 'GET', `/stats/exercise/${bench}`);

    // Delta on the judged count, same as Phase 4-2.
    expect(after.target_summary.judged).toBe(before.target_summary.judged + 3);

    // The newest session: one set 3 reps short over 3 judged sets → avg 1.0.
    const last = after.per_session[after.per_session.length - 1];
    expect(last.verdicts).toEqual({ hit: 1, missed: 1, exceeded: 1 });
    expect(last.avg_gap).toBe(1);

    // Monthly trend: this month gains the 3 judged sets and exactly 1 short set.
    const afterMonth = after.gap_trend.find(m => m.month === curMonth);
    expect(afterMonth, 'current month missing from gap_trend').toBeTruthy();
    expect(afterMonth.judged_sets).toBe((beforeMonth?.judged_sets || 0) + 3);
    expect(afterMonth.short_sets).toBe((beforeMonth?.short_sets || 0) + 1);
  });

  test('UI: stats center shows the Avg Reps Short card and per-session shortfall', async ({ page, request }) => {
    // Depends on the gap data the API test above just logged (same file,
    // serial order) — the newest Bench Press session is 1 set × 3 reps short.
    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Stats');

    await page.getByRole('button', { name: 'Strength', exact: true }).click();
    await page.getByPlaceholder('Search exercises…').fill('Bench Press');
    await page.locator('.sc-ex-row').filter({ hasText: 'Bench Press' }).first().click();

    // The degrees-of-failure card sits beside "Sets vs Target" and shows a
    // number (the previous session shortfalls drag the all-time mean > 0).
    const gapCard = page.locator('.sc-stat-card').filter({ hasText: 'Avg Reps Short' });
    await expect(gapCard).toBeVisible();
    await expect(gapCard.locator('.sc-stat-value')).not.toHaveText('—');

    // The session log's vs-Target column carries the shortfall suffix on the
    // session the API test just logged (per_session is oldest-first, so match
    // any cell rather than hard-coding an index — test order is shared).
    await expect(
      page.locator('.sc-table td[data-testid^="sc-verdict-"]', { hasText: 'avg' }).first()
    ).toBeVisible();
  });

  test('RPE target: routine stores it, session template carries it, analysis reports it', async ({ request }) => {
    // Steve's backlog #5 / phase-plan 3-2: programs use RPE 7–8 targets; the
    // column existed (migration 035) but nothing in the app could set or show
    // one. This test pins the full chain: routine → start-workout template →
    // logged set RPEs → post-finish target-analysis.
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

    // Find the saved routine through the API (the builder closes on save).
    const list = await api(request, token, 'GET', '/routines');
    const routines = list.routines || list;
    const saved = (Array.isArray(routines) ? routines : []).find(r => r.name === name);
    expect(saved, 'saved routine not found').toBeTruthy();
    const detail = await api(request, token, 'GET', `/routines/${saved.id}`);
    expect(detail.exercises[0].target_rpe).toBe(8);
  });
});