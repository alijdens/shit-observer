import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { shit } from './agent';
import { bundle } from './bundle';
import { openThread, wordAt } from './comments';
import { agentThread, allCame, lines, openReview, pulses } from './passages';

// Going from a phone's thread sheet to its passage with the sheet left in place, and getting around a long thread
// in it.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(({ isMobile }) => {
  test.skip(!isMobile, 'a desktop’s thread is a card beside the doc');
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const sheetOf = (page: Page) => page.getByRole('dialog', { name: 'Thread' });
const goButton = (page: Page) => sheetOf(page).getByRole('button', { name: 'Go to passage' });
const toFirst = (page: Page) => sheetOf(page).getByRole('button', { name: 'First message' });
const toReply = (page: Page) => sheetOf(page).getByRole('button', { name: 'Go to the reply box' });
const replyBox = (page: Page) => sheetOf(page).getByRole('textbox', { name: 'Reply' });
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
const sheetTop = (page: Page) => sheetOf(page).evaluate((s) => s.scrollTop);

// Waits until neither the page nor the sheet has scrolled or slid for a few frames: a smooth scroll's last ones may
// move it by less than a pixel.
async function still(page: Page) {
  const at = () =>
    page.evaluate(
      () =>
        new Promise<boolean>((done) => {
          const sheet = document.querySelector('.sheet');
          const now = () => `${window.scrollY} ${sheet?.scrollTop} ${sheet?.getBoundingClientRect().top}`;
          const before = now();
          const after = (frames: number) => void requestAnimationFrame(() => (frames > 1 ? after(frames - 1) : done(now() === before)));
          after(8);
        }),
    );
  await expect.poll(at).toBe(true);
}

// Opens a review with a thread the agent opened on word, in its sheet.
async function openSheet(page: Page, { word = 'expires', replies = 6 } = {}) {
  const review = await openReview(page, code, work);
  const id = await agentThread(review, word, replies);
  await allCame(page, true, replies + 1);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  await openThread(page, () => marker.tap());
  await expect(sheetOf(page)).toContainText(replies ? `Reply ${replies} on ${word}, line 5.` : `About ${word}`);
  // The toast about it, which at full screen is over the sheet's bottom.
  await page.getByRole('button', { name: 'Dismiss' }).tap();
  await still(page);
  return { review, id };
}

async function scrollDoc(page: Page, top: number) {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), top);
  await still(page);
}

// Scrolls the sheet as the owner does, the page not having asked for it.
async function scrollSheet(page: Page, by: number) {
  const ended = sheetOf(page).evaluate((s) => new Promise<void>((done) => s.addEventListener('scrollend', () => done(), { once: true })));
  const box = (await sheetOf(page).boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height - 60);
  await page.mouse.wheel(0, by);
  await ended;
}

// Where in the window word's passage is, and the part of it above the sheet.
async function passage(page: Page, word: string) {
  const top = (await page.getByRole('banner').boundingBox())!;
  const at = await wordAt(page, word);
  return { at: at.y, from: top.y + top.height, to: (await sheetOf(page).boundingBox())!.y };
}

async function passageShows(page: Page, word: string) {
  const { at, from, to } = await passage(page, word);
  return at > from && at < to;
}

// The first line of the comments under the sheet's header, and how far under it it is.
const firstLine = (page: Page) =>
  sheetOf(page).evaluate((s) => {
    const under = s.querySelector('.sheet-header')!.getBoundingClientRect().bottom;
    const p = [...s.querySelectorAll('.comment-text p')].find((p) => p.getBoundingClientRect().top >= under)!;
    return { text: p.textContent, under: Math.round(p.getBoundingClientRect().top - under) };
  });

// Whether a round button shows once a fade it is in ends: fading out, it is visible still.
const showsPastFade = (button: Locator) =>
  button.evaluate(async (b) => {
    await Promise.all(b.getAnimations().map((fade) => fade.finished.catch(() => undefined)));
    return getComputedStyle(b).visibility === 'visible';
  });

