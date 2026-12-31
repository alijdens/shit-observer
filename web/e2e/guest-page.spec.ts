import { expect, test, type Locator, type Page } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import { press, pressOverFrame, select } from './comments';
import { openMore } from './reviewBar';
import type {} from './shared-review-page';

// How a guest's review bar and their name's dialog are laid out: what ReviewScreenGuest.test.tsx can't see without a
// browser.

// The longest an instance takes.
const LONG = 'W'.repeat(60);

let code: string;

test.beforeAll(async () => {
  code = await bundle('shared-review-page.tsx');
});

async function show(page: Page, owner: string, named = true) {
  await loadBundle(page, code);
  await page.evaluate(([owner, named]) => window.sharedReview.show({ guest: true, ana: 'Ana', owner, named }), [owner, named] as const);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
}

const sideways = (page: Page) =>
  page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.app-header-bar, .modal, .modal-body')].map((e) => e.scrollWidth - e.clientWidth));

for (const [owner, name] of [
  ['Sam', 'Sam'],
  ['of a long name', LONG],
]) {
  test(`whose review it is, ${owner}, is in a guest’s bar or in ⋯, in one of them at every width, and the bar stays one line`, async ({ page, isMobile }) => {
    await show(page, name);
    const [inBar, inMore] = [page.locator('.review-header .shared-by'), page.locator('.overflow-shared')];
    const widths = isMobile ? [412, 320] : [1500, 1200, 1000, 900, 800, 700];
    const seen = [];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      const bar = await inBar.isVisible();
      seen.push(bar);
      expect((await page.getByRole('banner').boundingBox())!.height).toBe(48);
      expect(await sideways(page), `at ${width}`).toEqual([0, 0]);
      if (bar) {
        const [by, more] = [(await inBar.boundingBox())!, (await page.getByRole('banner').getByRole('button', { name: 'More' }).boundingBox())!];
        expect(by.width, `at ${width}`).toBeGreaterThan(60);
        expect(by.x + by.width).toBeLessThanOrEqual(more.x);
      }
      const panel = await openMore(page, isMobile);
      await expect(inMore).toBeVisible({ visible: !bar });
      if (!bar) await expect(panel).toContainText(`Shared by ${name}`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('banner').getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'false');
    }
    expect([seen[0], seen.at(-1)]).toEqual([!isMobile, false]);
  });
}

test('a guest changes their name from ⋯, in a dialog that fits a small window with large text', async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 360, height: 640 } : { width: 900, height: 600 });
  await show(page, 'Sam');
  await page.evaluate(() => (document.documentElement.style.fontSize = '150%'));
  const more = await openMore(page, isMobile);
  const item = more.getByRole('button', { name: 'Change your name' });
  await expect(item).toHaveAccessibleDescription('You comment as Ana');
  if (isMobile) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await press(item, isMobile);

  const dialog = page.getByRole('dialog', { name: 'Your name' });
  const name = dialog.getByRole('textbox', { name: 'Name on your comments' });
  await expect(name).toHaveValue('Ana');
  expect(await sideways(page)).toEqual([0, 0, 0, 0]);
  const save = dialog.getByRole('button', { name: 'Save name' });
  for (const part of [name, save]) {
    await expect(part).toBeInViewport({ ratio: 1 });
    if (isMobile) expect((await part.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }

  await name.fill('Ana Ruiz');
  await name.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect((await openMore(page, isMobile)).getByRole('button', { name: 'Change your name' })).toHaveAccessibleDescription('You comment as Ana Ruiz');
});

for (const [how, close] of [
  ['given', (dialog: Locator) => dialog.getByRole('textbox').press('Enter')],
  ['not given', (dialog: Locator) => dialog.press('Escape')],
] as const) {
  test(`a new comment that needs a name has the focus again once the name is ${how}`, async ({ page, isMobile }) => {
    await show(page, 'Sam', false);
    await select(page, 'answered', isMobile);
    await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
    const box = page.getByRole('form', { name: 'New comment' }).getByRole('textbox', { name: 'Comment' });
    await box.fill('Why this one?');
    await box.press('ControlOrMeta+Enter');
    const dialog = page.getByRole('dialog', { name: 'Your name' });
    await dialog.getByRole('textbox').fill('Ana');
    await close(dialog);
    await expect(dialog).toHaveCount(0);
    await expect(box).toBeFocused();
    await expect(box).toHaveText('Why this one?');
  });
}
