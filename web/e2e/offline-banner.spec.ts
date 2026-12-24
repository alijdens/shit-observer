import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { OFFLINE_AFTER_MS } from '../src/viewer/connectionNotice';
import { api, launchDaemon } from './daemon';
import { expander } from './notice';
import { freePort, launchRelay, pairThroughRelay, sharePlan } from './relay';

// The offline banner over a cached review, through a relay as the owner uses the hosted one, and on
// loopback: a line that says what failed, and its details on demand. The tests stop their relay and
// daemon, so they have their own.

// What the test started, ended last first, also when it failed partway.
const cleanup: (() => unknown)[] = [];

test.afterEach(async () => {
  for (const end of cleanup.splice(0).reverse()) await end();
});

test('the offline banner says what failed in a line, and what to check once expanded by keyboard or touch', async ({ page, context, isMobile }) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await launchRelay(port);
  cleanup.push(() => relay.stop());
  const daemon = await launchDaemon({ relay: origin });
  cleanup.push(daemon.stop);
  // Runs in real time, fast-forwarded past the page's wait before it says the instance is offline.
  await page.clock.install();
  await pairThroughRelay(page, daemon, origin);
  const review = await sharePlan(daemon, origin, cleanup);
  await page.goto(review.link);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();

  // The instance stopped: the relay says it is offline, so the banner sends the reader to its computer.
  await daemon.kill();
  await expect(page.getByText('Connecting…')).toBeVisible();
  await page.clock.fastForward(OFFLINE_AFTER_MS);
  const banner = page.getByRole('status', { name: 'Viewing the offline version' });
  await expect(banner).toContainText("shit on the computer that shared this review can't be reached.");
  const check = banner.getByText('check that it\'s on and online, and that shit runs: shit daemon status says so.');
  await expect(check).toBeHidden();
  const details = expander(banner, isMobile);
  await expect(details).toHaveAttribute('aria-expanded', 'false');

  const press = async () => {
    if (isMobile) {
      await details.tap();
    } else {
      await details.focus();
      await page.keyboard.press('Enter');
    }
  };
  await press();
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await expect(check).toBeVisible();
  await expect(banner).toContainText('comments you write meanwhile are sent then');
  await press();
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await expect(check).toBeHidden();

  // The relay stopped too: on the next attempt, the banner says the server can't be reached, and nothing of
  // the sharing computer.
  await relay.stop();
  await banner.getByRole('button', { name: 'Try again' }).click();
  await expect(banner).toContainText("The server can't be reached.");
  await expect(banner).not.toContainText('computer that shared');

  // This device offline: the next attempt says so.
  await context.setOffline(true);
  await banner.getByRole('button', { name: 'Try again' }).click();
  await expect(banner).toContainText('This device is offline.');
  await expect(banner).not.toContainText("The server can't be reached.");
});

test('on loopback, a daemon that stopped is what the banner names, also after a reload', async ({ page, context }) => {
  const daemon = await launchDaemon({ port: await freePort() });
  cleanup.push(daemon.stop);
  const work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
  cleanup.push(() => rmSync(work, { recursive: true, force: true }));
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
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();
  // The service worker serves the app once the daemon is gone, as it does for the owner's reload.
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));

  await daemon.kill();
  await expect(page.getByText('Connecting…')).toBeVisible();
  await page.clock.fastForward(OFFLINE_AFTER_MS);
  const banner = page.getByRole('status', { name: 'Viewing the offline version' });
  await expect(banner).toContainText("shit on the computer that shared this review can't be reached.");
  await expect(banner).not.toContainText("The server can't be reached.");

  // The reloaded page can't ask the daemon, and goes by what an earlier load learned.
  await page.reload();
  await expect(page.getByText('Connecting…')).toBeVisible();
  await page.clock.fastForward(OFFLINE_AFTER_MS);
  await expect(banner).toContainText("shit on the computer that shared this review can't be reached.");
  await expect(banner).not.toContainText("The server can't be reached.");

  // This device offline: the banner says so, on loopback too.
  await context.setOffline(true);
  await banner.getByRole('button', { name: 'Try again' }).click();
  await expect(banner).toContainText('This device is offline.');
});