for (const way of ['the button', 'g'] as const) {
  test(`${way} brings the passage above the sheet and pulses it, the sheet keeping its height, its scroll and the reply being written`, async ({ page }) => {
    await openSheet(page);
    await replyBox(page).fill('Half a thought');
    await sheetOf(page).evaluate((s) => (s.scrollTop = (s.scrollHeight - s.clientHeight) / 2));
    await scrollDoc(page, 0);
    expect(await passageShows(page, 'expires')).toBe(false);
    const [box, scrolled, entries, url] = [await sheetOf(page).boundingBox(), await sheetTop(page), await page.evaluate(() => window.history.length), page.url()];
    expect(scrolled).toBeGreaterThan(200);

    if (way === 'g') {
      await replyBox(page).evaluate((b: HTMLElement) => b.blur());
      await page.keyboard.press('g');
    } else {
      await expect(replyBox(page)).toBeFocused();
      await goButton(page).tap();
    }
    await expect.poll(() => passageShows(page, 'expires')).toBe(true);
    await expect.poll(() => pulses(page)).toBeGreaterThan(0);
    await still(page);
    const pulsed = await pulses(page);
    expect(await sheetOf(page).boundingBox()).toEqual(box);
    expect(await sheetTop(page)).toBe(scrolled);
    // What closes the on-screen keyboard.
    await expect(replyBox(page)).not.toBeFocused();
    await expect(replyBox(page)).toHaveText('Half a thought');
    expect(await page.evaluate(() => window.history.length)).toBe(entries);
    expect(page.url()).toBe(url);

    // In view already, it only pulses.
    const doc = await scrollY(page);
    if (way === 'g') await page.keyboard.press('g');
    else await goButton(page).tap();
    await expect.poll(() => pulses(page)).toBeGreaterThan(pulsed);
    expect(await scrollY(page)).toBe(doc);
  });
}

test('from full screen the sheet goes to its open height at the same lines, the passage a third down what it leaves, and from minimized it stays so', async ({ page }) => {
  await openSheet(page);
  const open = (await sheetOf(page).boundingBox())!;
  await sheetOf(page).getByRole('button', { name: 'Full screen' }).tap();
  await still(page);
  await sheetOf(page).evaluate((s) => (s.scrollTop = 300));
  await scrollDoc(page, 0);
  const line = await firstLine(page);
  await goButton(page).tap();
  await expect(sheetOf(page)).not.toHaveClass(/\bfull\b/);
  await expect.poll(() => passageShows(page, 'expires')).toBe(true);
  await expect.poll(() => pulses(page)).toBeGreaterThan(0);
  await still(page);
  const pulsed = await pulses(page);
  expect(await sheetOf(page).boundingBox()).toEqual(open);
  expect(await firstLine(page)).toEqual(line);
  const { at, from, to } = await passage(page, 'expires');
  expect(Math.abs(at - (from + (to - from) / 3))).toBeLessThan(25);

  await sheetOf(page).getByRole('button', { name: 'Minimize' }).tap();
  await still(page);
  await scrollDoc(page, 0);
  const minimized = await sheetOf(page).boundingBox();
  await goButton(page).tap();
  await expect.poll(() => passageShows(page, 'expires')).toBe(true);
  await expect.poll(() => pulses(page)).toBeGreaterThan(pulsed);
  await still(page);
  await expect(sheetOf(page)).toHaveClass(/\bminimized\b/);
  expect(await sheetOf(page).boundingBox()).toEqual(minimized);
});

test('dragging the header from the button slides the sheet, without going to the passage', async ({ page }) => {
  await openSheet(page);
  await scrollDoc(page, 0);
  const { x, y, width, height } = (await goButton(page).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const at = { x: x + width / 2, y: y + height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y + 20 * i }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(sheetOf(page)).toHaveClass(/\bminimized\b/);
  await still(page);
  expect(await scrollY(page)).toBe(0);
  expect(await pulses(page)).toBe(0);
});

test('the header fits on one line at 360 px, the number on its left and the button right before Previous', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const { id } = await openSheet(page);
  const header = sheetOf(page).locator('.sheet-header');
  const number = header.getByRole('heading', { name: `Thread ${id}`, exact: true });
  await expect(number).toHaveText(`#${id}`);
  // Long, as after thousands of threads.
  await number.locator('.thread-number').evaluate((n) => (n.textContent = '#9999'));
  const button = (name: string) => header.getByRole('button', { name, exact: true });
  const parts = [number.locator('.thread-number'), ...['Go to passage', 'Previous', 'Next', 'Full screen', 'Close'].map(button)];
  const boxes = await Promise.all(parts.map(async (p) => (await p.boundingBox())!));
  for (const [i, b] of boxes.entries()) {
    expect(Math.abs(b.y + b.height / 2 - (boxes[1].y + boxes[1].height / 2))).toBeLessThan(3);
    if (i > 0) expect(b.x).toBeGreaterThanOrEqual(boxes[i - 1].x + boxes[i - 1].width - 0.5);
  }
  // A word with no room breaks over two lines.
  for (const p of [parts[0], parts[2], parts[3]]) {
    const linesOf = p.evaluate((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    });
    expect(await linesOf).toBe(1);
  }
  expect(boxes[0].x).toBeLessThan(20);
  expect(boxes[5].x + boxes[5].width).toBeLessThanOrEqual(360);
  expect(boxes[1].width).toBeGreaterThanOrEqual(44);
  expect(boxes[1].height).toBeGreaterThanOrEqual(44);
  expect(await sheetOf(page).evaluate((s) => s.scrollWidth - s.clientWidth)).toBe(0);
});

