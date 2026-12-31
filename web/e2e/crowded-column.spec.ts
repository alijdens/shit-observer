import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { shit } from './agent';
import { bundle } from './bundle';
import { wordAt } from './comments';
import { agentThread, barBottom, cardOn, filler, openReview, still } from './passages';

// Which threads show as cards where the column beside the doc has no room for all.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone shows every thread as a marker');
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const COUNT = 36;
// One line and two in turn, so that circles stack about level with them and no cards fit between.
const LINES = ['is settled here.', 'is settled here, with enough said about why and about what else was weighed that the paragraph takes a second line of the doc.'];
const words = Array.from({ length: COUNT }, (_, i) => `Topic${String(i).padStart(2, '0')}`);

// A review of a doc with a thread on each of its paragraphs, all read or all not, and the threads' ids.
async function openDense(page: Page, read = true) {
  const review = await openReview(page, code, work, ['# Plan', '', ...words.map((w, i) => `${w} ${LINES[i % 2]}\n`)].join('\n'));
  const ids: string[] = [];
  for (const word of words) ids.push(await agentThread(review, word, 0, 'It says what, but not why.\n\nNor by when.'));
  const boxes = page.locator('.threads-column .column-box');
  await expect(boxes).toHaveCount(COUNT);
  if (!read) {
    await page.locator('.toast').getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.locator('.toast')).toHaveCount(0);
    return { review, ids };
  }
  // Each opened, which reads it.
  await expect(async () => {
    await page.keyboard.press('n');
    await expect(page.getByRole('group', { name: 'Unread replies' })).toHaveCount(0, { timeout: 50 });
  }).toPass({ intervals: [0] });
  await page.keyboard.press('Escape');
  await expect(page.locator('.threads-column article.active')).toHaveCount(0);
  await scrollTo(page, 0);
  return { review, ids };
}

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

// Scrolls the page as the owner does, and waits for it to be there and the column laid out.
async function scrollTo(page: Page, top: number) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), top);
  await still(page);
}

// The words whose threads show as cards, and those in circles, in the doc's order.
const shown = (page: Page) =>
  page.locator('.threads-column').evaluate((column) => {
    const words = (els: Iterable<Element>) => [...els].map((a) => a.getAttribute('aria-label')!.match(/Topic\d+/)![0]).sort();
    return { cards: words(column.querySelectorAll('.column-box:not(.folded) article')), circles: words(column.querySelectorAll('.column-box.folded article')) };
  });
const cards = async (page: Page) => (await shown(page)).cards;

// How many of the threads whose passages are in the part of the window from one share of its uncovered part down to
// another show as cards.
async function cardsIn(page: Page, from: number, to: number) {
  const top = await barBottom(page);
  const room = page.viewportSize()!.height - top;
  const all = await cards(page);
  const there: string[] = [];
  for (const word of words) {
    const at = ((await wordAt(page, word)).top - top) / room;
    if (at >= from && at < to) there.push(word);
  }
  return { cards: there.filter((w) => all.includes(w)).length, of: there.length };
}

test('scrolling a doc with a thread on every paragraph keeps cards ahead and leaves circles behind, the other way around once the owner turns back by a quarter of the window, and an unread thread keeps its card where a read one collapses', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { review, ids } = await openDense(page);
  const quarter = (page.viewportSize()!.height - (await barBottom(page))) / 4;
  const passage = async () => (await wordAt(page, words[18])).top + (await scrollY(page));
  const before = await passage();

  for (const y of [150, 300, 450, 600]) await scrollTo(page, y);
  await expect.poll(async () => (await cardsIn(page, 0.5, 1)).cards).toBeGreaterThan(1);
  const above = await cardsIn(page, 0, 0.34);
  expect(above.of).toBeGreaterThan(2);
  expect(above.cards).toBe(0);
  const down = await cards(page);

  // Short of a quarter of the window, in more than one scroll, nothing changes.
  await scrollTo(page, 600 - quarter / 2);
  await scrollTo(page, 600 - quarter + 4);
  expect(await cards(page)).toEqual(down);
  await scrollTo(page, 600 - quarter - 4);
  await expect.poll(async () => (await cardsIn(page, 0, 0.5)).cards).toBeGreaterThan(1);
  expect((await cardsIn(page, 0.67, 1)).cards).toBe(0);

  // The doc's text stayed where it is, and so did the page.
  expect(await passage()).toBeCloseTo(before, 0);
  expect(await scrollY(page)).toBeCloseTo(600 - quarter - 4, 0);

  // The nearest in a circle, once it has a reply to read, shows as a card, and one as near in its place in a circle.
  const middle = (await barBottom(page)) + quarter * (4 / 3);
  const away = new Map<string, number>();
  for (const word of words) away.set(word, Math.abs((await wordAt(page, word)).top - middle));
  const nearest = (among: string[]) => among.reduce((a, b) => (away.get(b)! < away.get(a)! ? b : a));
  const unread = nearest((await shown(page)).circles);
  await shit('reply', review, ids[words.indexOf(unread)], 'Because.');
  await expect.poll(() => cards(page)).toContain(unread);
  const read = nearest((await shown(page)).circles);
  expect(away.get(read)!).toBeLessThanOrEqual(away.get(unread)!);
});

