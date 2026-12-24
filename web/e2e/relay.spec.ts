import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { ProtocolVersion } from '../src/protogen/shit/channel/v1/version_pb';
import { OFFLINE_AFTER_MS } from '../src/viewer/connectionNotice';
import { shitWith } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { comment, pressOverFrame, select } from './comments';
import { api, launchDaemon, type Daemon } from './daemon';
import { devOf, pair } from './dev';
import { LINE } from './line';
import { freePort, launchRelay, pairThroughRelay, sharePlan } from './relay';
import { needsRelease, releasedBefore } from './release';

// The whole loop through a local shit-relay, browser to relay to daemon, as the owner uses the hosted one.
// Each test has a relay and a daemon of its own, since it stops both.

const desktopOnly = 'the relay carries a phone’s sockets as a desktop’s; threads.spec.ts covers commenting on a phone';

// What the test started, ended last first, also when it failed partway.
const cleanup: (() => unknown)[] = [];

test.afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
});

// Counts the closes of the page's channel sockets opened from now on.
function closes(page: Page): { count: number } {
  const closed = { count: 0 };
  page.on('websocket', (ws) => {
    if (/\/i\/[^/]+\/channel$/.test(ws.url())) ws.on('close', () => closed.count++);
  });
  return closed;
}

// Once the page says it's connecting after losing its connection, skips the wait before it says the
// instance is offline (viewer/connectionNotice.ts).
async function offlineSoon(page: Page) {
  await expect(page.getByText('Connecting…')).toBeVisible();
  await page.clock.fastForward(OFFLINE_AFTER_MS);
}

// Shares a plan for review on daemon, with files as sharePlan takes them, and opens it on the page.
async function openPlan(page: Page, daemon: Daemon, origin: string, files?: Parameters<typeof sharePlan>[3]): Promise<{ handle: string; link: string; connection: string }> {
  const review = await sharePlan(daemon, origin, cleanup, files);
  await page.goto(review.link);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();
  return review;
}

// The reviews the page's caches hold, of every instance.
function cachedReviews(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const result = <T>(req: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const reviews: string[] = [];
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('shit-review-cache-')) continue;
      const db = await result(indexedDB.open(name));
      try {
        if (db.objectStoreNames.contains('reviews')) reviews.push(...((await result(db.transaction('reviews').objectStore('reviews').getAllKeys())) as string[]));
      } finally {
        db.close();
      }
    }
    return reviews;
  });
}

