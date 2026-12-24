import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { press, pressOverFrame } from './comments';
import { bin, dirsEnv } from './daemon';
import { pair } from './dev';
import { LINE } from './line';
import { share } from './share';

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-tour-'));
});

test.afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

// The agent runs `shit tour` in its working directory and shares the doc it wrote, as its instructions say.
test('the tour shares as written, drawing its image, opening its linked doc, and asking for its private notes', async ({ page, isMobile }) => {
  await promisify(execFile)(bin, ['tour'], { env: dirsEnv(process.env.SHIT_E2E_RUNTIME_DIR!), cwd: work });
  const review = await share(work, 'shit-tour/tour.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  const doc = page.frameLocator('iframe.doc-frame');

  await expect(doc.getByRole('heading', { name: 'Welcome to S.H.I.T.' })).toBeVisible();
  const image = doc.getByRole('img', { name: /^You in your browser/ });
  await expect(image).toBeVisible();
  expect(await image.evaluate((i: HTMLImageElement) => [i.src.slice(0, 19), i.naturalWidth])).toEqual(['data:image/svg+xml;', 640]);

  await press(doc.getByRole('link', { name: 'Another doc' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'Another doc' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'shit-tour/links.md');

  // What the tour's settings section says of the notes under the defaults.
  await pressOverFrame(doc.getByRole('link', { name: 'Back to the tour' }), isMobile);
  await pressOverFrame(doc.getByRole('link', { name: 'Private notes' }), isMobile);
  await expect(page.getByRole('heading', { name: 'shit-tour/.private/notes.md needs your approval' })).toBeVisible();
});
