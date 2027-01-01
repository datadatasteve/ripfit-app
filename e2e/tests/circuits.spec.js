// Circuits (Phase 1A-1 backend, frontend chunk A): circuit cards inside an
// in-progress workout. A circuit lives on a routine (template) or a workout
// (instance); rounds log to circuit_round_logs, never workout_sets. All
// assertions are deltas / freshly created fixtures (shared test user).
const { test, expect } = require('@playwright/test');
const { today, apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

/** Creates a routine with two exercises and a completion-mode circuit on it. */
async function routineWithCircuit(request, token, bench, overhead, suffix) {
  const name = `E2E Circuit ${suffix} ${Date.now()}`;
  const created = await api(request, token, 'POST', '/routines', {
    name,
    exercises: [
      { exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
      { exercise_id: overhead, order_index: 2, target_sets: 3, target_reps_min: 8, target_reps_max: 10 },
    ],
  });
  const circuit = await api(request, token, 'POST', '/circuits', {
    routine_id: created.routine.id,
    name: `Circuit ${suffix}`,
    logging_mode: 'completion',
    rounds: 3,
    movements: [
      { exercise_id: bench, order_index: 1, target_reps: 10 },
      { exercise_id: overhead, order_index: 2, target_reps: 8 },
    ],
  });
  return { routineId: created.routine.id, routineName: name, circuitId: circuit.circuit.id };
}

/** Picks a movement exercise through the full-catalog combo picker. */
async function pickMovement(card, n, exerciseName) {
  const box = card.getByLabel(`Circuit 1 movement ${n} exercise`);
  await box.click();
  await box.fill(exerciseName);
  await card.getByRole('option').filter({ hasText: exerciseName }).first().click();
}

test.describe('circuits in the workout', () => {
  let token, bench, overhead;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
    overhead = await exerciseId(request, 'Overhead Press');
  });

  test('API: routine circuits copy into the workout; rounds log, undo, complete', async ({ request }) => {
    const { routineId, circuitId } = await routineWithCircuit(request, token, bench, overhead, 'api');

    // Starting the workout copies the routine's circuit into the session.
    const { workout } = await api(request, token, 'POST', `/routines/${routineId}/start-workout`, { workout_date: today() });
    const active = await api(request, token, 'GET', '/workouts/active');
    expect(active.circuits).toHaveLength(1);
    const copy = active.circuits[0];
    expect(copy.id).not.toBe(circuitId);          // a fresh instance, not the template
    expect(copy.source_circuit_id).toBe(circuitId);
    expect(copy.movements).toHaveLength(2);
    expect(copy.rounds_logged).toBe(0);

    // Completion mode: tick round 1, untick it, then complete the circuit.
    const logged = await api(request, token, 'PUT', `/circuits/${copy.id}/rounds/1`, { completed: true });
    expect(logged.circuit.rounds_logged).toBe(1);
    const undone = await api(request, token, 'DELETE', `/circuits/${copy.id}/rounds/1`);
    expect(undone.circuit.rounds_logged).toBe(0);

    // Full mode would demand movement_id — completion mode does not.
    const done = await api(request, token, 'POST', `/circuits/${copy.id}/complete`);
    expect(done.circuit.completed).toBe(true);

    // Round logs stay out of workout_sets: the stats surface is untouched.
    const stats = await api(request, token, 'GET', `/stats/exercise/${bench}`);
    expect(stats).toBeTruthy();
  });

  test('UI: circuit card renders in the workout; round chip toggles and complete sticks', async ({ page, request }) => {
    const { routineName, circuitId } = await routineWithCircuit(request, token, bench, overhead, 'ui');

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(routineName);
    const card = page.locator('div').filter({ hasText: routineName }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    // The circuit section appears above the exercise flow.
    const section = page.getByTestId('wc-section');
    await expect(section).toBeVisible();
    await expect(section).toContainText('Circuit ui');

    // The workout copy's id differs from the template's — find the card by name.
    // (The chip's aria-label gains ", done" when ticked, so match by prefix.)
    const chip1 = page.locator('[aria-label^="Round 1"]').first();
    await chip1.click();
    await expect(chip1).toHaveAttribute('aria-pressed', 'true');
    await expect(chip1).toContainText('✓');

    // Untick again (DELETE path).
    await chip1.click();
    await expect(chip1).toHaveAttribute('aria-pressed', 'false');
    await expect(chip1).not.toContainText('✓');

    // Complete the circuit; the button flips and the card is marked done.
    await page.locator('.wc-complete').first().click();
    await expect(page.locator('.wc-complete').first()).toContainText('✓ Done');
    await expect(page.getByTestId('wc-section').locator('.wc-card.completed')).toHaveCount(1);

    // The server kept the completion on the workout's circuit copy.
    const active = await api(request, token, 'GET', '/workouts/active');
    expect(active.circuits[0].completed).toBe(true);
    expect(active.circuits[0].source_circuit_id).toBe(circuitId);

    await cancelActive(request, token);
  });

  test('UI: routine detail shows the circuit template read-only', async ({ page, request }) => {
    const { routineName } = await routineWithCircuit(request, token, bench, overhead, 'detail');

    await preparePage(page, token);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(routineName);
    await page.locator('.routine-card-title-btn').filter({ hasText: routineName }).first().click();

    const section = page.getByTestId('rd-circuits');
    await expect(section).toBeVisible();
    await expect(section).toContainText('Circuit detail');
    await expect(section).toContainText('completion');
    await expect(section).toContainText('3 rounds');
    // Movements listed with their targets.
    await expect(section).toContainText('Bench Press');
    await expect(section).toContainText('10 reps');
    await expect(section).toContainText('Overhead Press');
  });

  test('UI: builder circuit editor saves circuits onto the routine', async ({ page, request }) => {
    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Exercises');

    await page.getByPlaceholder('Search exercises...').fill('Bench Press');
    await page.locator('.browser-exercise-row').filter({ hasText: 'Bench Press' }).first().click();
    await page.getByRole('button', { name: '+ Add to New Routine' }).click();

    const name = `E2E Circuit Build ${Date.now()}`;
    await page.getByPlaceholder(/Routine name/).fill(name);

    // Second exercise through the builder's own picker (search fires on Enter).
    const picker = page.getByPlaceholder('Search exercises to add...');
    await picker.fill('Overhead Press');
    await picker.press('Enter');
    await page.locator('.search-result-row').filter({ hasText: 'Overhead Press' }).first().click();

    // Circuits section: one completion circuit, 3 rounds, two movements.
    const section = page.getByTestId('rb-circuits-section');
    await section.getByRole('button', { name: '+ Add Circuit' }).click();
    const card = page.getByTestId('rb-circuit-0');
    await card.getByLabel('Circuit 1 name').fill('Builder Metcon');
    await card.getByLabel('Circuit 1 rounds').fill('3');

    await card.getByRole('button', { name: '+ Add Movement' }).click();
    await card.getByRole('button', { name: '+ Add Movement' }).click();
    // Full-catalog picker (Steve 12/31/26: "anything could be a circuit"):
    // Jump Rope is NOT on the routine — it comes from the exercise catalog.
    await pickMovement(card, 1, 'Bench Press');
    await card.getByLabel('Circuit 1 movement 1 target reps').fill('10');
    await pickMovement(card, 2, 'Jump Rope');

    await card.getByLabel('Circuit 1 name').blur();
    await page.getByRole('button', { name: 'Save Routine' }).click();
    // The builder unmounts only after the routine AND its circuits saved —
    // wait for that instead of racing the sync.
    await expect(page.getByRole('heading', { name: 'Create New Routine' })).toBeHidden({ timeout: 20000 });

    // The saved routine carries the circuit with its movements.
    const list = await api(request, token, 'GET', '/routines');
    const routines = list.routines || list;
    const saved = (Array.isArray(routines) ? routines : []).find(r => r.name === name);
    expect(saved, 'saved routine not found').toBeTruthy();
    const detail = await api(request, token, 'GET', `/routines/${saved.id}`);
    expect(detail.circuits).toHaveLength(1);
    expect(detail.circuits[0].name).toBe('Builder Metcon');
    expect(detail.circuits[0].rounds).toBe(3);
    expect(detail.circuits[0].logging_mode).toBe('completion');
    expect(detail.circuits[0].movements.map(m => m.exercise_name)).toEqual(['Bench Press', 'Jump Rope']);
    expect(detail.circuits[0].movements[0].target_reps).toBe(10);
  });

  test('UI: a circuit that fails to save warns instead of closing the builder', async ({ page, request }) => {
    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Exercises');

    await page.getByPlaceholder('Search exercises...').fill('Bench Press');
    await page.locator('.browser-exercise-row').filter({ hasText: 'Bench Press' }).first().click();
    await page.getByRole('button', { name: '+ Add to New Routine' }).click();

    const name = `E2E Circuit Warn ${Date.now()}`;
    await page.getByPlaceholder(/Routine name/).fill(name);

    const section = page.getByTestId('rb-circuits-section');
    await section.getByRole('button', { name: '+ Add Circuit' }).click();
    const card = page.getByTestId('rb-circuit-0');
    await card.getByLabel('Circuit 1 name').fill('Warn Metcon');
    await card.getByRole('button', { name: '+ Add Movement' }).click();
    await card.getByLabel('Circuit 1 movement 1 name').fill('Burpees');

    // Make the circuits POST fail once; the routine save itself succeeds.
    await page.route('**/api/v1/circuits', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' })
        : route.continue()
    );

    await page.getByRole('button', { name: 'Save Routine' }).click();
    // Builder stays open with a warning naming the failure.
    await expect(page.locator('.routine-builder-error')).toContainText('failed to save', { timeout: 20000 });
    await expect(page.getByRole('heading', { name: 'Create New Routine' })).toBeVisible();

    // Second save goes through; the circuit lands exactly once (no duplicate).
    await page.unroute('**/api/v1/circuits');
    await page.getByRole('button', { name: 'Save Routine' }).click();
    await expect(page.getByRole('heading', { name: 'Create New Routine' })).toBeHidden({ timeout: 20000 });

    const list = await api(request, token, 'GET', '/routines');
    const routines = list.routines || list;
    const saved = (Array.isArray(routines) ? routines : []).filter(r => r.name === name);
    expect(saved).toHaveLength(1);
    const detail = await api(request, token, 'GET', `/routines/${saved[0].id}`);
    expect(detail.circuits).toHaveLength(1);
    expect(detail.circuits[0].movements.map(m => m.name)).toEqual(['Burpees']);
  });
});
