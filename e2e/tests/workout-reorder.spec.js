// Phase 3-3: drag reorder in the active workout (All Exercises modal).
// One sortable implementation for mouse and touch, following the app's
// reorder_mode preference: 'drag' shows ⠿ handles, 'arrows' shows only ↑↓.
// The order is persisted through the existing autosave PUT
// /workouts/:id/exercises/order and must survive a refresh.
const { test, expect } = require('@playwright/test');
const { apiLogin, api, cancelActive, exerciseId, preparePage, openApp, today } = require('./helpers');

test.describe('workout reorder (3-3)', () => {
  let token;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
  });

  /** A routine with three exercises in a known order; starts a workout from it. */
  async function makeRoutine(request, tag) {
    const bench = await exerciseId(request, 'Bench Press');
    const press = await exerciseId(request, 'Overhead Press');
    const row = await exerciseId(request, 'Rowing Machine');
    const name = `E2E Reorder ${tag}`;
    const created = await api(request, token, 'POST', '/routines', {
      name,
      exercises: [
        { exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
        { exercise_id: press, order_index: 2, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
        { exercise_id: row, order_index: 3, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
      ],
    });
    await api(request, token, 'POST', `/routines/${created.routine.id}/start-workout`, { workout_date: today() });
    return { routineName: name, names: ['Bench Press', 'Overhead Press', 'Rowing Machine'] };
  }

  /** Opens the All Exercises modal (the workout is already running). */
  async function openModal(page) {
    await page.getByRole('button', { name: 'View all exercises' }).click();
    await expect(page.locator('.exercises-list .exercise-list-item')).toHaveCount(3);
  }

  /** Current exercise order straight from the server, by name. */
  async function serverOrder(request) {
    const active = await api(request, token, 'GET', '/workouts/active');
    return [...active.exercises].sort((a, b) => a.order_index - b.order_index).map(e => e.exercise_name);
  }

  test('drag mode: ⠿ handle drags a row to the top, order persists', async ({ page, request }, testInfo) => {
    // Mouse-drag only: the phone rows use a long-press TouchSensor, which a
    // mouse drag can't represent (same rule as the open-day builder test).
    // Touch drags ride on the same dnd-kit path as the routine chips.
    test.skip(testInfo.project.name === 'phone', 'mouse drag is not representative on the phone project');
    await api(request, token, 'PUT', '/users/me/preferences', { reorder_mode: 'drag' });
    const { names } = await makeRoutine(request, Date.now());

    await preparePage(page, token);
    await openApp(page, { resume: true });
    await openModal(page);

    const rows = page.locator('.exercises-list .exercise-list-item');
    // Handles only exist in drag mode.
    await expect(rows.first().getByRole('button', { name: /^Reorder / })).toHaveCount(1);

    // Drag the last row's handle onto the first row (closestCenter collision).
    const handle = rows.nth(2).getByRole('button', { name: /^Reorder / });
    const firstRow = rows.nth(0);
    await handle.hover();
    const hBox = await handle.boundingBox();
    const fBox = await firstRow.boundingBox();
    await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hBox.x + 20, hBox.y + 20, { steps: 3 });
    await page.mouse.move(fBox.x + fBox.width / 2, fBox.y + fBox.height / 2, { steps: 10 });
    await page.mouse.up();

    // The modal list re-orders immediately.
    await expect(rows.nth(0)).toContainText(names[2]);

    // Autosave lands ~1s after the change; the server order follows.
    await page.waitForTimeout(1500);
    expect(await serverOrder(request)).toEqual([names[2], names[0], names[1]]);

    // A refresh restores the new order (workout recovery keeps it).
    await page.reload();
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await page.getByRole('button', { name: 'View all exercises' }).click();
    await expect(page.locator('.exercises-list .exercise-list-item').nth(0)).toContainText(names[2]);

    await cancelActive(request, token);
  });

  test('arrows mode: no handles, ↑↓ still reorder and persist', async ({ page, request }) => {
    await api(request, token, 'PUT', '/users/me/preferences', { reorder_mode: 'arrows' });
    const { names } = await makeRoutine(request, Date.now());

    await preparePage(page, token);
    await openApp(page, { resume: true });
    await openModal(page);

    const rows = page.locator('.exercises-list .exercise-list-item');
    await expect(rows.first().getByRole('button', { name: /^Reorder / })).toHaveCount(0);

    // Move the first row down one slot.
    await rows.nth(0).getByRole('button', { name: 'Move down' }).click();
    await expect(rows.nth(1)).toContainText(names[0]);

    await page.waitForTimeout(1500);
    expect(await serverOrder(request)).toEqual([names[1], names[0], names[2]]);

    await cancelActive(request, token);
  });

  test('a quick tap on a row still selects it, not a drag', async ({ page, request }) => {
    await api(request, token, 'PUT', '/users/me/preferences', { reorder_mode: 'drag' });
    const { names } = await makeRoutine(request, Date.now());

    await preparePage(page, token);
    await openApp(page, { resume: true });
    await openModal(page);

    // Tap the last row's info area (short, no movement — below the 5px
    // activation). On a narrow phone the row's centre lands on the ↑↓ buttons,
    // so aim at the name instead.
    await page.locator('.exercises-list .exercise-list-item').nth(2).locator('.exercise-info').click();
    // The modal closes on the tapped exercise; the order is untouched.
    await expect(page.locator('.modal-content').filter({ has: page.getByRole('heading', { name: 'All Exercises' }) })).toHaveCount(0);
    expect(await serverOrder(request)).toEqual(names);

    await cancelActive(request, token);
  });
});
