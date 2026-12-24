import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { expect, test } from '@playwright/test';

import { shitWith } from './agent';
import { comment, select } from './comments';
import { launchDaemon } from './daemon';
import { LINE } from './line';
import { freePort, launchRelay, pairThroughRelay, sharePlan } from './relay';

// A kept line's shit (SHIT_BIN, built from the release SHIT_E2E_KEPT_TAG records) and its kept app, of line
// SHIT_E2E_KEPT_LINE, through the tree's relay, which embeds that app.
// The kept app is old code the tree's test helpers may no
// longer drive, so this is one short flow on what stays stable in commenting, not the relay's whole suite.

const keptTag = process.env.SHIT_E2E_KEPT_TAG;
const kept = `/v/${process.env.SHIT_E2E_KEPT_LINE}`;
// The tree's shit, the one a kept line's owner updates to.
const currentBin = process.env.SHIT_CURRENT_BIN!;

test.skip(!keptTag, 'runs only with a kept line’s shit, given in SHIT_E2E_KEPT_TAG and SHIT_BIN');

// What the test started, ended last first, also when it failed partway.
const cleanup: (() => unknown)[] = [];

test.afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
});

test('a kept line’s shit reviews in its kept app through the relay, and a comment left unsent arrives once it updates', async ({ page }) => {
  // The daemon reconnects with backoff after its restart.
  test.setTimeout(120_000);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  // The review's agent connection is never attached, so after the restart it would end with its review
  // once the grace period is over.
  const daemon = await launchDaemon({ relay: origin, env: { SHIT_AGENT_GRACE: '10m' } });
  cleanup.push(daemon.stop);
  const agent = (...args: string[]) => shitWith(daemon.env, ...args);
  const doc = page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' });

  await pairThroughRelay(page, daemon, origin);
  expect(new URL(page.url()).pathname.startsWith(`${kept}/`)).toBe(true);
  const review = await sharePlan(daemon, origin, cleanup);
  const reviewPath = new URL(review.link).pathname;
  expect(reviewPath.startsWith(`${kept}/i/`)).toBe(true);
  await page.goto(review.link);
  await expect(doc).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'needs updating' })).toBeVisible();

  await select(page, 'Redis', false);
  await comment(page, 'Redis', 'Why not Postgres?', false);
  const redis = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(redis.getByText('Not picked up yet')).toBeVisible();
  const redisId = (await agent('threads', review.handle)).match(/^Thread (\d+) \(/m)![1];
  await agent('reply', review.handle, redisId, 'Redis is faster here.');
  await expect(redis.getByText('Redis is faster here.')).toBeVisible();

  // The relay sends a link without a line to its latest, whose page moves to the instance's line.
  await page.goto(origin + reviewPath.slice(kept.length));
  await expect.poll(() => new URL(page.url()).pathname).toBe(reviewPath);
  await expect(doc).toBeVisible();

  // A page opened afresh, not one a move brought, so that it moves again once the instance speaks another line.
  await page.goto(review.link);
  await expect(redis.getByText('Redis is faster here.')).toBeVisible();
  await daemon.kill();
  await select(page, 'cache', false);
  await comment(page, 'cache', 'An hour is too long.', false);
  const cache = page.getByRole('article', { name: 'Thread on “cache”' });
  await expect(cache.getByText('Sending…')).toBeVisible();

  // Updated to the tree's shit on the same data, the instance speaks the latest line: the kept app moves there, and
  // that app sends what the kept one left unsent, once.
  await daemon.start(currentBin);
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 30_000 }).toBe(LINE + reviewPath.slice(kept.length));
  await expect(cache.getByText('Not picked up yet')).toBeVisible({ timeout: 30_000 });
  const { stdout: threads } = await promisify(execFile)(currentBin, ['threads', review.handle], { env: daemon.env });
  expect(threads.split('An hour is too long.')).toHaveLength(2);
  expect(threads).toContain('Why not Postgres?');
});
