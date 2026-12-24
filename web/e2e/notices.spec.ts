import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { OFFLINE_AFTER_MS } from '../src/viewer/connectionNotice';
import { ProtocolVersion } from '../src/protogen/shit/channel/v1/version_pb';
import { McpSession } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { press } from './comments';
import { pair } from './dev';
import { LINE } from './line';
import { expander } from './notice';
import { share } from './share';

// A review's notices: one line each in a slot under the review bar, most urgent first, with the rest of
// what they say under Details, or on a phone a tap on the line.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

async function openReview(page: Page, doc: string, shareDoc: (name: string) => Promise<string> = (name) => share(work, name)) {
  writeFileSync(path.join(work, 'spec.md'), doc);
  const review = await shareDoc('spec.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
}

// The relay serves a newer line than the page's, so this shit needs updating.
const newerLine = (page: Page) => page.route('**/health', (route) => route.fulfill({ json: { protocol_version: ProtocolVersion.CURRENT + 1 } }));

// The notices in the review bar's slot, by name, top to bottom.
const slot = (page: Page) => page.getByRole('banner').locator('.notice-slot');
const notice = (page: Page, name: string) => slot(page).getByRole('status', { name });
const names = (page: Page) => slot(page).locator('.notice-line').evaluateAll((ls) => ls.map((l) => l.getAttribute('aria-label') ?? l.textContent));

// Its text is one line, cut with an ellipsis, under the bar's.
async function expectOneLine(page: Page, n: Locator) {
  const text = n.locator('.notice-text');
  const [height, line, overflow] = await text.evaluate((el) => {
    const s = getComputedStyle(el);
    return [el.getBoundingClientRect().height, parseFloat(s.lineHeight), s.textOverflow] as const;
  });
  expect(height).toBeLessThanOrEqual(line + 1);
  expect(overflow).toBe('ellipsis');
  const bar = (await page.locator('.app-header-bar').boundingBox())!;
  expect((await n.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height);
}

// Whether its background is the surface's, or tinted (with warning).
const onSurface = (n: Locator) =>
  n.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.background = 'var(--surface)';
    document.body.append(probe);
    const surface = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(el).backgroundColor === surface;
  });

// Expands or folds it: its Details by keyboard on a desktop; on a phone, where it has no Details and a
// chevron says it expands, a tap just inside its left edge, away from its words and its control.
async function toggleDetails(page: Page, n: Locator, isMobile: boolean) {
  const toggle = expander(n, isMobile);
  const was = await toggle.getAttribute('aria-expanded');
  if (isMobile) {
    await expect(n.getByRole('button', { name: 'Details' })).toHaveCount(0);
    await expect(n.locator('.notice-chevron')).toBeVisible();
    const row = (await n.locator('.notice-row').boundingBox())!;
    const [x, y] = [(await n.boundingBox())!.x + 4, row.y + row.height / 2];
    // The line is the button there, as the browser's touch adjustment would take a tap near it anyway.
    expect(await toggle.evaluate((b, [x, y]) => b.contains(document.elementFromPoint(x, y)), [x, y])).toBe(true);
    await page.touchscreen.tap(x, y);
  } else {
    await expect(n.locator('.notice-chevron')).toHaveCount(0);
    await toggle.focus();
    await page.keyboard.press('Enter');
  }
  await expect(toggle).toHaveAttribute('aria-expanded', was === 'true' ? 'false' : 'true');
}