test('cards collapsing and coming back at the page’s end, which the column makes longer than the doc, move neither the page nor the doc', async ({ page }) => {
  test.setTimeout(90_000);
  await openDense(page);
  const end = () => page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
  const frameEnd = () => page.locator('iframe.doc-frame').evaluate((f) => f.getBoundingClientRect().bottom);
  const quarter = (page.viewportSize()!.height - (await barBottom(page))) / 4;
  const doc = (await frameEnd()) + (await scrollY(page));
  // Where the page is told to go is where it stays, as is the doc.
  const go = async (y: number) => {
    await scrollTo(page, y);
    expect(await scrollY(page)).toBeCloseTo(y, 0);
    expect((await frameEnd()) + y).toBeCloseTo(doc, 0);
  };
  const toEnd = async () => {
    for (let y = await scrollY(page); y < (await end()) - 1; ) await go((y = Math.min(await end(), y + 150)));
  };
  await toEnd();
  // With nothing under the last one, its card may fit wherever the owner is.
  const last = words.at(-2)!;
  expect(await cards(page)).toContain(last);
  const bottom = await scrollY(page);
  // The cards reach further down than the doc.
  expect(await frameEnd()).toBeLessThan(page.viewportSize()!.height - 40);

  // Up, which collapses the last cards, and back down, which brings them back.
  await go(bottom - Math.ceil(quarter) - 4);
  expect(await cards(page)).not.toContain(last);
  await go(bottom - 2 * Math.ceil(quarter));
  await toEnd();
  expect(await cards(page)).toContain(last);
});

