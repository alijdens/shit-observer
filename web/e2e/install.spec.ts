import { expect, test, type Page } from '@playwright/test';

import { token } from '../vite.config';
import { LINE } from './line';

test.skip(({ isMobile }) => isMobile, 'the service worker, the manifest and the bars’ colour are a phone’s as a desktop’s');

const REVIEW = `${LINE}/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc123`;

// Loads the app until its service worker is active, so the next loads go through it.
async function installed(page: Page) {
  await page.goto(`${LINE}/`);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
}

test('the service worker serves the app’s pages and files from its precache', async ({ page }) => {
  await installed(page);
  const script = page.waitForResponse((res) => /\/assets\/main-[^/]+\.js$/.test(res.url()));
  const review = await page.goto(REVIEW);
  expect(review!.fromServiceWorker()).toBe(true);
  expect((await script).fromServiceWorker()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
});

test('the app’s service worker is its line’s, and the manifest, its icons and the favicon are the root’s', async ({ page, request }) => {
  await installed(page);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(new URL(`${LINE}/`, page.url()).href);
  expect(await page.locator('link[rel="manifest"]').getAttribute('href')).toBe('/manifest.webmanifest');
  expect(await page.locator('link[rel="icon"]').getAttribute('href')).toBe('/favicon.svg');
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest).toMatchObject({ start_url: '/', scope: '/' });
  for (const src of ['/favicon.svg', ...manifest.icons.map((i: { src: string }) => i.src)]) {
    expect((await request.get(src)).status(), src).toBe(200);
  }
});

test('the page gives the bars the paper of each scheme', async ({ page }) => {
  await page.goto(`${LINE}/`);
  const metas = await page
    .locator('meta[name="theme-color"]')
    .evaluateAll((els) => els.map((el) => [el.getAttribute('media'), el.getAttribute('content')]));
  expect(metas).toEqual([
    ['(prefers-color-scheme: light)', token('paper', 'light')],
    ['(prefers-color-scheme: dark)', token('paper', 'dark')],
  ]);
  expect(new Set(metas.map(([, colour]) => colour)).size).toBe(2);
});

test('the manifest gives the app the paper of each scheme', async ({ request }) => {
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest).toMatchObject({
    theme_color: token('paper', 'light'),
    background_color: token('paper', 'light'),
    user_preferences: { color_scheme_dark: { theme_color: token('paper', 'dark'), background_color: token('paper', 'dark') } },
  });
});

test('the service worker leaves the endpoints and other paths to the network', async ({ page }) => {
  await installed(page);
  for (const path of ['/i/q3JxV0d8pR2kM4tY7wNc9A/channel', `${LINE}/nope`]) {
    const res = await page.goto(path);
    expect(res!.fromServiceWorker(), path).toBe(false);
  }
  await page.goto(`${LINE}/`);
  const missing = page.waitForResponse((res) => res.url().endsWith(`${LINE}/assets/missing-1.js`));
  await page.evaluate((line) => fetch(`${line}/assets/missing-1.js`), LINE);
  expect((await missing).fromServiceWorker()).toBe(false);
  expect((await missing).status()).toBe(404);
});
