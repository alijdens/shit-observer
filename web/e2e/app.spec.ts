import { expect, test, type Page } from '@playwright/test';

import { LINE } from './line';

// Console errors include the browser's reports of content the security policy blocked.
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

test('the app runs under the daemon’s security policy', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the policy is a phone’s as a desktop’s');
  const errors = collectErrors(page);
  await page.goto(`${LINE}/`);
  await expect(page.getByRole('heading', { name: 'S.H.I.T.' })).toBeVisible();
  const inter = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Inter').map((f) => f.status);
  });
  expect(inter).toEqual(['loaded']);
  expect(errors).toEqual([]);
});

test('a browser that never paired, opening a review link, is told to run shit pair', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone is told as a desktop is; pair.spec.ts draws the page on both');
  await page.goto(`${LINE}/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc123`);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Run shit pair where your agent runs');
});

test('the layout fits the device’s width', async ({ page, viewport }) => {
  await page.goto(`${LINE}/`);
  await expect(page.getByRole('heading', { name: 'S.H.I.T.' })).toBeVisible();
  // Without the viewport meta tag a phone lays the page out 980 px wide and scales it down.
  const widths = await page.evaluate(() => [window.innerWidth, document.documentElement.scrollWidth]);
  expect(widths).toEqual([viewport!.width, viewport!.width]);
});
