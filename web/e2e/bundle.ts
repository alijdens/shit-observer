import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Page } from '@playwright/test';
import { build, type Rollup } from 'vite';

import { buildId } from '../vite.config';
import { LINE } from './line';

// The scripts the tests run in the page. The global setup bundles each once for the run
// (bundlePages): a file's tests are spread over the workers, and each worker would bundle its own.
const PAGES = ['app-pairing.ts', 'channel-page.ts', 'frame-page.tsx', 'reviews-page.ts', 'shared-review-page.tsx'] as const;

// Bundles every page script into dir, which SHIT_E2E_PAGES names for the workers.
export async function bundlePages(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const entry of PAGES) writeFileSync(path.join(dir, entry), await bundleEntry(entry));
}

// The bundle of entry, as an ES module.
export async function bundle(entry: (typeof PAGES)[number]): Promise<string> {
  return readFileSync(path.join(process.env.SHIT_E2E_PAGES!, entry), 'utf8');
}

async function bundleEntry(entry: string): Promise<string> {
  const out = await build({
    configFile: false,
    logLevel: 'warn',
    root: path.resolve(import.meta.dirname, '..'),
    // The app's, which the page script runs in and finds the frame under.
    base: `${LINE}/`,
    publicDir: false,
    define: {
      // Library mode leaves it to the page, which has no process; React reads it.
      'process.env.NODE_ENV': JSON.stringify('production'),
      // The app's, as the frame the page shows is the app's.
      __BUILD__: JSON.stringify(buildId()),
    },
    build: {
      write: false,
      minify: false,
      lib: { entry: path.resolve(import.meta.dirname, entry), formats: ['es'], fileName: 'page' },
    },
  });
  return ([out].flat() as Rollup.RollupOutput[])[0].output[0].code;
}

// Opens the app and runs code in it, served from the daemon's origin, or origin, so it runs under the app's
// security policy.
export async function loadBundle(page: Page, code: string, origin = ''): Promise<void> {
  await page.route(`${origin}/e2e/page.js`, (route) => route.fulfill({ contentType: 'text/javascript', body: code }));
  await page.goto(`${origin}${LINE}/`);
  await page.addScriptTag({ url: '/e2e/page.js', type: 'module' });
}
