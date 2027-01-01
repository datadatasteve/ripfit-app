// Timed-work audio (Phase 3-2): the workout timers' 3-2-1 lead-in and the
// per-second clicks option. The sound schedule is recorded from the page's
// oscillators (same technique as start-set.spec.js).
//   lead-in beeps: 660 Hz ticks, 990 Hz "go" (audioCues LEAD_IN_*)
//   clicks:        1047 Hz tick, 1568 Hz accent (CLICK_SOUNDS)
//   transition beep (clicks off): 880 Hz (useCountdown)
const { test, expect } = require('@playwright/test');
const { apiLogin, api, cancelActive, exerciseId, preparePage, recordOscillators, openApp, today } = require('./helpers');

const HZ = { lead: 660, go: 990, beep: 880, tick: 1047, accent: 1568 };

/** Opens the inline timer panel and picks Interval Timer. */
async function openIntervalTimer(page) {
  await page.getByRole('button', { name: '⏱ Timers' }).click();
  await page.getByRole('button', { name: 'Interval Timer', exact: true }).click();
}

/** Fills the interval fields; IntField commits on blur or Enter — Enter is explicit. */
async function fillIntervalFields(page, { work, rest, rounds }) {
  for (const [label, value] of [['Work (sec)', work], ['Rest (sec)', rest], ['Rounds', rounds]]) {
    if (value == null) continue;
    const field = page.getByLabel(label);
    await field.fill(String(value));
    await field.press('Enter');
  }
}

/** Clicks the panel's Start button. */
async function startTimerRun(page) {
  await page.locator('.wt-panel-actions').getByRole('button', { name: 'Start', exact: true }).click();
}

test.describe('timed-work audio', () => {
  let token, bench;
  test.beforeEach(async ({ request }) => {
    token = await apiLogin(request);
    await cancelActive(request, token);
    bench = await exerciseId(request, 'Bench Press');
    const { routine } = await api(request, token, 'POST', '/routines', {
      name: `E2E Timer Audio ${Date.now()}`,
      exercises: [{ exercise_id: bench, order_index: 1, target_sets: 1 }],
    });
    await api(request, token, 'POST', `/routines/${routine.id}/start-workout`, { workout_date: today() });
  });

  test('Start shows a 3-2-1 lead-in: three ticks then the go beep, clicks off by default', async ({ page }) => {
    test.setTimeout(60_000);
    await recordOscillators(page);
    await preparePage(page, token);
    await openApp(page, { resume: true });

    // Clicks are an option: off until asked for.
    await openIntervalTimer(page);
    await expect(page.getByTestId('wt-clicks-btn')).toHaveText('Clicks: Off');
    await fillIntervalFields(page, { work: 5, rest: 0, rounds: 1 });
    await startTimerRun(page);

    await expect(page.getByTestId('wt-leadin')).toBeVisible();
    await expect(page.getByTestId('wt-leadin-count')).toHaveText('3');
    // The lead-in runs out and the first phase begins as the "go" sounds.
    await expect(page.getByTestId('wt-leadin')).toHaveCount(0, { timeout: 6_000 });
    await expect(page.locator('.wt-clock-phase')).toHaveText('Work');
    await expect(page.locator('.wt-clock-phase')).toHaveText('Complete', { timeout: 12_000 });

    const osc = await page.evaluate(() => window.__osc);
    const freqs = osc.map(o => o.f);
    expect(freqs.slice(0, 4)).toEqual([HZ.lead, HZ.lead, HZ.lead, HZ.go]);
    // The three ticks and the "go" land one second apart.
    for (let i = 1; i < 4; i++) expect(osc[i].t - osc[i - 1].t).toBeCloseTo(1, 1);
    expect(freqs).not.toContain(HZ.tick);    // clicks off: no per-second ticks
    expect(freqs).toContain(HZ.beep);        // clicks off: the transition beep marks the end
  });

  test('clicks on: a tick every second, an accent at the phase change, no transition beeps', async ({ page }) => {
    test.setTimeout(60_000);
    await recordOscillators(page);
    await preparePage(page, token);
    await openApp(page, { resume: true });

    // Turn clicks on, then start: work 4 s, rest 2 s, 1 round.
    await openIntervalTimer(page);
    const clicks = page.getByTestId('wt-clicks-btn');
    await expect(clicks).toHaveText('Clicks: Off');
    await clicks.click();
    await expect(clicks).toHaveText('Clicks: On');
    await expect(clicks).toHaveAttribute('aria-pressed', 'true');
    await fillIntervalFields(page, { work: 4, rest: 2, rounds: 1 });
    await startTimerRun(page);

    await expect(page.locator('.wt-clock-phase')).toHaveText('Complete', { timeout: 15_000 });
    await page.waitForTimeout(300);   // let the last scheduled click register

    const osc = await page.evaluate(() => window.__osc);
    const freqs = osc.map(o => o.f);
    // Lead-in, then one click per second: the 4 s work phase gets ticks for
    // seconds 2-4 (its first second is the lead-in's "go"), the 2 s rest phase
    // gets an accent then a tick.
    expect(freqs).toEqual([HZ.lead, HZ.lead, HZ.lead, HZ.go, HZ.tick, HZ.tick, HZ.tick, HZ.accent, HZ.tick]);
    // Every click one second apart, from the "go" through the last rest tick.
    for (let i = 4; i < osc.length; i++) expect(osc[i].t - osc[i - 1].t).toBeCloseTo(1, 1);
    expect(freqs).not.toContain(HZ.beep);   // clicks replace the transition beep
  });

  test('the clicks choice survives a reload; Sound off silences lead-in and clicks', async ({ page }) => {
    test.setTimeout(60_000);
    await recordOscillators(page);
    await preparePage(page, token);
    await openApp(page, { resume: true });

    await openIntervalTimer(page);
    const clicks = page.getByTestId('wt-clicks-btn');
    await expect(clicks).toHaveText('Clicks: Off');
    await clicks.click();
    await expect(clicks).toHaveText('Clicks: On');

    // The choice is remembered across a reload.
    await openApp(page, { resume: true });
    await openIntervalTimer(page);
    await expect(page.getByTestId('wt-clicks-btn')).toHaveText('Clicks: On');

    // Sound off: the lead-in and the clicks are both silent (the timer still
    // runs — the countdown is visible).
    const sound = page.getByRole('button', { name: /Sound:/ });
    await sound.click();
    await expect(sound).toHaveText('🔇 Sound: Off');
    await startTimerRun(page);
    await expect(page.getByTestId('wt-leadin')).toBeVisible();
    await page.waitForTimeout(4_500);   // lead-in (3 s) plus the first phase seconds
    const osc = await page.evaluate(() => window.__osc);
    expect(osc).toHaveLength(0);
  });
});
