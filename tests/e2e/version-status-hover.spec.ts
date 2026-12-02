import { test, expect } from '@playwright/test';

test('local snapshot version and date remain visible while Global comparison waits or fails', async ({page,request}) => {
  test.setTimeout(90000);
  const manifest = await request.get('/game-data/release-manifest.json').then(response => response.json());
  let release!: () => void;
  let comparing=false;
  const comparison = new Promise<void>(resolve => {release = resolve;});
  await page.route('**/api/v1/version-status/tracker',async route => {
    comparing=true;
    await comparison;
    await route.fulfill({status:503});
  });
  await page.route('**/game-data/version-tracker.json',route => route.fulfill({status:503}));
  try {
    await page.goto('/privacy/',{waitUntil:'domcontentloaded'});
    await expect.poll(()=>comparing,{timeout:60000}).toBe(true);
    const badge = page.locator('[data-datamine-field="version"]');
    await expect(badge).toHaveText(manifest.snapshot.version);
    await page.locator('[data-version-status-state]').focus();
    await page.keyboard.press('Enter');
    const date = new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}).format(new Date(manifest.snapshot.exportedAt));
    await expect(page.locator('#site-header-popover')).toContainText(date);
    release();
    await expect(page.locator('[data-version-status-state]')).toHaveAttribute('data-version-status-state','unavailable');
    await expect(badge).toHaveText(manifest.snapshot.version);
    await expect(page.locator('#site-header-popover')).toContainText(date);
  } finally {release();}
});

for (const locale of ['en', 'ru']) {
  test(`Snapshot details open on hover in every header (${locale})`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: 'tof_locale', value: locale, url: baseURL! }]);
    for (const route of ['/info/simulacra/?server=gacha&char=gefion', '/tools/build/', '/datamine/oow/?s=23']) {
      await page.goto(route);
      const badge = page.locator('[data-version-status-state]').first();
      const popup = page.locator('#site-header-popover');
      // Header HTML can arrive before hydration attaches its pointer handlers.
      await expect.poll(async () => {
        await page.mouse.move(0, 0);
        await badge.hover();
        return popup.isVisible();
      }).toBe(true);
      await popup.hover();
      await expect(popup).toBeVisible();
      await page.mouse.move(0, 800);
      await expect(popup).toBeHidden();
      await badge.focus();
      await badge.press('Enter');
      await expect(popup).toBeVisible();
      await badge.press('Escape');
      await expect(popup).toBeHidden();
    }
  });
}

test.describe('Touch snapshot details', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('a single tap opens and a second tap closes the popup', async ({ page }) => {
    await page.goto('/tools/build/');
    const badge = page.locator('[data-version-status-state]').first();
    const popup = page.locator('#site-header-popover');
    await badge.tap();
    await expect(popup).toBeVisible();
    await badge.tap();
    await expect(popup).toBeHidden();
  });
});
