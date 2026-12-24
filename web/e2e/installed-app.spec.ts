import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { ProtocolVersion } from '../src/protogen/shit/channel/v1/version_pb';
import { LINE } from './line';
import { serveStatic } from './static';

// The installed app is one app for every line, and starts on the latest line the browser has, with or
// without the network. The daemon serves one line; two are served as
// a static host would, with a second line made for the test from the built one.

const REVIEW = '/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc123';
const dist = path.resolve(import.meta.dirname, '../dist');

// Loads the app of line at the page's origin until its worker and the root's are active, so later loads
// go through them.
async function loadLine(page: Page, origin: string, line: string) {
  await page.goto(`${origin}${line}/`);
  const active = () =>
    page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).filter((r) => r.active?.state === 'activated').map((r) => new URL(r.scope).pathname),
    );
  await expect.poll(active).toEqual(expect.arrayContaining(['/', `${line}/`]));
}

// A directory a static host serves the root's files and the app of each line from: the built line's
// files, under another line's path in place of the built one's for every other line.
function appOfLines(lines: number[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'shit-e2e-lines-'));
  for (const f of readdirSync(dist)) if (f !== 'v') cpSync(path.join(dist, f), path.join(dir, f));
  for (const line of lines) {
    const to = path.join(dir, 'v', String(line));
    cpSync(path.join(dist, LINE), to, { recursive: true });
    for (const f of readdirSync(to, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(html|js|css)$/.test(f))) {
      const file = path.join(to, f);
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll(`${LINE}/`, `/v/${line}/`));
    }
  }
  return dir;
}

async function serveLines(lines: number[]) {
  const dir = appOfLines(lines);
  const server = await serveStatic(dir, () => ({}));
  return {
    dir,
    url: server.url,
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('the root and a review link without a line open the app under its line, with the network and without', async ({ page, context, baseURL }) => {
  await loadLine(page, baseURL!, LINE);

  // Through the root's worker, which hands the browser the server's redirect.
  await page.goto('/');
  await expect(page).toHaveURL(`${baseURL}${LINE}/`);
  await page.goto(`${REVIEW}?thread=3`);
  await expect(page).toHaveURL(`${baseURL}${LINE}${REVIEW}?thread=3`);

  await context.setOffline(true);

  await page.goto('/');
  await expect(page).toHaveURL(`${baseURL}${LINE}/`);
  await expect(page.getByText('Open a review link your agent shared')).toBeVisible();

  await page.goto(`${REVIEW}?thread=3`);
  await expect(page).toHaveURL(`${baseURL}${LINE}${REVIEW}?thread=3`);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
});

test('with two lines cached and the network cut, the higher line opens', async ({ page, context }) => {
  // Higher, and first in no order but the numbers': loaded first, and before the built line as text.
  const built = ProtocolVersion.CURRENT;
  const higher = built + 10;
  const lines = await serveLines([built, higher]);
  try {
    await loadLine(page, lines.url, `/v/${higher}`);
    await loadLine(page, lines.url, `/v/${built}`);
    await context.setOffline(true);

    await page.goto(`${lines.url}${REVIEW}`);
    await expect(page).toHaveURL(`${lines.url}/v/${higher}${REVIEW}`);
    await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
  } finally {
    await lines.close();
  }
});

test('two lines link the one manifest, so a page of the second is the app already offered, not another', async ({ page }) => {
  const built = ProtocolVersion.CURRENT;
  const lines = await serveLines([built, built + 1]);
  try {
    const cdp = await page.context().newCDPSession(page);
    const ids = [];
    for (const line of [built, built + 1]) {
      await page.goto(`${lines.url}/v/${line}/`);
      await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
      // The id Chrome installs the app by, and offers it under.
      ids.push((await cdp.send('Page.getAppId')).appId);
    }
    expect(ids).toEqual([`${lines.url}/`, `${lines.url}/`]);
  } finally {
    await lines.close();
  }
});

test('a new build of a line waits for the owner’s tap', async ({ page }) => {
  const built = ProtocolVersion.CURRENT;
  const lines = await serveLines([built]);
  try {
    await loadLine(page, lines.url, LINE);
    // A worker that differs by a byte is a new build to the browser.
    appendFileSync(path.join(lines.dir, LINE.slice(1), 'sw.js'), '\n// a new build\n');

    await page.reload();
    const offer = page.getByRole('button', { name: 'A new version is ready' });
    await expect(offer).toBeVisible();
    const waiting = () => page.evaluate(async (line) => !!(await navigator.serviceWorker.getRegistration(`${line}/`))?.waiting, LINE);
    expect(await waiting()).toBe(true);

    // The tap reloads the page, which a page.evaluate under way doesn't survive.
    await Promise.all([page.waitForEvent('load'), offer.click()]);
    await expect(page.getByText('Open a review link your agent shared')).toBeVisible();
    await expect.poll(waiting).toBe(false);
    await expect(offer).toBeHidden();
  } finally {
    await lines.close();
  }
});
