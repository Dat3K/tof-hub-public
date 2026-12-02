import { test, expect } from '@playwright/test';
import { LANGUAGES, SUPPORTED_LOCALES, getLanguageMenuLocale } from '../../packages/i18n/src/constants';

for (const locale of SUPPORTED_LOCALES) {
  test(`translated captions and compact metrics fit their containers: ${locale}`,async ({page,context,baseURL}) => {
    test.setTimeout(120000);
    await context.addCookies([{name:'tof_locale',value:locale,url:baseURL!}]);
    const contained = async (selector:string) => {
      const nodes=page.locator(selector);
      await expect(nodes.first()).toBeVisible();
      expect(await nodes.evaluateAll(elements => elements.every(element => {
        const bounds=element.getBoundingClientRect();
        const range=document.createRange();range.selectNodeContents(element);
        return element.scrollWidth<=element.clientWidth+1&&Array.from(range.getClientRects()).every(rect=>rect.left>=bounds.left-1&&rect.right<=bounds.right+1);
      }))).toBe(true);
    };
    await page.setViewportSize({width:1280,height:900});
    await page.goto('/info/');
    await contained('[class*="rosterSlot"]');
    await page.setViewportSize({width:320,height:900});
    await page.goto('/info/arts/');
    await contained('[class*="downloadLink"]');
    await page.goto('/tools/queue/');
    await contained('h1');
    await page.goto('/tools/wish/');
    await contained('[class*="metricValue"],[class*="pureWinRateValue"]');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  });
}

for (const locale of ['en','de','fr','ja']) test(`FCE fits a translated boss name inside its title plate: ${locale}`,async ({page,context,baseURL}) => {
  await context.addCookies([{name:'tof_locale',value:locale,url:baseURL!}]);
  await page.goto('/datamine/fce/?mode=mmo');
  await expect(page.locator('[class*="cardViewport"]')).toHaveAttribute('data-ready','true');
  for (const width of [320,1280]) {
    await page.setViewportSize({width,height:900});
    await expect.poll(() => page.locator('[class*="cardNameText"]').evaluate(node => {
      const bounds=node.getBoundingClientRect();
      const plate=node.closest('[class*="cardName_"]')!.getBoundingClientRect();
      return bounds.left>=plate.left-1&&bounds.right<=plate.right+1;
    })).toBe(true);
  }
});

for (const locale of SUPPORTED_LOCALES) {
  test(`Simulacra accepts the exact ${locale} culture and retains a usable catalog`, async ({ page, context, baseURL }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await context.addCookies([{ name: 'tof_locale', value: locale, url: baseURL! }]);
    await page.goto('/info/simulacra/');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    const menuLocale = getLanguageMenuLocale(locale);
    await expect(page.locator('.info-header__lang-current-code')).toHaveText(LANGUAGES[menuLocale].short);
    await expect(page.locator('input[type="search"], input[placeholder]').first()).toBeVisible();
    await expect(page.locator('[id^="sim-card-"]').first()).toBeVisible({ timeout: 45000 });
    const trigger = page.locator('[data-info-lang-trigger]');
    await expect(trigger.locator('svg[data-language-flag]')).toBeVisible();
    await trigger.click();
    const menu = page.locator('#info-header-lang-menu');
    await expect(menu.getByRole('menuitem')).toHaveCount(11);
    await expect(menu.locator('svg[data-language-flag]')).toHaveCount(11);
    await expect(menu.getByRole('menuitem', { name: LANGUAGES[menuLocale].label, exact: true })).toHaveAttribute('aria-current', 'true');
    await expect(menu.locator('[data-info-lang^="zh-"]')).toHaveCount(1);
    expect((await context.cookies()).find(cookie => cookie.name === 'tof_locale')?.value).toBe(locale);
    expect(errors).toEqual([]);
  });
}

test('Japanese remains active in the encyclopedia, tools and datamine hubs', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'tof_locale', value: 'ja', url: baseURL! }]);
  for (const [route, title] of [
    ['/info/', 'Tower of Fantasy 百科事典'],
    ['/tools/', 'Tower of Fantasy ツール'],
    ['/datamine/', 'Tower of Fantasy アーカイブ'],
  ]) {
    await page.goto(route);
    await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  }
});

test('editorial pages update their translated headings before the server refresh', async ({page, context, baseURL}) => {
  for (const path of ['/about/', '/datamine/multype/guide/', '/changelog/']) {
    await context.addCookies([{name:'tof_locale', value:'en', url:baseURL!}]);
    await page.goto(path);
    let releaseRefresh: () => void;
    const refresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
    await page.route(url => url.pathname === path && url.searchParams.has('_rsc'), async route => {
      await refresh;
      await route.continue();
    });
    const trigger = page.locator('[data-info-lang-trigger]');
    const menu = page.locator('#info-header-lang-menu');
    const title = page.getByRole('heading', {level: 1});
    const english = await title.innerText();
    try {
      await trigger.press('ArrowDown');
      await menu.getByRole('menuitem', {name: 'Deutsch'}).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'de');
      await expect(title).not.toHaveText(english);
    } finally {
      releaseRefresh!();
      await page.unrouteAll({behavior: 'wait'});
    }
  }
});

test('German Datamine Items accommodates the translated mode labels and brand', async ({page, context, baseURL}) => {
  await context.addCookies([{name:'tof_locale', value:'de', url:baseURL!}]);
  await page.goto('/datamine/items/');
  const gacha=page.getByRole('radio',{name:'Wunschsystem'});
  const brand=page.locator('[data-section-switcher] button span').first();
  for (const width of [1366, 390]) {
    await page.setViewportSize({width,height:820});
    await expect(gacha).toBeVisible();
    expect(await gacha.evaluate(button => {
      const label=button.querySelector('[data-label]')!.getBoundingClientRect();
      const bounds=button.getBoundingClientRect();
      return label.left >= bounds.left && label.right <= bounds.right;
    })).toBe(true);
    expect(await brand.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await gacha.focus();
  await gacha.press('ArrowRight');
  await expect(page.getByRole('radio',{name:'MMO'})).toBeFocused();
});

test('the language menu fits mobile and supports keyboard selection', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/info/simulacra/?server=mmo&char=salidy');
  const trigger = page.locator('[data-info-lang-trigger]');
  await trigger.focus();
  await trigger.press('ArrowDown');
  const menu = page.locator('#info-header-lang-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(11);
  await page.keyboard.press('End');
  await expect(menu.getByRole('menuitem').last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(trigger).toBeFocused();
  await trigger.click();
  const bounds = await menu.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(menu).not.toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
