import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { background, McpSession, shit } from './agent';
import { bundle, loadBundle } from './bundle';
import { pair } from './dev';
import type {} from './reviews-page';
import { share } from './share';

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('reviews-page.ts');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

test('the page follows a review through the daemon: snapshot, doc changes and versions', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the page draws nothing: what it follows is a phone’s as a desktop’s');
  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  const review = await share(work, 'spec.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.reviews.generateKey()));
  await page.evaluate((instanceKey) => window.reviews.connect(instanceKey), paired['instance key']);

  expect(await page.evaluate((r) => window.reviews.subscribe(r), review)).toEqual({
    revision: 0,
    docPath: 'spec.md',
    version: 1,
    content: '# Spec',
  });

  // The daemon watches the doc while the page is subscribed.
  writeFileSync(path.join(work, 'spec.md'), '# Spec, revised');
  expect(await page.evaluate(() => window.reviews.nextEvent())).toEqual({
    kind: 'docChanged',
    revision: 1,
    version: 2,
    content: '# Spec, revised',
  });

  expect(await page.evaluate((r) => window.reviews.versions(r), review)).toEqual([1, 2]);
  expect(await page.evaluate((r) => window.reviews.version(r, 1), review)).toBe('# Spec');
  await page.evaluate(() => window.reviews.unsubscribe());
});

test("the page follows the agent through the daemon: listening, the session's end and finishing", async ({ page, isMobile }) => {
  test.skip(isMobile, 'the page draws nothing: what it follows is a phone’s as a desktop’s');
  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  writeFileSync(path.join(work, 'plan.md'), '# Plan');
  const agent = await McpSession.start(work);
  try {
    const spec = await agent.share('spec.md');
    await loadBundle(page, code);
    const paired = await pair(await page.evaluate(() => window.reviews.generateKey()));
    await page.evaluate((instanceKey) => window.reviews.connect(instanceKey), paired['instance key']);
    await page.evaluate((r) => window.reviews.subscribe(r), spec);

    const wait = background('wait', spec);
    expect(await page.evaluate(() => window.reviews.nextEvent())).toEqual({ kind: 'listeningChanged', revision: 1, listening: true });
    await wait.stop();
    expect(await page.evaluate(() => window.reviews.nextEvent())).toEqual({ kind: 'listeningChanged', revision: 2, listening: false });

    await shit('finish', spec);
    expect(await page.evaluate(() => window.reviews.nextEvent())).toMatchObject({ kind: 'reviewDeleted' });
    await page.evaluate(() => window.reviews.unsubscribe());
    expect(await page.evaluate((r) => window.reviews.subscribeRefusal(r), spec)).toBe('NOT_FOUND');

    // The session's end is followed on another review.
    const plan = await agent.share('plan.md');
    await page.evaluate((r) => window.reviews.subscribe(r), plan);
    await agent.close();
    expect(await page.evaluate(() => window.reviews.nextEvent())).toEqual({ kind: 'reviewEnded', revision: 1 });
    await page.evaluate(() => window.reviews.unsubscribe());
  } finally {
    await agent.close();
  }
});