for (const height of ['open height', 'full screen'] as const) {
  test(`at ${height}, the round buttons come up as the sheet scrolls, each but where what it goes to is near, and go after it stops`, async ({ page }) => {
    await page.clock.install();
    const { review, id } = await openSheet(page, { replies: 9 });
    if (height === 'full screen') await sheetOf(page).getByRole('button', { name: 'Full screen' }).tap();
    await still(page);
    await expect(toFirst(page)).toBeHidden();
    await expect(toReply(page)).toBeHidden();
    // From here the page's clock moves only as the test moves it, so the buttons go when the test says.
    await page.clock.pauseAt(Date.now() + 1000);

    // Near the first comment. The first scroll after the sheet's size changed isn't taken for the owner's.
    await scrollSheet(page, 30);
    await scrollSheet(page, 30);
    await expect(toReply(page)).toBeVisible();
    await expect(toFirst(page)).toBeHidden();
    await scrollSheet(page, 400);
    await expect(toFirst(page)).toBeVisible();
    await expect(toReply(page)).toBeVisible();
    // Over the sheet's text at its bottom right, above the bottom bar.
    const [first, reply, bar] = [(await toFirst(page).boundingBox())!, (await toReply(page).boundingBox())!, (await page.getByRole('navigation', { name: 'Threads' }).boundingBox())!];
    expect(first.y + first.height).toBeLessThan(reply.y);
    expect(reply.y + reply.height).toBeLessThan(bar.y);
    expect(reply.y + reply.height).toBeGreaterThan(bar.y - 20);
    for (const { x, width, height } of [first, reply]) {
      expect([width, height]).toEqual([44, 44]);
      expect(x + width).toBeGreaterThan(page.viewportSize()!.width - 20);
    }

    await page.clock.fastForward(1000);
    expect(await showsPastFade(toFirst(page))).toBe(true);
    await page.clock.fastForward(1000);
    await expect(toFirst(page)).toBeHidden();
    await expect(toReply(page)).toBeHidden();

    // While the reply box shows, scrolled to the end.
    await scrollSheet(page, 5000);
    await expect(replyBox(page)).toBeInViewport();
    await expect(toFirst(page)).toBeVisible();
    await expect(toReply(page)).toBeHidden();

    // A thread that takes no reply.
    await shit('resolve', review, id);
    await expect(replyBox(page)).toHaveCount(0);
    await scrollSheet(page, -100);
    await scrollSheet(page, -400);
    await expect(toFirst(page)).toBeVisible();
    await expect(toReply(page)).toBeHidden();

    // With the focus on it, it stays, and hands the focus on as it goes.
    await toFirst(page).focus();
    await page.clock.fastForward(3000);
    expect(await showsPastFade(toFirst(page))).toBe(true);
    await page.keyboard.press('Enter');
    await expect(sheetOf(page).getByRole('article')).toBeFocused();
  });
}