test('while shit can’t be reached the slot says Connecting…, then offline with Try again and Details, then Server busy, and the agent’s dot is a hollow ring', async ({
  page,
  isMobile,
}) => {
  let mode: 'pass' | 'drop' | 'limit' = 'pass';
  let dropped = 0;
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/.*/, (ws) => {
    if (mode === 'drop') return void ws.close().then(() => dropped++);
    // The relay's close code for a browser it limits (CLOSE_CODE_LIMITED).
    if (mode === 'limit') return void ws.close({ code: 4005, reason: 'limited' });
    sockets.push(ws);
    ws.connectToServer();
  });
  await page.clock.install();
  await openReview(page, '# The spec\n');
  const dot = page.getByRole('banner').getByRole('img', { name: "shit can't be reached" });
  await expect(dot).toHaveCount(0);
  // The page tries again on its own while offline, and an attempt of its own between a change of mode and
  // a press would answer in the press's place, replacing the notice the press is for. With the clock
  // paused, the waits between attempts end only on a press.
  await page.clock.pauseAt(Date.now() + 1000);

  mode = 'drop';
  await Promise.all(sockets.map((s) => s.close()));
  const connecting = slot(page).locator('.notice-line').filter({ hasText: 'Connecting…' });
  await expect(connecting).toBeVisible();
  await expectOneLine(page, connecting);
  expect(await onSurface(connecting)).toBe(true);

  // Past the first wait too, so the page makes one attempt, which has failed before the press: a press does
  // nothing while an attempt is under way.
  await page.clock.fastForward(OFFLINE_AFTER_MS);
  await expect.poll(() => dropped).toBe(1);
  const offline = notice(page, 'Viewing the offline version');
  await expect(offline).toBeVisible();
  expect(await names(page)).toEqual(['Viewing the offline version']);
  await expectOneLine(page, offline);
  expect(await onSurface(offline)).toBe(false);
  // On a phone Try again is a ↻ by its name, with a 44px target about 8px from the screen's edge.
  const retry = offline.locator('.notice-row').getByRole('button', { name: 'Try again' });
  await expect(retry).toHaveText(isMobile ? '↻' : 'Try again');
  if (isMobile) {
    const box = (await retry.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(page.viewportSize()!.width - (box.x + box.width) - 8)).toBeLessThanOrEqual(2);
  }
  const said = offline.getByText('comments you write meanwhile are sent then');
  await expect(said).toBeHidden();
  await expect(offline.getByText('Viewing the offline version')).toBeHidden();

  await expect(dot).toBeVisible();
  const ring = await dot.evaluate((el) => {
    const s = getComputedStyle(el);
    return { fill: s.backgroundColor, ring: s.boxShadow };
  });
  expect(ring.fill).toBe('rgba(0, 0, 0, 0)');
  expect(ring.ring).toContain('inset');
  // What the agent is doing isn't known meanwhile (on a phone the words are in ⋯).
  const words = page.getByRole('banner').locator('.review-header > .review-state .state-words');
  await expect(words).toHaveText('Agent: unknown while offline');

  await toggleDetails(page, offline, isMobile);
  await expect(said).toBeVisible();
  await expect(offline.getByText('Viewing the offline version')).toBeVisible();
  await toggleDetails(page, offline, isMobile);
  await expect(said).toBeHidden();

  mode = 'limit';
  await press(offline.getByRole('button', { name: 'Try again' }), isMobile);
  const busy = notice(page, 'Server busy');
  await expect(busy).toContainText('The server is busy and keeps trying.');
  await expectOneLine(page, busy);
  expect(await onSurface(busy)).toBe(false);
  await expect(dot).toBeVisible();
  await expect(words).toHaveText('Agent: unknown');
  const limiting = busy.getByText(/limiting connections from this browser/);
  await expect(limiting).toBeHidden();
  await expect(busy.getByRole('button', { name: 'Try again' })).toBeHidden();
  await toggleDetails(page, busy, isMobile);
  await expect(limiting).toBeVisible();

  mode = 'pass';
  await press(busy.getByRole('button', { name: 'Try again' }), isMobile);
  await expect(slot(page).locator('.notice-line')).toHaveCount(0);
  await expect(dot).toHaveCount(0);
  await expect(words).toHaveText(/^Agent busy/);
  expect((await page.getByRole('banner').boundingBox())!.height).toBe(48);
});

test('this shit needing an update is a line in the review bar’s slot, and stays above the header on other pages', async ({ page, isMobile }) => {
  await newerLine(page);
  await openReview(page, '# The spec\n');
  const update = notice(page, 'shit needs updating');
  await expect(update).toHaveText(/^This shit needs updating\./);
  await expectOneLine(page, update);
  expect(await onSurface(update)).toBe(false);
  const how = update.getByText('run shit update on the computer it runs on, or ask your agent to.');
  await expect(how).toBeHidden();
  await toggleDetails(page, update, isMobile);
  await expect(how).toBeVisible();
  await expect(page.locator('.older-line')).toHaveCount(0);

  await page.goto(`${LINE}/`);
  const above = page.locator('.older-line');
  await expect(above).toContainText('This shit needs updating: run shit update on the computer it runs on, or ask your agent to.');
  expect((await above.boundingBox())!.y + (await above.boundingBox())!.height).toBeLessThanOrEqual((await page.getByRole('banner').boundingBox())!.y);
  await expect(slot(page).locator('.notice-line')).toHaveCount(0);
});

