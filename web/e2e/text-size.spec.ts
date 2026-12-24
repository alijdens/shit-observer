import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { comment, press, select, wordAt } from './comments';
import { pair } from './dev';
import { diagramReported, watchDiagrams } from './diagrams';
import { LINE } from './line';
import { closeMore, openMore } from './reviewBar';
import { share } from './share';

// The text size control, at the header's end or in a review bar's ⋯, on the desktop and the phone
// profile: what it resizes, and that the device keeps the choice.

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

const filler = Array.from({ length: 8 }, (_, i) => `Filler paragraph ${i}.\n`);
const spec = ['# Plan', '', 'We keep sessions in Redis for speed.', '', '```mermaid', 'graph LR; Alpha-->Beta-->Gamma', '```', '', ...filler, 'The cache expires after an hour.', ''].join('\n');

async function open(page: Page, name = 'plan.md') {
  mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
  writeFileSync(path.join(work, name), spec);
  const review = await share(work, name);
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await watchDiagrams(page);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  await diagramReported(page, 'drawn');
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  return doc;
}

const fontSize = (e: Element) => parseFloat(getComputedStyle(e).fontSize);

test('choosing Larger grows the interface’s and the doc’s text and a diagram already drawn, a thread staying level with its passage, and the device keeps it', async ({
  page,
  isMobile,
}) => {
  const doc = await open(page);
  await select(page, 'cache', isMobile);
  await comment(page, 'cache', 'For how long?', isMobile);
  // Beside the passage: its card on a desktop, its marker on a phone.
  const thread = isMobile ? page.getByRole('button', { name: /^Thread,/ }) : page.getByRole('article', { name: 'Thread on “cache”' });
  const level = async () => {
    const [passage, box] = [await wordAt(page, 'cache'), await thread.boundingBox()];
    return box ? Math.abs(box.y - passage.top) : Infinity;
  };
  await expect.poll(level).toBeLessThan(24);

  // The root's, the header's and the doc's text sizes, the diagram's width and how far down the passage is.
  const sizes = async () => [
    await page.locator('html').evaluate(fontSize),
    await page.locator('.review-header .doc-name').evaluate(fontSize),
    await doc.getByText('Filler paragraph 0.').evaluate(fontSize),
    await doc.locator('.mermaid-diagram svg').evaluate((s) => s.getBoundingClientRect().width),
    (await wordAt(page, 'cache')).top + (await page.evaluate(() => window.scrollY)),
  ];
  const usual = await sizes();
  const grown = async () => (await sizes()).map((n, i) => n / usual[i]);

  // On a review, the steps are in ⋯.
  const menu = page.getByRole('radiogroup', { name: 'Text size' });
  await openMore(page, isMobile);
  await expect(menu.getByRole('radio', { name: 'Default' })).toBeChecked();
  if (isMobile) {
    for (const target of [page.getByRole('button', { name: 'More' }), ...(await menu.locator('label').all())]) {
      const box = (await target.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
  }
  await press(menu.locator('label', { has: page.getByRole('radio', { name: 'Larger' }) }), isMobile);
  await expect(menu.getByRole('radio', { name: 'Larger' })).toBeChecked();
  await closeMore(page, isMobile);
  await expect.poll(grown).toEqual([...Array(4).fill(expect.closeTo(1.125, 2)), expect.any(Number)]);
  // What is above the passage grew, so it is lower, and the thread followed it there.
  expect((await grown())[4]).toBeGreaterThan(1.05);
  await expect.poll(level).toBeLessThan(24);

  // The same after a reload, and on the app's other pages.
  await page.reload();
  await diagramReported(page, 'drawn');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  await expect.poll(grown).toEqual([...Array(4).fill(expect.closeTo(1.125, 2)), expect.any(Number)]);
  await openMore(page, isMobile);
  await expect(menu.getByRole('radio', { name: 'Larger' })).toBeChecked();
  await page.goto(`${LINE}/`);
  await expect.poll(async () => (await page.locator('html').evaluate(fontSize)) / usual[0]).toBeCloseTo(1.125, 2);
});

test('the text size control ends the header beside the logo on other pages; on a review it is in ⋯, which ends the bar', async ({ page, isMobile }) => {
  const box = async (l: Locator) => (await l.boundingBox())!;
  const middle = (b: { y: number; height: number }) => b.y + b.height / 2;
  const button = page.getByRole('button', { name: 'Text size' });

  await page.goto(`${LINE}/`);
  const [logo, main, home] = [await box(page.locator('.app-logo')), await box(page.locator('main > .home-note')), await box(button)];
  expect(Math.abs(middle(home) - middle(logo))).toBeLessThan(logo.height / 2);
  // As far right as the page's text goes.
  expect(home.x + home.width).toBeCloseTo(main.x + main.width, 0);
  await expect(page.getByRole('button', { name: 'More' })).toHaveCount(0);

  await open(page);
  await expect(button).toHaveCount(0);
  const [name, more] = [await box(page.locator('.review-header .doc-name')), await box(page.getByRole('button', { name: 'More' }))];
  expect(Math.abs(middle(more) - middle(name))).toBeLessThan(more.height / 2);
  // As far right as the doc's column goes.
  const column = await box(page.locator('.review-body'));
  expect(more.x + more.width).toBeCloseTo(column.x + column.width, 0);
  if (!isMobile) {
    const views = await box(page.getByRole('group', { name: 'Show the doc' }));
    expect(more.x).toBeGreaterThanOrEqual(views.x + views.width);
  }
  const panel = await openMore(page, isMobile);
  await expect(panel.getByRole('radiogroup', { name: 'Text size' })).toBeVisible();
});

test('the layout switches where its breakpoints fall at the text size chosen: a window wide enough at the default gets the phone layout at the largest', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'the desktop profile’s window is the one between the breakpoints');
  const choose = async (step: string) => {
    const panel = await openMore(page, false);
    await panel.locator('label', { has: page.getByRole('radio', { name: step }) }).click();
    await closeMore(page, false);
  };
  // Past 60rem of the default (960px), short of 60rem at 125% (1200px).
  await page.setViewportSize({ width: 1100, height: 800 });
  const doc = await open(page, 'docs/plan.md');
  const body = page.locator('.review-body');
  await expect(body).toHaveClass(/\bwide\b/);
  await choose('Largest');
  await expect(body).toHaveClass(/\bnarrow\b/);

  // Past 40rem of the default (640px), short of 40rem at 125% (800px), the window and the doc's frame both:
  // the header and the frame take their phone layouts too.
  await page.setViewportSize({ width: 790, height: 800 });
  const frameWidth = await page.locator('iframe.doc-frame').evaluate((f) => f.getBoundingClientRect().width);
  expect(frameWidth).toBeGreaterThan(640);
  const [logo, zoom] = [page.locator('.review-bar .app-logo'), doc.getByRole('button', { name: 'Zoom in' })];
  // The phone's bar drops the logo.
  await expect(logo).toBeHidden();
  await expect(zoom).toBeHidden();
  await choose('Default');
  await expect(logo).toBeVisible();
  await expect(zoom).toBeVisible();
  await expect(body).toHaveClass(/\bnarrow\b/);
});

test('the text size control works with the keyboard: its button opens the steps, the arrows choose and Escape closes', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no keyboard for it');
  await page.goto(`${LINE}/`);
  const root = async () => parseFloat(await page.locator('html').evaluate((h) => h.style.fontSize || '100'));
  const button = page.getByRole('button', { name: 'Text size' });
  const menu = page.getByRole('radiogroup', { name: 'Text size' });
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('radio', { name: 'Default' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('radio', { name: 'Larger' })).toBeChecked();
  expect(await root()).toBe(112.5);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('radio', { name: 'Smaller' })).toBeChecked();
  expect(await root()).toBe(87.5);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
});
