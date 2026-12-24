import { defineConfig, devices } from '@playwright/test';

// The browser tests run against the real binary (e2e/daemon.ts starts it), on a desktop and on a phone
// with touch, so every UI test covers both. They use the system's Chrome rather than a downloaded one.
// A file's tests share only that daemon, or start their own, so they run on any worker in any order.
export default defineConfig({
  testDir: 'e2e',
  // e2e/*.test.ts are vitest's.
  testMatch: '*.spec.ts',
  fullyParallel: true,
  // At Playwright's default, half the cores, a run's tests timed out whenever the
  // machine had other work. With 4 it uses about 3, passes, and takes under a minute longer. E2E_WORKERS
  // sets another count.
  workers: Number(process.env.E2E_WORKERS) || 4,
  globalSetup: './e2e/daemon.ts',
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: {
    baseURL: process.env.SHIT_E2E_URL,
    channel: 'chrome',
  },
  projects: [
    { name: 'desktop', use: devices['Desktop Chrome'] },
    // The browser has the phone's scale factor too: with it only emulated, Chrome 159 sizes a frame that has a
    // process of its own, the doc's, to its box divided by the factor, and the pointer misses it. 2 and not
    // the Pixel 7's 2.625: a real factor rounds what the tests measure unless it divides exactly.
    { name: 'phone', use: { ...devices['Pixel 7'], deviceScaleFactor: 2, launchOptions: { args: ['--force-device-scale-factor=2'] } } },
  ],
});
