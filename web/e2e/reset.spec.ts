import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { OFFLINE_AFTER_MS } from '../src/viewer/connectionNotice';
import { shitWith } from './agent';
import { api, launchDaemon, type Daemon } from './daemon';
import { expander } from './notice';
import { freePort } from './relay';

// A browser paired with a daemon that `shit reset` gave a new instance key, on the same port: the page
// is served by another instance than the one it is pinned to, and says so.

let daemon: Daemon;
let work: string;

test.beforeEach(async () => {
  daemon = await launchDaemon({ port: await freePort() });
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(async () => {
  await daemon.stop();
  rmSync(work, { recursive: true, force: true });
});

test('a page of a daemon reset since says shit was reset here, and keeps its review and its pairing', async ({ page, isMobile }) => {
  // The page backs off up to 30 s between attempts.
  test.setTimeout(90_000);
  // Runs in real time, fast-forwarded past the page's waits.
  await page.clock.install();

  const { link } = await api<{ link: string }>(daemon, 'POST', '/pairings');
  await page.goto(link);
  const code = page.getByLabel('Code');
  await expect(code).toHaveText(/^[0-9]{4}$/);
  await api(daemon, 'POST', '/pairings/approve', { code: await code.textContent() });
  await expect(page.getByRole('heading', { name: 'Paired' })).toBeVisible();

  writeFileSync(path.join(work, 'plan.md'), '# Plan\n\nWe keep sessions in Redis.\n');
  const { connection } = await api<{ connection: string }>(daemon, 'POST', '/agents', {});
  const review = await api<{ link: string }>(daemon, 'POST', '/reviews', { working_dir: work, path: 'plan.md', agent_connection: connection });
  await page.goto(review.link);
  const doc = page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' });
  await expect(doc).toBeVisible();

  const channels: string[] = [];
  page.on('websocket', (ws) => {
    if (/\/i\/[^/]+\/channel$/.test(ws.url())) channels.push(ws.url());
  });
  await shitWith(daemon.env, 'reset', '--only', 'key', '--yes');
  await daemon.kill();
  await expect(page.getByText('Connecting…')).toBeVisible();
  // The daemon is still down when the notice shows, as when its owner starts it again later: the page's
  // first question gets no answer, and the hint comes from one it asks after a later failed attempt.
  const unanswered = page.waitForEvent('requestfailed', (r) => new URL(r.url()).pathname === '/instance');
  await page.clock.fastForward(OFFLINE_AFTER_MS);
  const offline = page.getByRole('status', { name: 'Viewing the offline version' });
  await expect(offline).toBeVisible();
  await unanswered;
  // The hint is among the notice's details.
  await expander(offline, isMobile).click();
  const reset = offline.getByText('shit on this machine was reset. Run shit pair to pair this browser again.');
  await expect(reset).toBeHidden();
  await daemon.start();
  await expect(async () => {
    await page.clock.fastForward(30_000);
    await expect(reset).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  // The hint changes nothing else: the review stays as cached, and the page keeps trying the instance it
  // is pinned to.
  await expect(doc).toBeVisible();
  const tried = channels.length;
  await expect(async () => {
    await page.clock.fastForward(30_000);
    expect(channels.length).toBeGreaterThan(tried);
  }).toPass({ timeout: 30_000 });
  const pinned = review.link.match(/\/i\/([^/]+)\/r\//)![1];
  expect(channels.map((u) => new URL(u).pathname)).toEqual(channels.map(() => `/i/${pinned}/channel`));
  await expect(reset).toBeVisible();
});