test('hovering the passage of a collapsed thread brings its card out level with it, among its neighbours’, and it all stays as the mouse leaves', async ({ page }) => {
  test.setTimeout(90_000);
  await openDense(page, false);
  for (const y of [150, 300, 450, 600]) await scrollTo(page, y);
  const unread = page.getByRole('group', { name: 'Unread replies' });
  await expect(unread).toContainText(`Unread ${COUNT}`);
  const step = (word: string) => cardOn(page, word).evaluate((e) => parseFloat(getComputedStyle(e).translate) || 0);
  const pointAt = async (word: string) => {
    const { x, y } = await wordAt(page, word);
    await page.mouse.move(x, y);
  };
  const onto = async (of: Locator) => {
    const box = (await of.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 10);
  };
  const { height } = page.viewportSize()!;
  const top = await barBottom(page);
  // Its panel takes as long as the column to answer the mouse, so what the mouse did before has shown by then.
  const hoverCircle = async () => {
    const circles = await page.locator('.circle-preview .marker').all();
    const ys = await Promise.all(circles.map(async (c) => (await c.boundingBox())!.y));
    await onto(circles[ys.findIndex((y) => y > top + 10)]);
    await expect(page.locator('.circle-panel')).toBeVisible();
  };
  const inView: string[] = [];
  const ahead = new Map<string, number>();
  for (const word of words) {
    const y = (await wordAt(page, word)).top;
    if (y > top + 150 && y < height - 100) inView.push(word);
    ahead.set(word, Math.abs(y - top - (2 / 3) * (height - top)));
  }
  const before = await shown(page);
  const word = inView.find((w) => before.circles.includes(w))!;
  // One that keeps its card once read, as the nearest to what the scrolling is around.
  const near = before.cards.reduce((a, b) => (ahead.get(b)! < ahead.get(a)! ? b : a));
  const at = words.indexOf(word);
  const place = async () => [await scrollY(page), (await wordAt(page, word)).top];
  const placed = await place();

  // Over in less than the delay, a card and a circle: nothing.
  await pointAt(word);
  await page.mouse.move(1, 1);
  await onto(cardOn(page, near));
  await expect.poll(() => step(near)).toBe(-10);
  await hoverCircle();
  expect(await shown(page)).toEqual(before);

  await pointAt(word);
  await expect.poll(async () => (await shown(page)).cards).toContain(word);
  const card = cardOn(page, word);
  await expect(card).toHaveClass(/preview/);
  expect(await step(word)).toBe(-10);
  const levelWith = async () => (await card.boundingBox())!.y - (await wordAt(page, word)).top;
  expect(Math.abs(await levelWith())).toBeLessThan(6);
  await still(page);
  const around = await shown(page);
  expect(around.cards).toEqual(expect.arrayContaining([words[at - 1], words[at + 1]]));
  expect(around.circles).toEqual(expect.arrayContaining([near, inView.at(-1)]));
  expect(await place()).toEqual(placed);

  await page.mouse.move(1, 1);
  await expect.poll(() => step(word)).toBe(0);
  await hoverCircle();
  expect(await shown(page)).toEqual(around);
  expect(Math.abs(await levelWith())).toBeLessThan(6);
  await expect(unread).toContainText(`Unread ${COUNT}`);
  const open = page.locator('.threads-column article.active');
  await expect(open).toHaveCount(0);

  // A card that holds the focus, as one just closed does, stays where it collapsed before.
  await pointAt(near);
  await page.mouse.down();
  await page.mouse.up();
  await expect(open).toHaveAttribute('aria-label', new RegExp(near));
  await open.getByRole('button', { name: 'Close' }).click();
  await expect(open).toHaveCount(0);
  await expect(cardOn(page, near)).toBeFocused();
  await still(page);
  expect(await cards(page)).not.toContain(word);
  await pointAt(word);
  await expect.poll(() => cards(page)).toContain(word);
  await still(page);
  expect(await cards(page)).toContain(near);
  await expect(cardOn(page, near)).toBeFocused();

  // A click opens it, and with it open the mouse on a passage moves no card.
  await page.mouse.down();
  await page.mouse.up();
  await expect(open).toHaveAttribute('aria-label', new RegExp(word));
  await still(page);
  const opened = await shown(page);
  const collapsed = inView.find((w) => opened.circles.includes(w))!;
  await pointAt(collapsed);
  await expect(page.locator('.passage-label')).toContainText(collapsed);
  await still(page);
  expect(await shown(page)).toEqual(opened);
});

test('hovering a line in view of a passage that starts above the window brings its card out at the top of what the bar leaves, from above the window or from under the bar', async ({ page }) => {
  const long = `Overture ${'says at length what was weighed and why it was settled so. '.repeat(20)}Finale.`;
  const review = await openReview(page, code, work, ['# Plan', '', ...filler(0, 20), long, '', ...filler(20, 40)].join('\n'));
  const id = await agentThread(review, long, 0);
  const card = page.locator(`.threads-column article[data-thread="t${id}"]`);
  await expect(card).toBeVisible();
  await page.locator('.toast').getByRole('button', { name: 'Dismiss' }).click();
  const top = await barBottom(page);
  const edges = async () => {
    const box = (await card.boundingBox())!;
    return { top: box.y, bottom: box.y + box.height };
  };
  // Where the card's bottom is once scrolled there: above the window, and in it but under the bar.
  for (const bottom of [-20, top / 2]) {
    await page.mouse.move(1, 1);
    await scrollTo(page, 0);
    await scrollTo(page, Math.round((await edges()).bottom - bottom));
    expect(Math.abs((await edges()).bottom - bottom)).toBeLessThan(2);
    const line = await wordAt(page, 'Finale');
    expect(line.top).toBeGreaterThan(top);
    const y = await scrollY(page);
    await page.mouse.move(line.x, line.y);
    await expect.poll(async () => Math.abs((await edges()).top - top)).toBeLessThan(6);
    expect(await scrollY(page)).toBe(y);
    expect((await wordAt(page, 'Finale')).top).toBe(line.top);
  }
});