test('neither round button shows on a sheet that doesn’t scroll, nor for the page’s own scrolls, to another thread’s start or where a minimized sheet was', async ({ page }) => {
  const { review, id } = await openSheet(page, { replies: 0 });
  expect(await sheetOf(page).evaluate((s) => s.scrollHeight - s.clientHeight)).toBe(0);
  // Counts what ever shows, as a button goes by itself.
  await page.evaluate(() => {
    const w = window as unknown as { shown: number };
    w.shown = 0;
    new MutationObserver(() => (w.shown += document.querySelectorAll('.sheet-jumps .shows').length)).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
  const shown = () => page.evaluate(() => (window as unknown as { shown: number }).shown);
  const box = (await sheetOf(page).boundingBox())!;
  await page.mouse.move(box.x + 40, box.y + box.height - 40);
  await page.mouse.wheel(0, 200);
  await still(page);
  expect(await shown()).toBe(0);

  for (let i = 1; i <= 4; i++) await shit('reply', review, id, lines(`Reply ${i} on expires`));
  await expect(sheetOf(page)).toContainText('Reply 4 on expires, line 5.');
  // Read to its end, so it opens at its top again.
  await sheetOf(page).evaluate((s) => (s.scrollTop = s.scrollHeight));
  await still(page);
  await agentThread(review, 'Redis', 6);
  await openThread(page, () => sheetOf(page).getByRole('button', { name: 'Previous' }).tap());
  await expect(sheetOf(page)).toContainText('Reply 6 on Redis, line 5.');
  await still(page);
  await page.evaluate(() => ((window as unknown as { shown: number }).shown = 0));
  await scrollSheet(page, 500);
  await expect.poll(shown).toBeGreaterThan(0);
  const scrolled = await sheetTop(page);
  await sheetOf(page).getByRole('button', { name: 'Minimize' }).tap();
  await still(page);
  // Gone by themselves meanwhile.
  await expect(page.locator('.sheet-jumps .shows')).toHaveCount(0);
  await page.evaluate(() => ((window as unknown as { shown: number }).shown = 0));
  await sheetOf(page).getByRole('button', { name: 'Expand' }).tap();
  await still(page);
  expect(await sheetTop(page)).toBe(scrolled);
  expect(await shown()).toBe(0);
  await openThread(page, () => sheetOf(page).getByRole('button', { name: 'Next' }).tap());
  await still(page);
  expect(await sheetTop(page)).toBe(0);
  expect(await shown()).toBe(0);
});

test('a tap on the round buttons shows the first comment, and the reply box with the caret in it, without moving the doc', async ({ page }) => {
  await openSheet(page);
  const doc = await scrollY(page);
  await scrollSheet(page, 700);
  await replyBox(page).evaluate((b: HTMLElement) => b.focus({ preventScroll: true }));
  await toFirst(page).tap();
  await still(page);
  // As the reply is being written, whose keyboard stays open.
  await expect(replyBox(page)).toBeFocused();
  await replyBox(page).evaluate((b: HTMLElement) => b.blur());
  await expect(sheetOf(page).getByText('About expires')).toBeInViewport({ ratio: 1 });
  const [header, first] = [(await sheetOf(page).locator('.sheet-header').boundingBox())!, (await sheetOf(page).locator('li.comment').first().boundingBox())!];
  expect(first.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  await expect(toFirst(page)).toBeHidden();
  expect(await scrollY(page)).toBe(doc);

  await scrollSheet(page, 100);
  await toReply(page).tap();
  await expect(replyBox(page)).toBeFocused();
  await still(page);
  await expect(replyBox(page)).toBeInViewport({ ratio: 1 });
  await expect(toReply(page)).toBeHidden();
  await page.keyboard.type('On it');
  await expect(replyBox(page)).toHaveText('On it');
  expect(await scrollY(page)).toBe(doc);
});

test('with reduced motion the round buttons show and go without fading, and the sheet and the doc scroll at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openSheet(page);
  for (const button of await page.locator('.sheet-jumps button').all()) await expect(button).toHaveCSS('transition-duration', '0s');
  await scrollSheet(page, 700);
  // Every place the sheet and the doc are scrolled to on the way.
  await sheetOf(page).evaluate((s) => {
    const w = window as unknown as { sheet: number[]; doc: number[] };
    [w.sheet, w.doc] = [[], []];
    s.addEventListener('scroll', () => w.sheet.push(s.scrollTop));
    window.addEventListener('scroll', () => w.doc.push(window.scrollY));
  });
  const places = (of: 'sheet' | 'doc') => page.evaluate((of) => (window as unknown as Record<'sheet' | 'doc', number[]>)[of].length, of);
  await toFirst(page).tap();
  await still(page);
  await expect(sheetOf(page).getByText('About expires')).toBeInViewport({ ratio: 1 });
  expect(await places('sheet')).toBe(1);
  await toReply(page).tap();
  await still(page);
  await expect(replyBox(page)).toBeInViewport({ ratio: 1 });
  expect(await places('sheet')).toBe(2);
  expect(await places('doc')).toBe(0);
});
