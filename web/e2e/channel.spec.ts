import { expect, test } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import type {} from './channel-page';
import { dev, pair } from './dev';

test.skip(({ isMobile }) => isMobile, 'the channel is a phone’s as a desktop’s');

let code: string;

test.beforeAll(async () => {
  code = await bundle('channel-page.ts');
});

test('the page opens a session to the daemon and exchanges messages with it', async ({ page }) => {
  await loadBundle(page, code);

  const key = await page.evaluate(() => window.channel.generateKey());
  const paired = await pair(key);
  await dev('deliver', key, 'from the daemon');

  // The daemon sends a device its deliveries once the device's first message decrypts, so receiving one
  // shows the daemon got the page's.
  const received = await page.evaluate(
    (instanceKey) => window.channel.exchange(instanceKey, 'from the page'),
    paired['instance key'],
  );
  expect(received).toBe('from the daemon');
});