test('a browser pairs and reviews through the relay, and loses nothing while the relay or the daemon is away', async ({ page, isMobile }) => {
  test.skip(isMobile, desktopOnly);
  // Both ends reconnect with backoff.
  test.setTimeout(120_000);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  // The review's agent connection is never attached, so after a restart it would end with its review
  // once the grace period is over.
  const daemon = await launchDaemon({ relay: origin, env: { SHIT_AGENT_GRACE: '10m' } });
  cleanup.push(daemon.stop);
  const agent = (...args: string[]) => shitWith(daemon.env, ...args);

  // Runs in real time, fast-forwarded past the page's wait before it says the instance is offline.
  await page.clock.install();
  await pairThroughRelay(page, daemon, origin);
  const review = await openPlan(page, daemon, origin);

  await select(page, 'Redis', false);
  await comment(page, 'Redis', 'Why not Postgres?', false);
  const redis = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(redis.getByText('Not picked up yet')).toBeVisible();
  const redisId = (await agent('threads', review.handle)).match(/^Thread (\d+) \(/m)![1];
  await expect(redis.getByText('The agent is working on this')).toBeVisible();
  await agent('reply', review.handle, redisId, 'Redis is faster here.');
  await expect(redis.getByText('Redis is faster here.')).toBeVisible();

  // With the relay stopped, a comment waits in the browser.
  const offline = page.getByRole('status', { name: 'Viewing the offline version' });
  await relay.stop();
  await offlineSoon(page);
  await expect(offline).toBeVisible();
  await select(page, 'cache', false);
  await comment(page, 'cache', 'An hour is too long.', false);
  const cache = page.getByRole('article', { name: 'Thread on “cache”' });
  await expect(cache.getByText('Sending…')).toBeVisible();
  expect(await agent('threads', review.handle)).not.toContain('An hour is too long.');

  // Started again on the port the daemon's config names, the relay takes the daemon's registration and
  // the browser's connection again: the comment arrives once, and nothing the browser had is wiped.
  relay = await launchRelay(port);
  await expect(offline).toBeHidden({ timeout: 30_000 });
  await expect(cache.getByText('Not picked up yet')).toBeVisible();
  const threads = await agent('threads', review.handle);
  const ids = [...threads.matchAll(/^Thread (\d+) \(/gm)].map((m) => m[1]);
  expect(ids).toHaveLength(2);
  expect(threads.split('An hour is too long.')).toHaveLength(2);
  await expect(cache.getByText('The agent is working on this')).toBeVisible();
  await expect(redis.getByText('Redis is faster here.')).toBeVisible();

  // With the daemon stopped, the relay tells the browser the instance is offline, as many times as it
  // tries: here twice in a row at least, which would wipe the browser's cache if a close counted as the
  // instance's answer that it isn't paired. Started again, the daemon registers, and the page is live: it shows the agent's
  // next reply.
  const closed = closes(page);
  await daemon.kill();
  await offlineSoon(page);
  await expect(offline).toBeVisible();
  // Sockets the page opened after the kill: the relay closes each as offline.
  await expect.poll(() => closed.count, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await expect(redis.getByText('Redis is faster here.')).toBeVisible();
  await daemon.start();
  await expect(offline).toBeHidden({ timeout: 30_000 });
  await agent('reply', review.handle, ids.find((id) => id !== redisId)!, 'Ten minutes, then.');
  await expect(cache.getByText('Ten minutes, then.')).toBeVisible();
});

// The instance turns a removed browser away before dialling back, with its answer through the relay.
test('a browser the instance removed wipes that instance’s cache and shows pair first, through the relay', async ({ page, isMobile }) => {
  test.skip(isMobile, desktopOnly);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  const daemon = await launchDaemon({ relay: origin });
  cleanup.push(daemon.stop);

  await pairThroughRelay(page, daemon, origin);
  const review = await openPlan(page, daemon, origin);
  await expect.poll(() => cachedReviews(page)).toEqual([review.handle]);

  // Removing it closes its connection, and the page connects again at once.
  const { devices } = await api<{ devices: { id: string }[] }>(daemon, 'GET', '/devices');
  expect(devices).toHaveLength(1);
  await api(daemon, 'DELETE', `/devices/${devices[0].id}`);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
  await expect.poll(() => cachedReviews(page)).toEqual([]);
});

// A relay and a daemon of its own, the page paired with it and showing a shared plan, with files as sharePlan
// takes them.
async function planThroughRelay(page: Page, files?: Parameters<typeof sharePlan>[3]) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  const daemon = await launchDaemon({ relay: origin });
  cleanup.push(daemon.stop);
  await pairThroughRelay(page, daemon, origin);
  return { daemon, review: await openPlan(page, daemon, origin, files) };
}

const linkingPlan = (work: string) => ({
  'plan.md': `# Plan\n\nSee [the notes](notes/other.md), [the notes by their path](${work}/notes/other.md) and [the code](main.go).\n`,
  'notes/other.md': '# Other notes\n',
  'main.go': 'package main\n',
});

test('a link to a file opens it through the instance, however the path is written', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  test.skip(isMobile, desktopOnly);
  await planThroughRelay(page, linkingPlan);
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'the notes by their path' }).click();
  await expect(doc.getByRole('heading', { name: 'Other notes' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'notes/other.md');
  await expect(page).toHaveURL(/#file=notes%2Fother\.md$/);
});

// With a relay the approval page is on a loopback port the daemon opens while the request waits.
test('the owner approves a file on the approval page the review links to through the relay, and the review opens it', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  test.skip(isMobile, desktopOnly);
  await planThroughRelay(page, () => ({ 'plan.md': '# Plan\n\n[The notes](.private/notes.md)\n', '.private/notes.md': '# Private notes\n' }));
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'The notes' }).click();
  await expect(page.getByRole('heading', { name: '.private/notes.md needs your approval' })).toBeVisible();

  const [approval] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Approve it here' }).click()]);
  expect(new URL(approval.url()).origin).not.toBe(new URL(page.url()).origin);
  await approval.getByRole('button', { name: 'Approve' }).click();
  await expect(approval.getByRole('heading', { name: 'Approved' })).toBeVisible();

  await expect(doc.getByRole('heading', { name: 'Private notes' })).toBeVisible();
});

