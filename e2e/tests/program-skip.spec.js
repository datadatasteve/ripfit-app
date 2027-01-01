// Phase 4-4: program-day skip. The backend (Phase 1A-1) has had the skip
// endpoints all along; this pins the lifecycle (skip → idempotent re-skip →
// progress counting → rest-day refusal → undo) and the new ProgramDetail
// controls (Skip / Skipped + Undo on the Schedule tab). All assertions are
// deltas against a shared test user (suite test-order rule).
const { test, expect } = require('@playwright/test');
const { apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

const API = process.env.E2E_API_URL || 'http://localhost:3000/api/v1';

test.describe('program day skip', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
  });

  /** Creates a 1-week program: two workout days (same routine) + one rest day. */
  async function makeProgram(request, tag) {
    const routine = await api(request, token, 'POST', '/routines', {
      name: `E2E Skip Routine ${tag}`,
      exercises: [{ exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 }],
    });
    const created = await api(request, token, 'POST', '/programs', {
      name: `E2E Skip ${tag}`,
      duration_weeks: 1,
      days: [
        { week_number: 1, day_of_week: 0, order_index: 1, routine_id: routine.routine.id },
        { week_number: 1, day_of_week: 1, order_index: 2, routine_id: routine.routine.id },
        { week_number: 1, day_of_week: 2, order_index: 3, is_rest_day: true },
      ],
    });
    return { programId: created.program.id, routineId: routine.routine.id };
  }

  test('API: skip lifecycle — mark, re-mark, count, rest-day refusal, undo', async ({ request }) => {
    const { programId } = await makeProgram(request, Date.now());

    const detail = await api(request, token, 'GET', `/programs/${programId}`);
    expect(detail.days.every(d => d.skip == null)).toBe(true);
    const workoutDay = detail.days.find(d => !d.is_rest_day);
    const restDay = detail.days.find(d => d.is_rest_day);

    // Skip with a reason.
    const skipped = await api(request, token, 'POST', `/programs/${programId}/days/${workoutDay.id}/skip`, { reason: 'Travel' });
    expect(skipped.skip.reason).toBe('Travel');

    // The day stays on the schedule, now carrying the skip.
    const after = await api(request, token, 'GET', `/programs/${programId}`);
    const marked = after.days.find(d => d.id === workoutDay.id);
    expect(marked.skip).toBeTruthy();
    expect(marked.skip.reason).toBe('Travel');

    // Re-skipping updates the reason instead of duplicating.
    const again = await api(request, token, 'POST', `/programs/${programId}/days/${workoutDay.id}/skip`, { reason: 'Sick' });
    expect(again.skip.reason).toBe('Sick');

    // Progress counts it separately and never as completed.
    const progress = await api(request, token, 'GET', `/programs/${programId}/progress`);
    expect(progress.skipped_days).toBe(1);
    expect(progress.completed_workouts).toBe(0);

    // A rest day cannot be skipped.
    const bad = await request.fetch(`${API}/programs/${programId}/days/${restDay.id}/skip`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, data: {},
    });
    expect(bad.status()).toBe(400);

    // Undo.
    const undone = await api(request, token, 'DELETE', `/programs/${programId}/days/${workoutDay.id}/skip`);
    expect(undone.message).toBeTruthy();
    const final = await api(request, token, 'GET', `/programs/${programId}`);
    expect(final.days.find(d => d.id === workoutDay.id).skip).toBeNull();

    // Undoing again is a 404, not a crash.
    const twice = await request.fetch(`${API}/programs/${programId}/days/${workoutDay.id}/skip`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
    });
    expect(twice.status()).toBe(404);
  });

  test('UI: Schedule tab skip and undo', async ({ page, request }) => {
    const name = `E2E Skip UI ${Date.now()}`;
    const routine = await api(request, token, 'POST', '/routines', {
      name: `E2E Skip Routine ${name}`,
      exercises: [{ exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 }],
    });
    const created = await api(request, token, 'POST', '/programs', {
      name,
      duration_weeks: 1,
      days: [
        { week_number: 1, day_of_week: 0, order_index: 1, routine_id: routine.routine.id },
        { week_number: 1, day_of_week: 1, order_index: 2, routine_id: routine.routine.id },
        { week_number: 1, day_of_week: 2, order_index: 3, is_rest_day: true },
      ],
    });
    const programId = created.program.id;
    // Playwright dismisses dialogs by default; the Skip button confirms first.
    page.on('dialog', d => d.accept());

    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Workouts');
    await page.getByRole('button', { name: 'Programs' }).click();
    await page.locator('.ph-program-card').filter({ hasText: name }).click();

    await page.getByRole('button', { name: 'Schedule' }).click();
    const row = page.locator('.pd-day-row').first();
    await expect(row).toContainText(`E2E Skip Routine ${name}`);

    // Skip: the row flips to Skipped with an Undo, and the progress line
    // picks up the skipped count.
    await row.getByRole('button', { name: 'Skip' }).click();
    await expect(row).toContainText('Skipped');
    await expect(page.locator('.pd-progress-labels')).toContainText('1 skipped');

    // Undo: back to a startable/skippable day.
    await row.getByRole('button', { name: 'Undo' }).click();
    await expect(row.getByRole('button', { name: 'Skip' })).toBeVisible();
    await expect(page.locator('.pd-progress-labels')).not.toContainText('skipped');

    // The server agrees.
    const detail = await api(request, token, 'GET', `/programs/${programId}`);
    expect(detail.days.find(d => !d.is_rest_day).skip).toBeNull();
  });
});