// Phase 2-1: admin coverage tables, the exercise detail page, and the
// in-workout video button. Video links point at localhost (every other host is
// blocked by preparePage), so nothing is downloaded from outside.
const { test, expect } = require('@playwright/test');
const { API, USER, apiLogin, api, cancelActive, exerciseId, preparePage, openApp, goTo } = require('./helpers');

const ADMIN = { email: 'e2e-admin@ripfit.test', password: USER.password };   // seed/seed.sql
const VIDEO_M = 'http://localhost:5173/ripfit-app/e2e-demo-male.mp4';
const VIDEO_F = 'http://localhost:5173/ripfit-app/e2e-demo-female.mp4';

async function adminLogin(request) {
  const res = await request.post(`${API}/auth/login`, { data: ADMIN });
  expect(res.status(), 'admin login failed: re-run seed/seed.sql').toBe(200);
  return (await res.json()).token;
}

/** Signs the page in as `token` and opens a stored view (sessionStorage ripfit_view:*). */
async function openAs(page, token, views) {
  await preparePage(page, null);
  await page.addInitScript(([t, v]) => {
    if (!sessionStorage.getItem('__e2e_signed_in')) {
      localStorage.setItem('ripfit_token', t);
      for (const [k, val] of Object.entries(v)) sessionStorage.setItem(`ripfit_view:${k}`, JSON.stringify(val));
      sessionStorage.setItem('__e2e_signed_in', '1');
    }
  }, [token, views]);
  await page.goto('./');
}

