import path from 'node:path';

import { expect, test, type Browser, type Page } from '@playwright/test';

import { ProtocolVersion } from '../src/protogen/shit/channel/v1/version_pb';
import { OFFLINE_AFTER_MS } from '../src/viewer/connectionNotice';
import { backgroundWith, shitWith } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { comment, press, pressOverFrame, select, sheetActions } from './comments';
import { api, launchDaemon, type Daemon } from './daemon';
import { devOf, pair } from './dev';
import { LINE } from './line';
import { freePort, launchRelay, pairThroughRelay, sharePlan } from './relay';
import { needsRelease, releasedBefore } from './release';
import { openMore, openShare, shareButton } from './reviewBar';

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

// The release that brought sharing a review.
const SHARING = '1.4.0';
// How often a guest's page that waits asks whether the owner answered (Join.tsx).
const JOINS_AGAIN_MS = 15_000;

const docHeading = (page: Page) => page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' });
const asks = (page: Page) => page.getByRole('region', { name: 'Asking to join' });

// A browser of somebody else's, with nothing kept in it, at link.
async function guestAt(browser: Browser, link: string): Promise<Page> {
  const context = await browser.newContext();
  cleanup.push(() => context.close());
  const page = await context.newPage();
  // Runs in real time, fast-forwarded past the page's wait before it joins again.
  await page.clock.install();
  await page.goto(link);
  return page;
}

// Asks to join as name, and returns the code the guest's page shows.
async function askToJoin(guest: Page, name: string): Promise<string> {
  await expect(guest.getByRole('heading', { name: 'Sam shared a review with you' })).toBeVisible();
  await guest.getByLabel('Your name').fill(name);
  await guest.getByRole('button', { name: 'Ask to join' }).click();
  await expect(guest.getByRole('heading', { name: 'Waiting for Sam' })).toBeVisible();
  const code = guest.getByLabel('Code');
  await expect(code).toHaveText(/^[0-9]{4}$/);
  return (await code.textContent())!;
}

// The owner answers name, who asks with code: in the bar on a desktop, in the sheet it opens on a phone.
async function answer(owner: Page, name: string, code: string, given: 'Always let in' | 'Just this once' | 'Deny', isMobile: boolean) {
  await expect(asks(owner)).toContainText(name);
  if (isMobile) await press(asks(owner).getByRole('button', { name: `Answer “${name}”` }), isMobile);
  const where = isMobile ? owner.getByRole('dialog', { name }) : asks(owner);
  await expect(where).toContainText(code);
  const button = where.getByRole('button', { name: `${given} “${name}”` });
  await expect(button).toBeEnabled();
  await press(button, isMobile);
  await expect(asks(owner)).toHaveCount(0);
  await expect(where).toHaveCount(0);
}

// Shares the review the owner has open, whose name is set, and returns its link.
async function shareLink(owner: Page, isMobile: boolean): Promise<string> {
  const dialog = await openShare(owner, isMobile);
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const link = await dialog.getByRole('textbox', { name: 'Share link' }).inputValue();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  return link;
}

const ended = (page: Page) => page.getByRole('alert').getByRole('heading', { name: "You can't open this review any more" });