test('with a shit without OpenFile, a relative link to a markdown doc opens it, and one to another file needs a newer shit', async ({ page, isMobile }) => {
  releasedBefore('1.2.0');
  test.skip(isMobile, desktopOnly);
  await planThroughRelay(page, linkingPlan);
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'the notes', exact: true }).click();
  await expect(doc.getByRole('heading', { name: 'Other notes' })).toBeVisible();
  await expect(page).toHaveURL(/#doc=notes%2Fother\.md$/);

  await page.getByRole('link', { name: 'Back to plan.md' }).click();
  await pressOverFrame(doc.getByRole('link', { name: 'the code' }), isMobile);
  await expect(page.getByRole('alert')).toContainText('Opening this file needs a newer shit');
});

test('a review whose agent session ended says no agent is connected and takes comments, until an agent picks it up', async ({ page, isMobile }) => {
  needsRelease('1.1.0');
  const { daemon, review } = await planThroughRelay(page);
  const state = page.locator('.review-header .review-state');
  await expect(state).toHaveText('Agent busy · comments wait until it checks again');

  await api(daemon, 'DELETE', `/agents/${review.connection}`);
  await expect(state).toHaveText('Agent disconnected · comments wait until an agent picks the review up');
  await expect(page.getByRole('status', { name: 'Session ended' })).toHaveCount(0);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why not Postgres?', isMobile);
  // The instance took the comment while no agent is connected: a phone shows it on the thread's marker.
  const waiting = isMobile
    ? page.getByRole('button', { name: 'Thread, waiting for the agent' })
    : page.getByRole('article', { name: 'Thread on “Redis”' }).getByText('Not picked up yet');
  await expect(waiting).toBeVisible();
  await expect(state).toHaveText('Agent disconnected · comments wait until an agent picks the review up');

  // An agent picks the review up by reading its threads, and gets the comment.
  expect(await shitWith(daemon.env, 'threads', review.handle)).toContain('Why not Postgres?');
  await expect(state).toHaveText('Agent busy · comments wait until it checks again');
});

test('a released shit’s review whose agent session ended is read-only', async ({ page, isMobile }) => {
  releasedBefore('1.1.0');
  test.skip(isMobile, desktopOnly);
  const { daemon, review } = await planThroughRelay(page);
  await api(daemon, 'DELETE', `/agents/${review.connection}`);
  await expect(page.locator('.review-header .review-state')).toHaveText('Agent session ended · read-only');
  await expect(page.getByRole('status', { name: 'Session ended' })).toHaveText(/^The agent session ended, so this review is read-only\./);
  await select(page, 'Redis', false);
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);
});

// The dev build of a shit one line newer than the relay's (SHIT_NEXT_LINE_BIN, else bin/shit-next-line).
const nextLineBin = process.env.SHIT_NEXT_LINE_BIN ?? path.resolve(import.meta.dirname, '../../bin/shit-next-line');

// The relay has no app for a newer shit's line: its review link, and a link without a line, whose app moves to
// the instance's line, both end on the relay's page saying so.
test('a newer shit’s review link, with its line or without, ends on the relay’s page for a line it lacks', async ({ page }) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  const daemon = await launchDaemon({ relay: origin, bin: nextLineBin });
  cleanup.push(daemon.stop);

  // Paired by the dev build: a pairing link would move to the instance's line too.
  await loadBundle(page, await bundle('app-pairing.ts'), origin);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()), (...args) => devOf(nextLineBin, daemon.env, ...args));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  const review = await sharePlan(daemon, origin, cleanup);
  const newer = `/v/${ProtocolVersion.CURRENT + 1}/i/${paired['instance id']}/r/${review.handle}`;
  expect(new URL(review.link).pathname).toBe(newer);
  const lacking = page.getByRole('heading', { name: "The relay hasn't been updated yet" });

  await page.goto(review.link);
  await expect(lacking).toBeVisible();

  // The relay sends a link without a line to its own, whose page moves to the instance's.
  const went: string[] = [];
  page.on('framenavigated', (f) => f === page.mainFrame() && went.push(new URL(f.url()).pathname));
  await page.goto(`${origin}/i/${paired['instance id']}/r/${review.handle}`);
  await expect(lacking).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(newer);
  expect(went).toContain(`${LINE}/i/${paired['instance id']}/r/${review.handle}`);
});