test.describe('Phase 2-1', () => {
  let adminToken, userToken, bench, ohp;
  test.beforeEach(async ({ request }) => {
    adminToken = await adminLogin(request);
    userToken = await apiLogin(request);
    await cancelActive(request, userToken);
    bench = await exerciseId(request, 'Bench Press');
    ohp = await exerciseId(request, 'Overhead Press');
    // Known state: Bench Press has both demos and mapped muscles, Overhead Press has no video.
    await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${bench}`, {
      video_url_male: VIDEO_M, video_url_female: VIDEO_F, muscles_primary: ['chest'], muscles_secondary: ['triceps', 'front-deltoids'],
    });
    await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${ohp}`, {
      video_url_male: null, video_url_female: null,
      // Empty muscles so the inline-edit test's chip clicks are pure adds on
      // a fresh database too (the chips toggle, not set).
      muscles_primary: [], muscles_secondary: [],
    });
    await api(request, userToken, 'PUT', '/users/me/preferences', { exercise_video_visible: false, exercise_video_demo: 'male' });
    const al = await request.get(`${API}/admin/exercises/${bench}/aliases`, { headers: { Authorization: `Bearer ${adminToken}` } });
    if (!(await al.json()).aliases.some(a => a.alias === 'Flat bench press')) {
      await api(request, adminToken, 'POST', `/admin/exercises/${bench}/aliases`, { alias: 'Flat bench press' });
    }
  });

  test('coverage tables: filter, inline edit, bad link refused, non-admin refused', async ({ page, request }) => {
    await openAs(page, adminToken, { view: 'admin', 'admin:tab': 'Coverage', 'admin:coverage': 'video' });
    const table = page.getByTestId('cov-video');
    await expect(table.getByRole('heading', { name: /with and without video/ })).toBeVisible();
    // "Without video" is the default filter: Overhead Press is listed, Bench Press is not.
    await table.getByRole('searchbox').fill('Press');
    await table.getByRole('searchbox').press('Enter');
    const ohpRow = table.getByTestId(`cov-row-${ohp}`);
    await expect(ohpRow).toBeVisible();
    await expect(table.getByTestId(`cov-row-${bench}`)).toHaveCount(0);
    // A bad link is refused with a clear message, and nothing is saved.
    await ohpRow.getByRole('button', { name: 'Edit' }).click();
    await table.getByPlaceholder(/youtu\.be/).fill('https://example.com/not-a-video');
    await table.getByRole('button', { name: 'Save' }).click();
    await expect(table.getByRole('alert')).toContainText('not a video link');
    expect((await api(request, adminToken, 'GET', `/workouts/exercises/${ohp}`)).video_url_male).toBeNull();
    // A YouTube link saves.
    await table.getByPlaceholder(/youtu\.be/).fill('https://youtu.be/abcDEF12345');
    await table.getByRole('button', { name: 'Save' }).click();
    await expect(ohpRow.getByText('Saved')).toBeVisible();
    await expect(ohpRow).toContainText('Male');
    expect((await api(request, adminToken, 'GET', `/workouts/exercises/${ohp}`)).video_url_male).toBe('https://youtu.be/abcDEF12345');
    // "With video" now lists both.
    await table.getByRole('button', { name: /^With video/ }).click();
    await expect(table.getByTestId(`cov-row-${ohp}`)).toBeVisible();
    await expect(table.getByTestId(`cov-row-${bench}`)).toBeVisible();

    // Muscles table: inline edit with the canonical chips.
    await page.getByRole('button', { name: 'Muscles', exact: true }).click();
    const mt = page.getByTestId('cov-muscles');
    await mt.getByRole('button', { name: /^All/ }).click();
    await mt.getByRole('searchbox').fill('Overhead Press');
    await mt.getByRole('searchbox').press('Enter');
    const mrow = mt.getByTestId(`cov-row-${ohp}`);
    await mrow.getByRole('button', { name: 'Edit' }).click();
    await mt.locator('.exm-field').filter({ hasText: 'Primary muscles' }).getByText('front-deltoids', { exact: true }).click();
    await mt.locator('.exm-field').filter({ hasText: 'Secondary muscles' }).getByText('triceps', { exact: true }).click();
    await mt.getByRole('button', { name: 'Save' }).click();
    await expect(mrow).toContainText('Front delts');
    const saved = await api(request, adminToken, 'GET', `/workouts/exercises/${ohp}`);
    expect(saved.muscles_primary).toEqual(['front-deltoids']);
    expect(saved.muscles_secondary).toEqual(['triceps']);

    // A non-admin gets a refusal from the endpoints.
    const r = await request.get(`${API}/admin/coverage/exercises?coverage=video`, { headers: { Authorization: `Bearer ${userToken}` } });
    expect(r.status()).toBe(403);
    await api(request, adminToken, 'PATCH', `/admin/coverage/exercises/${ohp}`, { video_url_male: null, muscles_primary: [], muscles_secondary: [] });
  });

  test('exercise detail page: aliases, instructions, equipment, diagram and video', async ({ page }, testInfo) => {
    await preparePage(page, userToken);
    await openApp(page);
    await goTo(page, 'Exercises');
    await page.getByPlaceholder(/Search/i).first().fill('Bench Press');
    await page.getByPlaceholder(/Search/i).first().press('Enter');
    await page.locator('.browser-exercise-row').filter({ hasText: 'Bench Press' }).first().click();
    const detail = page.locator('.browser-detail.sheet-open');
    await expect(detail.getByRole('heading', { name: 'Bench Press' })).toBeVisible();
    await expect(detail.getByTestId('detail-aliases')).toContainText('Flat bench press');
    await expect(detail.locator('.detail-tags')).toContainText(/barbell/i);
    await expect(detail.getByTestId('diagram-primary')).toContainText('Chest');
    await expect(detail.getByTestId('diagram-secondary')).toContainText('Triceps');
    // Both demos exist: the switch chooses which one plays.
    const video = detail.getByTestId('detail-video');
    await expect(video.locator('video')).toHaveAttribute('src', VIDEO_M);
    await video.getByRole('button', { name: 'Female' }).click();
    await expect(video.locator('video')).toHaveAttribute('src', VIDEO_F);
    if (testInfo.project.name === 'phone') {
      // Full page on a phone: the panel covers the whole viewport, with a Back button.
      await page.waitForTimeout(400);   // slide-up transition
      const box = await detail.boundingBox();
      const vp = page.viewportSize();
      expect(box.y).toBeLessThanOrEqual(1);
      expect(box.height).toBeGreaterThanOrEqual(vp.height - 1);
      expect(box.width).toBeGreaterThanOrEqual(vp.width - 1);
      await detail.getByRole('button', { name: 'Back to exercises' }).click();
      await expect(page.locator('.browser-detail.sheet-open')).toHaveCount(0);
    }
  });

  test('in-workout video button: only with video, remembered, male/female switch', async ({ page, request }) => {
    const name = `E2E Video ${Date.now()}`;
    await api(request, userToken, 'POST', '/routines', {
      name, exercises: [{ exercise_id: bench, order_index: 1, target_sets: 1 }, { exercise_id: ohp, order_index: 2, target_sets: 1 }],
    });
    await preparePage(page, userToken);
    await openApp(page);
    await page.getByPlaceholder('Search routines…').fill(name);
    const card = page.locator('div').filter({ hasText: name }).filter({ has: page.getByRole('button', { name: 'Start Workout' }) }).last();
    await card.getByRole('button', { name: 'Start Workout' }).click();

    const btn = page.getByTestId('wt-video-btn');
    await expect(btn).toBeVisible();
    await expect(btn).toHaveText('▶ Video');           // default hidden
    await expect(page.getByTestId('wt-video')).toHaveCount(0);
    await btn.click();
    const panel = page.getByTestId('wt-video');
    await expect(panel.locator('video')).toHaveAttribute('src', VIDEO_M);
    await panel.getByRole('button', { name: 'Female' }).click();
    await expect(panel.locator('video')).toHaveAttribute('src', VIDEO_F);
    await expect.poll(async () => (await api(request, userToken, 'GET', '/users/me')).exercise_video_visible).toBe(true);
    await expect.poll(async () => (await api(request, userToken, 'GET', '/users/me')).exercise_video_demo).toBe('female');

    // Remembered after a reload (resume the workout).
    await page.reload();
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(page.getByTestId('wt-video').locator('video')).toHaveAttribute('src', VIDEO_F);

    // An exercise with no video has no button.
    await page.getByRole('button', { name: 'View all exercises' }).click();
    await page.locator('.exercise-list-item').filter({ hasText: 'Overhead Press' }).getByRole('button', { name: 'Go' }).click();
    await expect(page.getByRole('heading', { name: 'Overhead Press' }).first()).toBeVisible();
    await expect(page.getByTestId('wt-video-btn')).toHaveCount(0);
    await api(request, userToken, 'PUT', '/users/me/preferences', { exercise_video_visible: false, exercise_video_demo: 'male' });
    await cancelActive(request, userToken);
  });
});