test('the agent’s warning is a line under the update line, dismissed for as long as the page is open, and gone once the agent disconnects', async ({ page, isMobile }) => {
  await newerLine(page);
  const agent = await McpSession.start(work, undefined, ['--plugin-version', '0.0.1']);
  try {
    await openReview(page, '# The spec\n', (name) => agent.share(name));
    const warning = notice(page, 'Agent warning');
    await expect(warning).toHaveText(/^Restart your agent session to finish updating S\.H\.I\.T\./);
    // Two at once, the more urgent first.
    expect(await names(page)).toEqual(['shit needs updating', 'Agent warning']);
    await expectOneLine(page, warning);
    expect(await onSurface(warning)).toBe(false);
    const words = warning.getByText(/the S\.H\.I\.T\. plugin in this session is from 0\.0\.1/);
    await expect(words).toBeHidden();
    await toggleDetails(page, warning, isMobile);
    await expect(words).toBeVisible();
    if (isMobile) {
      // Shown whole, its line wraps on a phone and keeps room above it.
      const [box, text] = [(await warning.boundingBox())!, (await warning.locator('.notice-text').boundingBox())!];
      expect(text.height).toBeGreaterThan(30);
      expect(text.y - box.y).toBeGreaterThanOrEqual(8);
    }
    // The other stays as it was.
    await expect(expander(notice(page, 'shit needs updating'), isMobile)).toHaveAttribute('aria-expanded', 'false');
    await toggleDetails(page, warning, isMobile);
    await expect(words).toBeHidden();

    await press(warning.locator('.notice-row').getByRole('button', { name: 'Dismiss' }), isMobile);
    await expect(warning).toHaveCount(0);
    expect(await names(page)).toEqual(['shit needs updating']);
    await page.reload();
    await expect(warning).toBeVisible();
  } finally {
    await agent.close();
  }

  // With no agent connected, the warning about its integration goes, and the review stays open with no
  // notice of its own.
  await expect(page.locator('.review-header .review-state')).toContainText('Agent disconnected');
  await expect(notice(page, 'Agent warning')).toHaveCount(0);
  expect(await names(page)).toEqual(['shit needs updating']);
});

test('a doc deleted or moved, and a link that doesn’t open here, are lines on the surface, in that order', async ({ page, isMobile }) => {
  await openReview(page, '# The spec\n\nSee [the site](ftp://example.com/page).\n');
  await press(page.frameLocator('iframe.doc-frame').getByRole('link', { name: 'the site' }), isMobile);
  const link = notice(page, 'Link not opened');
  await expect(link).toHaveText(/^This link doesn't open here\./);
  await expectOneLine(page, link);
  expect(await onSurface(link)).toBe(true);
  const target = link.getByText('This one goes to ftp://example.com/page.');
  await expect(target).toBeHidden();
  // On a phone the line is the button, named by its words.
  if (isMobile) await expect(link.getByRole('button', { name: "This link doesn't open here.", expanded: false })).toBeVisible();
  await toggleDetails(page, link, isMobile);
  await expect(target).toBeVisible();

  rmSync(path.join(work, 'spec.md'));
  const gone = notice(page, 'Doc unavailable');
  await expect(gone).toHaveText(/^This doc was deleted or moved\./);
  expect(await names(page)).toEqual(['Doc unavailable', 'Link not opened']);
  await expectOneLine(page, gone);
  expect(await onSurface(gone)).toBe(true);
  const last = gone.getByText(/This is the last version shit could read \(v1\)\./);
  await expect(last).toBeHidden();
  await toggleDetails(page, gone, isMobile);
  await expect(last).toBeVisible();

  await press(link.getByRole('button', { name: 'Dismiss' }), isMobile);
  await expect(link).toHaveCount(0);
  expect(await names(page)).toEqual(['Doc unavailable']);
});
