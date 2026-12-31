import { expect, test, type Locator } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import type {} from './shared-review-page';

// The names on a shared review's comments, on the owner's page and on a guest's: one line, cut where they don't
// fit, what they are marked as whole beside them.

// The longest an instance takes.
const LONG = 'W'.repeat(60);

let code: string;

test.beforeAll(async () => {
  code = await bundle('shared-review-page.tsx');
});

// author: a .comment-author, cut inside box, its mark in sight.
async function expectCut(author: Locator, box: Locator) {
  const measured = await author.evaluate((el) => {
    const [name, tag] = [el.querySelector('.author-name')!, el.querySelector('.author-tag')!];
    const line = parseFloat(getComputedStyle(name).fontSize) * 2;
    return { cut: name.scrollWidth > name.clientWidth, oneLine: el.getBoundingClientRect().height < line, tagRight: tag.getBoundingClientRect().right, tagWidth: tag.clientWidth };
  });
  expect(measured).toMatchObject({ cut: true, oneLine: true });
  expect(measured.tagWidth).toBeGreaterThan(20);
  const { x, width } = (await box.boundingBox())!;
  expect(measured.tagRight).toBeLessThanOrEqual(x + width);
  expect(x + width).toBeLessThanOrEqual(await author.evaluate(() => window.innerWidth));
}

for (const guest of [false, true]) {
  const tag = guest ? 'Owner' : 'Guest';
  test(`a long name is cut on one line, its ${tag} in sight, on ${guest ? 'a guest’s' : 'the owner’s'} page`, async ({ page, isMobile }) => {
    await loadBundle(page, code);
    await page.evaluate(([guest, long]) => window.sharedReview.show({ guest, ana: guest ? 'Ana' : long, owner: guest ? long : 'Sam' }), [guest, LONG] as const);
    await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();

    // The toast of a thread someone else starts, its card out of the window or none.
    await page.evaluate((name) => window.sharedReview.comments(name), guest ? undefined : LONG);
    const authors = page.locator('.comment-author', { hasText: LONG });
    if (isMobile) {
      const toast = page.locator('.toast');
      await expect(toast).toContainText(`${LONG} ${tag} commented on a passage`);
      await expectCut(toast.locator('.comment-author'), toast);
      await toast.getByRole('button', { name: 'Dismiss' }).click();
      await page.getByRole('button', { name: /^Thread,.*/ }).first().click();
    } else {
      await page.getByRole('article', { name: 'Thread on “counted in Redis”' }).click();
    }
    const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “counted in Redis”' });
    await expectCut(thread.locator('.comment-meta .comment-author', { hasText: LONG }).first(), thread);

    await page.getByRole('button', { name: /^Threads/ }).click();
    const item = page.locator('.list-item', { has: authors }).first();
    await expectCut(item.locator('.comment-author'), item);
    // The words after it still show.
    const words = await item.locator('.latest').evaluate((el) => el.getBoundingClientRect().right - el.querySelector('.comment-author')!.getBoundingClientRect().right);
    expect(words).toBeGreaterThan(60);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}