test('the owner shares a review, lets a guest in, answers and sends their comments to the agent, and stops', async ({ page, browser, isMobile }) => {
  needsRelease(SHARING);
  test.setTimeout(90_000);
  const { daemon, review } = await planThroughRelay(page);
  const origin = new URL(review.link).origin;
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

  let dialog = await openShare(page, isMobile);
  await dialog.getByRole('textbox', { name: 'Your name' }).fill('Sam');
  await dialog.getByRole('button', { name: 'Create link' }).click();
  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(dialog.getByRole('button', { name: 'Copy link' })).toHaveText('Copied');
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link.startsWith(`${origin}${LINE}/join#`)).toBe(true);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);

  const ana = await guestAt(browser, link);
  const code = await askToJoin(ana, 'Ana');
  await answer(page, 'Ana', code, 'Just this once', isMobile);
  await ana.clock.fastForward(JOINS_AGAIN_MS);
  await expect(docHeading(ana)).toBeVisible();
  expect(new URL(ana.url()).pathname).toBe(new URL(review.link).pathname);

  await select(ana, 'Redis', isMobile);
  await comment(ana, 'Redis', 'Why not Postgres?', isMobile);
  await select(ana, 'cache', isMobile);
  await comment(ana, 'cache', 'An hour is too long.', isMobile);

  // The thread on Redis, which a phone opens from the list.
  const openRedis = async (p: Page) => {
    if (isMobile) {
      await press(p.getByRole('button', { name: /^Threads/ }), isMobile);
      await press(p.getByRole('dialog', { name: 'All threads' }).getByText('Redis', { exact: true }), isMobile);
    }
    return p.getByRole('article', { name: 'Thread on “Redis”' });
  };

  // Nothing of them reaches the agent until the owner sends it.
  const waits = backgroundWith(daemon.env, 'wait', review.handle);
  cleanup.push(() => waits.running() && waits.stop());
  const redis = await openRedis(page);
  await expect(redis.locator('.comment-author')).toHaveText('Ana Guest');
  expect(await shitWith(daemon.env, 'threads', review.handle)).not.toContain('Why not Postgres?');
  expect(waits.running()).toBe(true);
  await press(redis.getByRole('button', { name: 'Send to the agent' }), isMobile);
  expect(await waits.printed).toContain('1 new comment from a guest on ');
  const threads = await shitWith(daemon.env, 'threads', review.handle);
  expect(threads).toContain('Name they gave: Ana]\n> Why not Postgres?');
  expect(threads).not.toContain('An hour is too long.');

  if (!isMobile) await redis.getByText('Why not Postgres?').click();
  await redis.getByRole('textbox', { name: 'Reply' }).fill('It is fast enough here.');
  await press(sheetActions(page, redis, isMobile).getByRole('button', { name: 'Reply' }), isMobile);
  const anas = await openRedis(ana);
  const reply = anas.locator('li.comment', { hasText: 'It is fast enough here.' });
  await expect(reply.locator('.comment-author')).toHaveText('Sam Owner');

  // The agent reads the owner's reply, so that only what the owner sends next wakes it.
  expect(await shitWith(daemon.env, 'threads', review.handle)).toContain('It is fast enough here.');
  const again = backgroundWith(daemon.env, 'wait', review.handle);
  cleanup.push(() => again.running() && again.stop());
  // Over the list on a phone, and over the column on a desktop.
  if (isMobile) {
    await press(page.getByRole('dialog', { name: 'Thread', exact: true }).getByRole('button', { name: 'Close' }), isMobile);
    await press(page.getByRole('button', { name: /^Threads/ }), isMobile);
  }
  await press(page.getByRole('region', { name: 'Guests’ comments' }).getByRole('button', { name: 'Review and send' }), isMobile);
  const preview = page.getByRole('dialog', { name: /^Send guest comments/ });
  await expect(preview).toContainText('An hour is too long.');
  await expect(preview).not.toContainText('Why not Postgres?');
  await press(preview.getByRole('button', { name: 'Send 1 comment' }), isMobile);
  expect(await again.printed).toContain('1 new comment from a guest on ');
  expect(await shitWith(daemon.env, 'threads', review.handle)).toContain('An hour is too long.');

  dialog = await openShare(page, isMobile);
  await press(dialog.getByRole('button', { name: 'Stop sharing' }), isMobile);
  await expect(dialog).toContainText('You stopped sharing.');
  await expect(ended(ana)).toBeVisible();
  await expect(docHeading(ana)).toHaveCount(0);
});

test('someone always let in opens the link of another shared review without asking, and once removed is out of both', async ({ page, browser, isMobile }) => {
  needsRelease(SHARING);
  test.setTimeout(90_000);
  const { daemon, review } = await planThroughRelay(page);
  const origin = new URL(review.link).origin;
  await shitWith(daemon.env, 'config', 'set', 'owner.name', 'Sam');
  const ana = await guestAt(browser, await shareLink(page, isMobile));
  await answer(page, 'Ana', await askToJoin(ana, 'Ana'), 'Always let in', isMobile);
  await ana.clock.fastForward(JOINS_AGAIN_MS);
  await expect(docHeading(ana)).toBeVisible();

  const second = await openPlan(page, daemon, origin, () => ({ 'plan.md': '# Plan\n\nAnother one.\n' }));
  const other = await ana.context().newPage();
  await other.goto(await shareLink(page, isMobile));
  await expect(other.frameLocator('iframe.doc-frame').getByText('Another one.')).toBeVisible();
  expect(new URL(other.url()).pathname).toBe(new URL(second.link).pathname);
  await expect(asks(page)).toHaveCount(0);

  const dialog = await openShare(page, isMobile);
  await expect(dialog).toContainText('Always: any review you share');
  await press(dialog.getByRole('button', { name: 'Remove Ana' }), isMobile);
  await expect(ended(other)).toBeVisible();
  await expect(ended(ana)).toBeVisible();
});

test('someone the owner denies stays out, and with asking off whoever has the link gets in at once', async ({ page, browser, isMobile }) => {
  needsRelease(SHARING);
  test.setTimeout(90_000);
  const { daemon } = await planThroughRelay(page);
  await shitWith(daemon.env, 'config', 'set', 'owner.name', 'Sam');
  const link = await shareLink(page, isMobile);
  const bo = await guestAt(browser, link);
  await answer(page, 'Bo', await askToJoin(bo, 'Bo'), 'Deny', isMobile);
  await bo.clock.fastForward(JOINS_AGAIN_MS);
  await expect(bo.getByRole('heading', { name: "Sam didn't let you in" })).toBeVisible();

  await shitWith(daemon.env, 'config', 'set', 'sharing.approve_guests', 'false');
  const cy = await guestAt(browser, link);
  await cy.getByLabel('Your name').fill('Cy');
  await cy.getByRole('button', { name: 'Open the review' }).click();
  await expect(docHeading(cy)).toBeVisible();
  await expect(asks(page)).toHaveCount(0);
  await bo.goto(link);
  await expect(bo.getByRole('heading', { name: "Sam didn't let you in" })).toBeVisible();
});

test('with a shit that shares no reviews, the page offers no sharing', async ({ page, isMobile }) => {
  releasedBefore(SHARING);
  await planThroughRelay(page);
  await expect(shareButton(page)).toHaveCount(0);
  await expect((await openMore(page, isMobile)).getByRole('link', { name: 'Home' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share this review' })).toHaveCount(0);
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
