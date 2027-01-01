// Phase 4-9: open-day suggestions (chat-29, Steve 12/31/26). An open day
// inside a program is a session the user shapes themselves. These tests pin
// the suggestions endpoint's shape and the UI chain: builder open-day chip →
// saved day_type → ProgramDetail open-day section (suggestions + Start Open
// Session, which uses the free-start flow). All assertions are deltas against
// a shared test user (suite test-order rule).
const { test, expect } = require('@playwright/test');
const { apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

test.describe('open day', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
  });

  /** A 1-week program: one workout day, one rest day, one open day. */
  async function makeProgram(request, tag) {
    const routine = await api(request, token, 'POST', '/routines', {
      name: `E2E Open Routine ${tag}`,
      exercises: [{ exercise_id: bench, order_index: 1, target_sets: 3, target_reps_min: 8, target_reps_max: 10 }],
    });
    const created = await api(request, token, 'POST', '/programs', {
      name: `E2E Open ${tag}`,
      duration_weeks: 1,
      days: [
        { week_number: 1, day_of_week: 0, order_index: 1, routine_id: routine.routine.id },
        { week_number: 1, day_of_week: 1, order_index: 2, is_rest_day: true },
        { week_number: 1, day_of_week: 2, order_index: 3, routine_id: null, is_rest_day: false, day_type: 'open_day' },
      ],
    });
    return { programId: created.program.id, routineId: routine.routine.id };
  }

  test('API: suggestions endpoint returns the five material groups', async ({ request }) => {
    const { programId } = await makeProgram(request, Date.now());

    const sugg = await api(request, token, 'GET', `/programs/${programId}/open-day-suggestions`);
    expect(Array.isArray(sugg.goals)).toBe(true);
    expect(Array.isArray(sugg.program_goals)).toBe(true);
    expect(Array.isArray(sugg.injuries)).toBe(true);
    expect(Array.isArray(sugg.journal)).toBe(true);
    expect(Array.isArray(sugg.exercises)).toBe(true);

    // The program's own goals show up under program_goals.
    await api(request, token, 'POST', `/programs/${programId}/goals`, { name: 'Bench 225' });
    const withGoals = await api(request, token, 'GET', `/programs/${programId}/open-day-suggestions`);
    expect(withGoals.program_goals.some(g => g.name === 'Bench 225')).toBe(true);
  });

  test('UI: builder open-day chip, detail section, and Start Open Session', async ({ page, request }) => {
    const { programId } = await makeProgram(request, Date.now());

    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Workouts');
    await page.getByRole('button', { name: 'Programs' }).click();
    const card = page.locator('.ph-program-card').filter({ hasText: `E2E Open ` }).last();
    await card.click();

    // Open days are not counted as program workouts.
    const detail = await api(request, token, 'GET', `/programs/${programId}`);
    const openDay = detail.days.find(d => d.day_type === 'open_day');
    expect(openDay).toBeTruthy();
    const progress = await api(request, token, 'GET', `/programs/${programId}/progress`);
    expect(progress.total_workout_days).toBe(1);

    // Overview tab shows the open-day section.
    await expect(page.locator('.pd-open-section')).toContainText('Open Day');

    // Suggestions load on demand.
    await page.getByRole('button', { name: 'What should I work on?' }).click();
    await expect(page.locator('.pd-open-suggestions')).toBeVisible();
    await page.getByRole('button', { name: 'Hide suggestions' }).click();
    await expect(page.locator('.pd-open-suggestions')).toHaveCount(0);

    // Schedule tab marks the day "Open" (not Rest, not a workout).
    await page.getByRole('button', { name: 'Schedule' }).click();
    await expect(page.locator('.pd-cal-open-label')).toHaveText('Open');

    // Start Open Session runs the free-start flow.
    await page.getByRole('button', { name: 'Overview' }).click();
    await page.getByRole('button', { name: 'Start Open Session' }).click();
    const active = await api(request, token, 'GET', '/workouts/active');
    expect(active.workout.workout_type).toBe('open');
    expect(active.routine_name).toMatch(/^Open Session — /);

    await cancelActive(request, token);
  });

  test('UI: builder palette Open Day chip saves day_type open_day', async ({ page, request }, testInfo) => {
    // Mouse-drag only: the phone builder uses a long-press TouchSensor, which
    // a raw-mouse test can't represent. Open-day builder flow is desktop-verified;
    // touch drag rides on the same dnd-kit path as routine chips.
    test.skip(testInfo.project.name === 'phone', 'mouse drag is not representative on the phone project');
    const name = `E2E Open Builder ${Date.now()}`;

    // The palette lists every routine, and the suite leaks a few per run; at
    // 500+ chips the page outgrows any sane viewport and the Open Day chip
    // falls off-screen. Clear old E2E routines first — every test makes its
    // own, and the suite runs in order (one shared user).
    const { routines } = await api(request, token, 'GET', '/routines');
    for (const r of routines) {
      if (r.name.startsWith('E2E')) await api(request, token, 'DELETE', `/routines/${r.id}`);
    }

    await preparePage(page, token);
    await openApp(page);
    await goTo(page, 'Workouts');
    await page.getByRole('button', { name: 'Programs' }).click();
    await page.getByRole('button', { name: '+ New Program' }).click();

    await page.getByPlaceholder(/program name/i).fill(name);
    // Drag the Open Day palette chip onto Monday of week 1 (dnd-kit: press,
    // move past the 5px activation constraint, release over the cell).
    const chip = page.locator('.pb-routine-chip', { hasText: 'Open Day' });
    const cell = page.locator('.pb-cal-row').nth(1).locator('.pb-cal-cell').nth(0); // header row is nth(0); first cell = Monday
    // The palette column holds every routine the suite has made, so the page
    // can outgrow any fixed viewport and chip/cell coordinates diverge. Grow
    // the viewport until both share one view (bounded, to stay sane).
    let chipBox, cellBox;
    for (let i = 0; i < 6; i++) {
      const h = Math.min(Math.max((await page.evaluate(() => document.documentElement.scrollHeight)) + 200, 1200), 30000);
      await page.setViewportSize({ width: 1280, height: h });
      await page.waitForTimeout(100);
      chipBox = await chip.boundingBox();
      cellBox = await cell.boundingBox();
      if (chipBox.y + chipBox.height < h && cellBox.y + cellBox.height < h) break;
    }
    await page.mouse.move(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(chipBox.x + 20, chipBox.y + 20, { steps: 3 });
    await page.mouse.move(cellBox.x + cellBox.width / 2, cellBox.y + cellBox.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(cell.locator('.pb-open-label')).toHaveText('Open');

    // Save lands in the builder's default 4-week program; only Monday W1 is set.
    await page.getByRole('button', { name: 'Create Program' }).click();
    await expect(page.locator('.pd-title')).toHaveText(name);

    const list = await api(request, token, 'GET', '/programs');
    const saved = list.programs.find(p => p.name === name);
    const detail = await api(request, token, 'GET', `/programs/${saved.id}`);
    expect(detail.days).toHaveLength(1);
    expect(detail.days[0].day_type).toBe('open_day');
    expect(detail.days[0].is_rest_day).toBe(false);
  });
});