import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page, type PlaywrightTestOptions, type PlaywrightWorkerArgs } from '@playwright/test';

import { shit } from './agent';
import { bundle } from './bundle';
import { openThread, wordAt } from './comments';
import { diagramReported, watchDiagrams } from './diagrams';
import { editParagraph, saveEdit, typeInField } from './edits';
import { agentThread, barBottom, cardOn, clickCard, filler, openReview, passageShows, pulses, scrollCard, spec, still } from './passages';
import { fromChip, openMore, versionChip } from './reviewBar';

// Going from the open thread to its passage and through its card on a desktop, where the card stays on screen.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, 'a phone’s thread is a sheet over the doc');
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const open = (page: Page, source?: string) => openReview(page, code, work, source);
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
// The box the open card scrolls in.
const scrollBox = (page: Page) => page.locator('.column-box.held');
const cardBar = (card: Locator) => card.locator('.card-bar');
const goButton = (card: Locator) => cardBar(card).getByRole('button', { name: 'Go to passage' });
// The bar's Reply, which goes to the reply box, and the box's own, which sends.
const replyButton = (card: Locator) => cardBar(card).getByRole('button', { name: 'Reply' });
const sendButton = (card: Locator) => card.locator('form').getByRole('button', { name: 'Reply', exact: true });
const replyBox = (card: Locator) => card.getByRole('textbox', { name: 'Reply' });
const firstMessage = (card: Locator) => card.getByRole('button', { name: 'First message' });

// Clicks a button of the bar where it is: a locator's click first scrolls the page to where a sticky element
// would be without sticking.
async function clickAt(page: Page, button: Locator) {
  const { x, y, width, height } = (await button.boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
}

const clickGo = (page: Page, card: Locator) => clickAt(page, goButton(card));

// A thread the agent opens on word, with replies, which make its card taller than the window with 6, and which
// it shows all of the first time it opens, as they're new. more goes on its first comment. Returns its id.
async function thread(page: Page, review: string, word: string, replies = 6, more = '') {
  const id = await agentThread(review, word, replies, more);
  await expect(cardOn(page, word)).toContainText(replies ? `Reply ${replies} on ${word}, line 1.` : `About ${word}`);
  return id;
}

async function openCard(page: Page, word: string) {
  const card = cardOn(page, word);
  await openThread(page, () => clickCard(page, word));
  await expect(card).toHaveClass(/\bactive\b/);
  // The page's scroll may start late on a loaded machine.
  await expect.poll(() => passageShows(page, word)).toBe(true);
  await still(page);
  return card;
}

// Scrolls the open card until its top is y from the window's.
async function cardTopAt(page: Page, card: Locator, y: number) {
  await scrollCard(page, (await card.boundingBox())!.y - y);
  await still(page);
  expect((await card.boundingBox())!.y).toBeCloseTo(y, 0);
}

// The first line of the card's comments under the card's bar, and how far down the window it is.
async function firstLine(page: Page, card: Locator) {
  const under = (await cardBar(card).boundingBox())!;
  const text = await card.evaluate((c, under) => [...c.querySelectorAll('.comment-text p')].find((p) => p.getBoundingClientRect().top >= under)!.textContent!, under.y + under.height);
  return { text, top: await topOf(card, text) };
}

const topOf = (card: Locator, text: string) => card.getByText(text, { exact: true }).evaluate((e) => e.getBoundingClientRect().top);

async function expectAt(card: Locator, line: { text: string; top: number }) {
  expect(Math.abs((await topOf(card, line.text)) - line.top)).toBeLessThanOrEqual(1.5);
}

// Scrolls the doc until word's passage is out of the window. Returns where it is then.
async function awayFromPassage(page: Page, word: string) {
  await page.evaluate(() => window.scrollTo({ top: 1500, behavior: 'instant' }));
  await still(page);
  if (await passageShows(page, word)) await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await still(page);
  expect(await passageShows(page, word)).toBe(false);
  return scrollY(page);
}

// Opens the thread on word, scrolls its card, which is taller than the window, until its top is cardTop from the
// window's and the doc until the passage is out of it, and goes to the passage with g.
async function backAtPassage(page: Page, word: string, cardTop = -500) {
  const card = await openCard(page, word);
  await cardTopAt(page, card, cardTop);
  await awayFromPassage(page, word);
  await page.keyboard.press('g');
  await expect.poll(() => passageShows(page, word)).toBe(true);
  await still(page);
  return card;
}

for (const way of ['the button', 'g'] as const) {
  test(`${way} brings the passage into view and pulses it, the lines read of a card taller than the window staying where they are, near the doc’s start and further down`, async ({ page }) => {
    const review = await open(page);
    for (const word of ['Redis', 'expires']) await thread(page, review, word);
    for (const [i, word] of ['Redis', 'expires'].entries()) {
      const card = await openCard(page, word);
      expect((await card.boundingBox())!.height).toBeGreaterThan(page.viewportSize()!.height * 1.5);
      await cardTopAt(page, card, -600);
      await awayFromPassage(page, word);
      const line = await firstLine(page, card);
      const entries = await page.evaluate(() => window.history.length);
      const url = page.url();
      if (way === 'g') await page.keyboard.press('g');
      else await clickGo(page, card);
      await expect.poll(() => passageShows(page, word)).toBe(true);
      await still(page);
      await expectAt(card, line);
      await expect.poll(() => pulses(page)).toBeGreaterThan(i);
      expect(await page.evaluate(() => window.history.length)).toBe(entries);
      expect(page.url()).toBe(url);
      // It covers the other thread's card.
      await page.keyboard.press('Escape');
    }
  });
}

test('the bar holds the thread’s number once and its buttons, which name their keys, and stays at the top of what shows of the card', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const card = await openCard(page, 'Redis');
  const bar = cardBar(card);
  const number = card.getByRole('img', { name: `Thread ${id}`, exact: true });
  await expect(number).toHaveCount(1);
  await expect(bar.getByRole('img', { name: `Thread ${id}`, exact: true })).toBeVisible();
  for (const [button, title, key] of [
    [goButton(card), 'Go to passage (g)', 'g'],
    [replyButton(card), 'Reply (r)', 'r'],
  ] as const) {
    await expect(button).toHaveText(title.slice(0, -4));
    await expect(button).toHaveAttribute('title', title);
    await expect(button).toHaveAttribute('aria-keyshortcuts', key);
  }
  // At rest, it starts the card, over none of its text.
  const [rest, top, first] = [(await bar.boundingBox())!, (await card.boundingBox())!.y, (await card.locator('li.comment').first().boundingBox())!];
  expect(rest.y + rest.height).toBeGreaterThan(top);
  expect(rest.y + rest.height).toBeLessThanOrEqual(first.y);

  await cardTopAt(page, card, -500);
  const under = await barBottom(page);
  const atTop = async (of: number) => {
    const { y, height } = (await bar.boundingBox())!;
    expect(y).toBeGreaterThanOrEqual(of - 0.5);
    expect(y + height).toBeLessThan(of + 60);
    await expect(goButton(card)).toBeInViewport({ ratio: 1 });
  };
  await atTop(under);
  await clickGo(page, card);
  await still(page);
  await atTop(under);
});

test('the bar covers none of the text of a card with a note of its passage, of a render problem or of an edit conflict', async ({ page, isMobile }) => {
  // Mermaid can't parse an arrow to nothing.
  const short = (first = 'We keep sessions in Redis for speed.', second = 'The cache expires after an hour.') =>
    ['# Plan', '', first, '', second, '', '```mermaid', 'graph TD', '  A-->', '```', ''].join('\n');
  await watchDiagrams(page);
  const review = await open(page, short());
  await diagramReported(page, 'failed');
  await thread(page, review, 'Redis', 0);
  // Opened, its bar starts the card, and what comes first in the card starts under the bar.
  const under = async (card: Locator, first: Locator) => {
    if (!/\bactive\b/.test((await card.getAttribute('class'))!)) await openThread(page, () => card.locator('li.comment').first().click());
    await expect(card).toHaveClass(/\bactive\b/);
    await still(page);
    await expect(card.getByRole('img', { name: /^Thread \d+$/ })).toHaveCount(1);
    const [bar, top, text] = [(await cardBar(card).boundingBox())!, (await card.boundingBox())!.y, (await first.boundingBox())!];
    expect(bar.y).toBeLessThanOrEqual(top);
    expect(bar.y + bar.height).toBeGreaterThan(top);
    expect(bar.y + bar.height).toBeLessThanOrEqual(text.y);
    await page.keyboard.press('Escape');
    await expect(card).not.toHaveClass(/\bactive\b/);
  };

  writeFileSync(path.join(work, 'plan.md'), short('We keep sessions in Valkey for speed.'));
  const noted = cardOn(page, 'Redis');
  await expect(noted.getByText(/^Changed since/)).toBeVisible();
  await under(noted, noted.getByText(/^Changed since/));

  await page.frameLocator('iframe.doc-frame').getByRole('button', { name: 'Send to agent' }).click();
  const problem = page.getByRole('article', { name: /^Render problem on/ });
  await expect(problem).toBeVisible();
  await under(problem, problem.getByText(/^Render problem ·/));

  // The owner's edit of a paragraph the agent changes meanwhile.
  const field = await editParagraph(page, 'cache expires', isMobile);
  await typeInField(field, 'The cache expires after a day.');
  writeFileSync(path.join(work, 'plan.md'), short('We keep sessions in Valkey for speed.', 'The cache expires after two hours.'));
  await expect(versionChip(page)).toContainText('v3');
  await saveEdit(page, isMobile);
  const conflict = page.getByRole('article', { name: /^Edit conflict on/ });
  // It opens by itself.
  await expect(conflict).toHaveClass(/\bactive\b/);
  await under(conflict, conflict.getByText('Edit conflict', { exact: true }));
});

test('an open card stays as the doc scrolls, scrolls inside itself to its first and last lines, and moves nothing in the doc past its ends', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const line = await firstLine(page, card);

  await page.mouse.move(200, 400);
  await page.mouse.wheel(0, 700);
  await expect.poll(() => scrollY(page)).toBeGreaterThan(500);
  await still(page);
  await expectAt(card, line);

  const doc = await scrollY(page);
  const box = (await scrollBox(page).boundingBox())!;
  // Beside the comments, which may scroll inside themselves.
  await page.mouse.move(box.x + 24, box.y + box.height / 2);
  const wheelTo = async (by: number, end: Locator) => {
    for (let i = 0; i < 8; i++) await page.mouse.wheel(0, by);
    await still(page);
    await expect(end).toBeInViewport({ ratio: 1 });
  };
  await wheelTo(600, sendButton(card));
  await wheelTo(-600, card.getByText('About Redis'));
  expect((await card.boundingBox())!.y).toBeGreaterThanOrEqual(await barBottom(page));
  expect(await scrollY(page)).toBe(doc);

});

// Opens the thread on expires with its card's top top from the window's, and takes the doc to its start. One with
// replies, long ones and then two short, read before, opens with the long ones folded, and is then unfolded, which
// makes it run past the window's bottom: it fits the window with 1, and doesn't with 6.
async function openAt(page: Page, review: string, replies: number, top: number) {
  const id = await thread(page, review, 'expires', replies);
  const card = cardOn(page, 'expires');
  if (replies > 0) {
    for (const text of ['Short.', 'Shorter.']) await shit('reply', review, id, text);
    await expect(card).toContainText('Shorter.');
  }
  // Over the window's bottom, it would take the click on the card.
  await page.locator('.toast').getByRole('button', { name: 'Dismiss' }).click();
  if (replies > 0) {
    await openCard(page, 'expires');
    await page.keyboard.press('Escape');
    await expect(card).not.toHaveClass(/\bactive\b/);
  }
  // The cards may still be sliding to their places.
  await expect(async () => {
    await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), (await card.boundingBox())!.y - top);
    await still(page);
    expect((await card.boundingBox())!.y).toBeCloseTo(top, 0);
  }).toPass();
  await openCard(page, 'expires');
  if (replies > 0) await card.getByRole('button', { name: /other repl/ }).click();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await still(page);
  expect((await card.boundingBox())!.y).toBeCloseTo(top, 0);
  return card;
}

// A thread the agent opened on word with the replies earlier, read and closed, and fresh come since.
async function threadRead(page: Page, review: string, word: string, earlier: string[], fresh: string[]) {
  const id = await thread(page, review, word, 0);
  const card = cardOn(page, word);
  const dismissToast = () => page.locator('.toast').getByRole('button', { name: 'Dismiss' }).click();
  for (const text of earlier) await shit('reply', review, id, text);
  await expect(card).toContainText(earlier.at(-1)!.split('\n')[0]);
  await dismissToast();
  await openCard(page, word);
  await page.keyboard.press('Escape');
  await expect(card).not.toHaveClass(/\bactive\b/);
  for (const text of fresh) await shit('reply', review, id, text);
  await expect(card).toContainText(fresh.at(-1)!.split('\n')[0]);
  await expect(card.locator('.new-count')).toHaveText(`${fresh.length}`);
  return card;
}

const five = (what: string) => Array.from({ length: 5 }, (_, i) => `${what}, line ${i + 1}.`).join('\n\n');
const divider = (card: Locator) => card.getByRole('button', { name: /other repl/ });

// Opens the thread on word with the Unread stepper.
async function stepToUnread(page: Page, card: Locator, word: string) {
  await openThread(page, () => page.getByRole('button', { name: 'Next unread' }).click());
  await expect(card).toHaveClass(/\bactive\b/);
  await expect.poll(() => passageShows(page, word)).toBe(true);
  await still(page);
}

async function clickPassage(page: Page, card: Locator, word: string) {
  const { x, y } = await wordAt(page, word);
  await openThread(page, () => page.mouse.click(x, y));
  await expect(card).toHaveClass(/\bactive\b/);
  await still(page);
}

// Shows the replies card hides: the message holding text stays where it is on screen, and the doc too.
async function showsHiddenKeeping(page: Page, card: Locator, text: string) {
  const line = { text, top: await topOf(card, text) };
  const doc = await scrollY(page);
  await expect(divider(card)).toBeInViewport({ ratio: 1 });
  await clickAt(page, divider(card));
  await expect(divider(card)).toHaveCount(0);
  await still(page);
  await expectAt(card, line);
  expect(await scrollY(page)).toBe(doc);
}

for (const [where, earlier] of [
  ['in the window', ['One.', 'Two.', 'Three.']],
  ['past the window’s top', ['One', 'Two', 'Three', 'Four', 'Five'].map(five).concat('Six.')],
] as const) {
  test(`the replies an open card hides show above the new reply the Unread stepper went to, which stays, the card’s top then ${where}`, async ({ page }) => {
    const review = await open(page);
    const card = await threadRead(page, review, 'expires', [...earlier], ['The new one.']);
    await stepToUnread(page, card, 'expires');
    // The first, and the one before the new one, with it.
    await expect(card.locator('li.comment')).toHaveCount(3);
    await expect(card.locator('li.comment').nth(1)).toContainText(earlier.at(-1)!);
    const [bar, before] = [await barBottom(page), (await card.boundingBox())!];
    await showsHiddenKeeping(page, card, 'The new one.');
    const { y } = (await card.boundingBox())!;
    expect(y).toBeLessThan(before.y - 20);
    if (where === 'in the window') return expect(y).toBeGreaterThan(bar);
    expect(y).toBeLessThan(0);
    // The rest is reached by scrolling the card.
    const doc = await scrollY(page);
    await overCard(page, card);
    await wheel(page, -5000);
    await expect(card.getByText('About expires')).toBeInViewport({ ratio: 1 });
    expect(await scrollY(page)).toBe(doc);
  });
}

test('the replies an open card hides show below its first message, which stays, opened from its passage, or once clicked after the Unread stepper', async ({ page }) => {
  const review = await open(page);
  const card = await threadRead(page, review, 'expires', [five('One'), five('Two'), 'Three.'], ['The new one.']);
  await stepToUnread(page, card, 'expires');
  await card.getByText('About expires').click();
  await showsHiddenKeeping(page, card, 'About expires');
  await page.keyboard.press('Escape');
  await expect(card).not.toHaveClass(/\bactive\b/);
  await still(page);

  const id = (await card.getAttribute('data-thread'))!.slice(1);
  await shit('reply', review, id, 'Newer still.');
  await expect(card).toContainText('Newer still.');
  await clickPassage(page, card, 'expires');
  await expect(replyBox(card)).toBeFocused();
  await showsHiddenKeeping(page, card, 'About expires');
});

test('the replies an open card hides show above the reply in view when its first message, which it was opened to read from, is scrolled out of view', async ({ page }) => {
  const review = await open(page);
  const card = await threadRead(page, review, 'Redis', [five('One'), five('Two'), five('Three')], [five('Four'), five('Five'), five('Six')]);
  await clickPassage(page, card, 'Redis');
  // Its bar over the first message, and the divider right under it.
  const bar = (await cardBar(card).boundingBox())!;
  await scrollCard(page, (await divider(card).boundingBox())!.y - (await barBottom(page)) - bar.height - 2);
  await still(page);
  const under = (await cardBar(card).boundingBox())!;
  const first = (await card.locator('li.comment').first().boundingBox())!;
  expect(first.y + first.height).toBeLessThanOrEqual(under.y + under.height);
  await showsHiddenKeeping(page, card, 'Three, line 1.');
});

// Puts the mouse over the card, beside its comments, which may scroll inside themselves.
async function overCard(page: Page, card: Locator) {
  const { x, y, height } = (await card.boundingBox())!;
  const [top, bottom] = [Math.max(y, await barBottom(page)), Math.min(y + height, page.viewportSize()!.height)];
  await page.mouse.move(x + 6, (top + bottom) / 2);
}

// Wheels what is under the mouse, and waits until everything rests.
async function wheel(page: Page, by: number) {
  await page.mouse.wheel(0, by);
  await still(page);
}

test('an open card with more below the window rises as it is scrolled, up to the window’s whole height, shows its end at the last, and comes back down to where it was, the doc staying', async ({ page }) => {
  const review = await open(page);
  const card = await openAt(page, review, 6, 250);
  const [doc, bar, { height }] = [await scrollY(page), await barBottom(page), page.viewportSize()!];
  const box = async () => (await card.boundingBox())!;
  await overCard(page, card);
  await wheel(page, 100);
  expect((await box()).y).toBeCloseTo(150, 0);
  await wheel(page, 300);
  // Its bar draws its top edge at the window's top, and its text goes on to the bottom.
  expect((await box()).y).toBeLessThan(bar);
  expect((await cardBar(card).boundingBox())!.y).toBeCloseTo(bar, 0);
  expect((await box()).y + (await box()).height).toBeGreaterThan(height);
  await wheel(page, 5000);
  await expect(sendButton(card)).toBeInViewport({ ratio: 1 });
  // Past its end.
  await wheel(page, 500);
  expect(await scrollY(page)).toBe(doc);
  await wheel(page, -5000);
  await wheel(page, -500);
  expect((await box()).y).toBeCloseTo(250, 0);
  expect(await scrollY(page)).toBe(doc);

  // From the keyboard, on the card and on a button of its bar.
  for (const focused of [card, goButton(card)]) {
    await focused.focus();
    const from = (await box()).y;
    await page.keyboard.press('PageDown');
    await expect.poll(async () => (await box()).y).toBeLessThan(from - 100);
    await still(page);
    for (let i = 0; i < 12; i++) await page.keyboard.press('PageDown');
    await still(page);
    await expect(sendButton(card)).toBeInViewport({ ratio: 1 });
    expect(await scrollY(page)).toBe(doc);
    await overCard(page, card);
    await wheel(page, -5000);
  }
});

test('an open card that fits the window stays where it rose to, showing whole, and then the wheel and PageDown on it scroll the doc', async ({ page }) => {
  const review = await open(page);
  const card = await openAt(page, review, 1, 250);
  const { height } = page.viewportSize()!;
  const at = async () => (await card.boundingBox())!.y;
  expect(250 + (await card.boundingBox())!.height).toBeGreaterThan(height);
  const doc = await scrollY(page);
  await overCard(page, card);
  // Part of the way too.
  await wheel(page, 20);
  await wheel(page, -20);
  expect(await at()).toBeCloseTo(230, 0);
  await wheel(page, 1000);
  const rose = await at();
  expect(rose).toBeLessThan(240);
  expect(rose + (await card.boundingBox())!.height).toBeLessThanOrEqual(height);
  expect(await scrollY(page)).toBe(doc);

  await overCard(page, card);
  await wheel(page, 300);
  expect(await scrollY(page)).toBeCloseTo(doc + 300, 0);
  await wheel(page, -100);
  expect(await scrollY(page)).toBeCloseTo(doc + 200, 0);
  expect(await at()).toBeCloseTo(rose, 0);
  for (const focused of [card, goButton(card)]) {
    const from = await scrollY(page);
    await focused.focus();
    await page.keyboard.press('PageDown');
    await expect.poll(() => scrollY(page)).toBeGreaterThan(from + 300);
    await still(page);
    expect(await at()).toBeCloseTo(rose, 0);
  }
});

for (const [where, top, word] of [
  ['above', 470, 'Redis'],
  ['below', 60, 'Filler paragraph 10.'],
] as const) {
  test(`a card and a circle ${where} an open card take clicks, hover and the wheel`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const review = await open(page);
    for (let i = 0; i < 5; i++) await agentThread(review, word, 0);
    const card = await openAt(page, review, 0, top);
    const [marker, other] = [page.locator('.threads-column .marker'), page.locator('.column-box:not(.folded) article:not(.active)')];
    await expect(marker).toHaveCount(1);
    const mine = (await card.boundingBox())!;
    // Those with some of them clear of the open card, in the window.
    const clear = async (of: Locator) => {
      const [from, to] = where === 'above' ? [await barBottom(page), mine.y] : [mine.y + mine.height, page.viewportSize()!.height];
      const boxes = await Promise.all((await of.all()).map(async (l) => (await l.boundingBox())!));
      return boxes.find((b) => b.y > from && b.y + Math.min(b.height, 60) < to)!;
    };
    const [circle, theirs] = [await clear(marker), await clear(other)];

    for (const b of [circle, theirs]) {
      await page.mouse.move(b.x + 10, b.y + 10);
      const doc = await scrollY(page);
      await wheel(page, 60);
      expect(await scrollY(page)).toBeCloseTo(doc + 60, 0);
      await wheel(page, -60);
      expect((await card.boundingBox())!.y).toBeCloseTo(top, 0);
    }
    await page.mouse.move(circle.x + 10, circle.y + 10);
    await expect(page.locator('.circle-preview').getByRole('button', { name: `About ${word}` }).first()).toBeVisible();
    await page.mouse.click(theirs.x + 40, theirs.y + 40);
    await expect(card).not.toHaveClass(/\bactive\b/);
    await expect(page.locator('article.active')).toHaveCount(1);
  });
}

// Runs check on a page of a browser that shows scrollbars, which Playwright hides otherwise.
async function withScrollbars({ playwright, baseURL }: Pick<PlaywrightWorkerArgs & PlaywrightTestOptions, 'playwright' | 'baseURL'>, check: (page: Page) => Promise<void>) {
  const browser = await playwright.chromium.launch({ channel: 'chrome', ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    await check(await browser.newPage({ baseURL, viewport: { width: 1280, height: 720 } }));
  } finally {
    await browser.close();
  }
}

test('an open card taller than the window has no scrollbar beside it and scrolls by the wheel, and the wheel in the gap beside it scrolls the doc', ({ playwright, baseURL }) =>
  withScrollbars({ playwright, baseURL }, async (page) => {
    const review = await open(page);
    const card = await openAt(page, review, 6, 250);
    // The page's own shows, so the browser does draw them.
    expect(await page.evaluate(() => window.innerWidth - document.documentElement.clientWidth)).toBeGreaterThan(0);
    expect(await scrollBox(page).evaluate((b: HTMLElement) => ({ more: b.scrollHeight > b.clientHeight, bar: b.offsetWidth - b.clientWidth }))).toEqual({ more: true, bar: 0 });
    const doc = await scrollY(page);
    await overCard(page, card);
    await wheel(page, 400);
    const top = (await card.boundingBox())!.y;
    expect(top).toBeCloseTo(-150, 0);
    expect(await scrollY(page)).toBe(doc);

    const box = (await scrollBox(page).boundingBox())!;
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2);
    await wheel(page, 300);
    expect(await scrollY(page)).toBeCloseTo(doc + 300, 0);
    expect((await card.boundingBox())!.y).toBeCloseTo(top, 0);
  }));

test('an open card near the window’s bottom rises as a reply is typed, its caret staying in view, and shows whole a comment sent or the agent’s, the doc staying', async ({ page }) => {
  const review = await open(page);
  const card = await openAt(page, review, 0, 470);
  const { height } = page.viewportSize()!;
  const id = (await card.getAttribute('data-thread'))!.slice(1);
  const doc = await scrollY(page);
  const reply = replyBox(card);
  await reply.click();
  for (let i = 1; i <= 12; i++) {
    await page.keyboard.type(`Typed ${i}`);
    // The caret is a little shorter than its line.
    await expect(reply.getByText(`Typed ${i}`)).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press('Shift+Enter');
  }
  await still(page);
  expect((await card.boundingBox())!.y).toBeLessThan(400);
  await page.keyboard.press('Control+Enter');
  await expect(card.locator('li.comment').last()).toContainText('Typed 12');
  await expect(card.locator('li.comment').last()).toBeInViewport({ ratio: 1 });
  await still(page);

  for (const text of ['One more thing.', 'And another.', 'The last.']) {
    const before = (await card.boundingBox())!;
    await shit('reply', review, id, text);
    await expect(card.getByText(text)).toBeInViewport({ ratio: 1 });
    await still(page);
    await expect(card.getByText(text)).toBeInViewport({ ratio: 1 });
    // The least that shows it, up to the reply box: none while the card has room below it.
    const now = (await card.boundingBox())!;
    if (before.y + now.height <= height) expect(now.y).toBeCloseTo(before.y, 0);
    else expect(now.y + now.height).toBeGreaterThan(height - 14);
  }
  expect(await scrollY(page)).toBe(doc);
});

test('going to the passage and closing a card keep the reply being written, its caret and undo, closing leaves the doc where it is, and its Reply and Resolve work', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await openCard(page, 'Redis');
  const reply = card.getByRole('textbox', { name: 'Reply' });
  await reply.click();
  await page.keyboard.type('Fast enogh');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await awayFromPassage(page, 'Redis');
  await clickGo(page, card);
  await expect.poll(() => passageShows(page, 'Redis')).toBe(true);
  await still(page);
  await expect(reply).toBeFocused();
  await page.keyboard.type('u');
  await expect(reply).toHaveText('Fast enough');
  await page.keyboard.press('Control+z');
  await expect(reply).not.toHaveText('Fast enough');

  await reply.press('End');
  const doc = await scrollY(page);
  await card.getByRole('button', { name: 'Close' }).click();
  await expect(card).not.toHaveClass(/\bactive\b/);
  await expect(scrollBox(page)).toHaveCount(0);
  await still(page);
  expect(await scrollY(page)).toBe(doc);

  await openCard(page, 'Redis');
  await expect(reply).toHaveText(/^Fast en/);
  await reply.focus();
  await page.keyboard.type('!');
  await expect(reply).toHaveText(/!$/);
  // Past what was typed since, to what was typed before it closed.
  for (let i = 0; i < 5; i++) await page.keyboard.press('Control+z');
  await expect(reply).toHaveText('');

  await reply.fill('Right.');
  await sendButton(card).click();
  await expect.poll(() => shit('threads', review)).toContain('Right.');
  await card.getByRole('button', { name: 'Resolve' }).click();
  await expect(card).toHaveCount(0);
  await expect(scrollBox(page)).toHaveCount(0);
});

test('opening another thread goes to that one’s passage, its card level with it', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  await thread(page, review, 'expires', 0);
  const card = await backAtPassage(page, 'Redis');
  await page.keyboard.press('j');
  await expect(cardOn(page, 'expires')).toHaveClass(/\bactive\b/);
  await expect(card).not.toHaveClass(/\bactive\b/);
  await expect.poll(() => passageShows(page, 'expires')).toBe(true);
  await still(page);
  const [passage, box] = [await wordAt(page, 'expires'), (await cardOn(page, 'expires').boundingBox())!];
  expect(Math.abs(passage.top - box.y)).toBeLessThan(24);
});

test('an open card is where it was once the list or the versions took the column’s place and left it', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  writeFileSync(path.join(work, 'plan.md'), spec.replace('for speed', 'for more speed'));
  await expect(page.locator('button.version-chip')).toHaveClass(/\bnew\b/);
  const card = await backAtPassage(page, 'Redis');
  // Scrolled inside since.
  await scrollBox(page).evaluate((b) => (b.scrollTop -= 150));
  await still(page);
  const line = await firstLine(page, card);
  const before = (await card.boundingBox())!;
  for (const cover of ['All threads', 'Versions']) {
    if (cover === 'Versions') await fromChip(page, 'All versions', false);
    else await page.getByRole('button', { name: /^Threads \(/ }).click();
    await expect(page.getByRole('complementary', { name: cover })).toBeVisible();
    await expect(card).toBeHidden();
    // Under either, g does nothing.
    const doc = await scrollY(page);
    await page.keyboard.press('g');
    expect(await scrollY(page)).toBe(doc);
    await page.keyboard.press('Escape');
    await expect(card).toBeVisible();
    await still(page);
    await expectAt(card, line);
    expect(await card.boundingBox()).toEqual(before);
  }
});

test('an open card that rose is back where it was after the versions, with its reply’s text, caret and undo, and after the list, with its text', async ({ page }) => {
  const review = await open(page);
  const card = await openAt(page, review, 1, 250);
  const reply = replyBox(card);
  await reply.click();
  await page.keyboard.type('Fast enogh');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await overCard(page, card);
  await wheel(page, 1000);
  const before = (await card.boundingBox())!;
  expect(before.y).toBeLessThan(240);

  await fromChip(page, 'All versions', false);
  await expect(page.getByRole('complementary', { name: 'Versions' })).toBeVisible();
  await expect(card).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(card).toBeVisible();
  await still(page);
  expect(await card.boundingBox()).toEqual(before);
  await reply.focus();
  await page.keyboard.type('u');
  await expect(reply).toHaveText('Fast enough');
  await page.keyboard.press('Control+z');
  await expect(reply).toHaveText('Fast enogh');

  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await expect(page.getByRole('complementary', { name: 'All threads' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toBeVisible();
  await still(page);
  expect(await card.boundingBox()).toEqual(before);
  await expect(reply).toHaveText('Fast enogh');
});

for (const [where, under] of [
  ['at the window’s top', 14],
  ['in its middle', 250],
] as const) {
  test(`an open card with nothing to scroll, ${where}, keeps its lines at their height as a note comes above them, a notice covers the window’s top, and both go`, async ({ page }) => {
    const review = await open(page);
    const bar = await barBottom(page);
    const card = await openAt(page, review, 0, bar + under);
    const doc = await scrollY(page);
    const line = { text: 'About expires', top: await topOf(card, 'About expires') };
    const note = card.getByText(/^Changed since/);
    writeFileSync(path.join(work, 'plan.md'), spec.replace('expires', 'lapses'));
    await expect(note).toHaveCount(1);
    await still(page);
    await expectAt(card, line);
    writeFileSync(path.join(work, 'plan.md'), spec);
    await expect(note).toHaveCount(0);
    await still(page);
    await expectAt(card, line);

    await page.frameLocator('iframe.doc-frame').getByRole('link', { name: 'Notes' }).click();
    await expect.poll(() => barBottom(page)).toBeGreaterThan(bar + 20);
    await still(page);
    await expectAt(card, line);
    await page.getByRole('banner').getByRole('button', { name: 'Details' }).click();
    await page.getByRole('banner').getByRole('button', { name: 'Dismiss' }).click();
    await expect.poll(() => barBottom(page)).toBe(bar);
    await still(page);
    await expectAt(card, line);
    expect(await scrollY(page)).toBe(doc);
  });
}

test('an open card scrolled to its end that gets shorter keeps its lines at their height, and what it leaves empty goes as it is scrolled back', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  await scrollBox(page).evaluate((b) => (b.scrollTop = b.scrollHeight));
  await still(page);
  const [line, before] = [await firstLine(page, card), (await card.boundingBox())!];
  await shit('resolve', review, id);
  await expect(replyBox(card)).toHaveCount(0);
  await still(page);
  await expectAt(card, line);
  const after = (await card.boundingBox())!;
  const { height } = page.viewportSize()!;
  expect(after.height).toBeLessThan(before.height - 40);
  expect(after.y + after.height).toBeLessThan(height - 40);

  await overCard(page, card);
  await wheel(page, 300);
  await expectAt(card, line);
  await wheel(page, -300);
  await wheel(page, 2000);
  const end = (await card.boundingBox())!;
  expect(Math.abs(end.y + end.height - (height - 12))).toBeLessThan(2);
});

test('an open card scrolled to its end keeps its lines at their height as typed lines are deleted, without First message', async ({ page }) => {
  const review = await open(page);
  const card = await openAt(page, review, 6, 250);
  await replyBox(card).click();
  for (let i = 1; i <= 8; i++) {
    await page.keyboard.type('a');
    await page.keyboard.press('Shift+Enter');
  }
  await overCard(page, card);
  await wheel(page, 5000);
  const [line, pill, { height }] = [await firstLine(page, card), await countFirstMessage(card), (await card.boundingBox())!];
  for (let i = 1; i <= 12; i++) {
    await page.keyboard.press('Backspace');
    await still(page);
    await expectAt(card, line);
  }
  expect((await card.boundingBox())!.height).toBeLessThan(height - 100);
  await expect(pill).toHaveAttribute('data-showings', '0');
});

test('a link to a comment of the open thread, and a tap on a new reply’s button, scroll the card and not the doc, and a click on its passage its reply box', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const comments = [...(await shit('threads', review)).matchAll(/[Cc]omment (\d+)/g)].map((m) => m[1]);
  await shit('reply', review, id, `See [the third](shit:comment/${comments[3]}).`);
  const card = await backAtPassage(page, 'Redis');
  const passageAt = await scrollY(page);

  await page.frameLocator('iframe.doc-frame').getByText('Redis').click({ position: { x: 180, y: 10 } });
  await expect(card.getByRole('textbox', { name: 'Reply' })).toBeFocused();
  await expect(card.getByRole('textbox', { name: 'Reply' })).toBeInViewport({ ratio: 1 });
  await still(page);
  expect(await scrollY(page)).toBe(passageAt);

  const doc = await awayFromPassage(page, 'Redis');
  await card.getByRole('link', { name: 'the third' }).click();
  await expect(card.getByText('Reply 3 on Redis, line 1.')).toBeInViewport();
  await still(page);
  expect(await scrollY(page)).toBe(doc);
  // Under the card's bar, not behind it.
  const [bar, third] = [(await cardBar(card).boundingBox())!, (await card.locator('li.comment', { hasText: 'Reply 3 on Redis, line 1.' }).boundingBox())!];
  expect(third.y).toBeGreaterThanOrEqual(bar.y + bar.height - 0.5);

  await shit('reply', review, id, 'One more thing.');
  await card.getByRole('button', { name: 'New reply' }).click();
  await expect(card.getByText('One more thing.')).toBeInViewport({ ratio: 1 });
  await still(page);
  await expect(scrollBox(page)).toBeVisible();
  expect(await scrollY(page)).toBe(doc);
});

test('a new reply in the open thread shows though it comes above all that showed of the card, a long reply being typed', async ({ page }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 420 });
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const doc = await scrollY(page);
  const reply = card.getByRole('textbox', { name: 'Reply' });
  await reply.click();
  for (let i = 1; i <= 20; i++) {
    await page.keyboard.type(`Typed ${i}`);
    await page.keyboard.press('Shift+Enter');
  }
  await scrollBox(page).evaluate((b) => (b.scrollTop = b.scrollHeight));
  await still(page);
  await expect(card.locator('li.comment').last()).not.toBeInViewport();

  await shit('reply', review, id, 'One more thing.');
  await expect(card.getByText('One more thing.')).toHaveCount(1);
  await still(page);
  await expect(card.getByText('One more thing.')).toBeInViewport({ ratio: 1 });
  expect(await scrollY(page)).toBe(doc);
});

test('a toast’s new reply in the open thread, come while the list covered it, shows in the card without moving the doc', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const doc = await awayFromPassage(page, 'Redis');
  const toast = page.locator('.toast');
  if (await toast.count()) await toast.getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast).toHaveCount(0);

  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await expect(card).toBeHidden();
  await shit('reply', review, id, 'One more thing.');
  await toast.getByText('answered a thread').click();
  await expect(card.getByText('One more thing.')).toBeInViewport({ ratio: 1 });
  await still(page);
  await expect(scrollBox(page)).toBeVisible();
  expect(await scrollY(page)).toBe(doc);
});

// Counts in the button's data-showings, from here on, the times First message comes up: it goes by itself a
// moment later, so a look then misses it.
async function countFirstMessage(card: Locator) {
  const pill = card.locator('.first-message');
  await pill.evaluate((e: HTMLElement) => {
    e.dataset.showings = '0';
    new MutationObserver(() => e.classList.contains('shows') && (e.dataset.showings = `${Number(e.dataset.showings) + 1}`)).observe(e, { attributeFilter: ['class'] });
  });
  return pill;
}

test('the agent editing the passage of the open thread, and putting it back, leaves the lines read where they are and doesn’t bring First message', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const [note, pill] = [card.getByText(/^Changed since/), await countFirstMessage(card)];
  const scrolled = () => scrollBox(page).evaluate((b) => b.scrollTop);
  // Writes the doc, which brings the passage's note or takes it. Returns how far the box scrolled to keep the
  // lines read.
  const write = async (source: string, notes: number) => {
    const [line, from] = [await firstLine(page, card), await scrolled()];
    writeFileSync(path.join(work, 'plan.md'), source);
    await expect(note).toHaveCount(notes);
    await still(page);
    await expectAt(card, line);
    return (await scrolled()) - from;
  };
  const edited = spec.replace('Redis', 'Valkey');
  expect(await write(edited, 1)).toBeGreaterThan(0);
  expect(await write(spec, 0)).toBeLessThan(0);

  // At its end, where a card that gets shorter is scrolled back by the browser.
  await write(edited, 1);
  await scrollBox(page).evaluate((b) => (b.scrollTop = b.scrollHeight));
  await still(page);
  expect(await write(spec, 0)).toBeLessThan(0);
  await expect(pill).toHaveAttribute('data-showings', '0');
  // The owner's own scroll up from there brings it.
  await wheelCard(page, card, -40);
  await expect(pill).toHaveAttribute('data-showings', '1');
});

test('a passage in view only pulses', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'expires', 0);
  const card = await openCard(page, 'expires');
  const [doc, at, before] = [await scrollY(page), (await card.boundingBox())!.y, await pulses(page)];
  await clickGo(page, card);
  await expect.poll(() => pulses(page)).toBeGreaterThan(before);
  await still(page);
  expect(await scrollY(page)).toBe(doc);
  expect((await card.boundingBox())!.y).toBe(at);
});

test('g works from the doc, types in a text field, and does nothing with a modifier or with no thread open', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const away = async () => {
    await page.evaluate(() => window.scrollTo({ top: 900, behavior: 'instant' }));
    await still(page);
  };
  const stays = async (press: () => Promise<void>) => {
    const doc = await scrollY(page);
    await press();
    await still(page);
    expect(await scrollY(page)).toBe(doc);
  };
  await away();
  await stays(() => page.keyboard.press('g'));

  const card = await openCard(page, 'Redis');
  await away();
  for (const key of ['Shift+G', 'Alt+g', 'Control+g', 'Meta+g']) await stays(() => page.keyboard.press(key));
  const reply = card.getByRole('textbox', { name: 'Reply' });
  await reply.focus();
  await stays(() => page.keyboard.press('g'));
  await expect(reply).toHaveText('g');

  await page.locator('iframe.doc-frame').focus();
  expect(await passageShows(page, 'Redis')).toBe(false);
  await page.keyboard.press('g');
  await expect.poll(() => passageShows(page, 'Redis')).toBe(true);
});

for (const way of ['Reply', 'r'] as const) {
  test(`${way} puts the caret in the reply box and shows it without moving the doc`, async ({ page }) => {
    const review = await open(page);
    await thread(page, review, 'Redis');
    const card = await openCard(page, 'Redis');
    const reply = replyBox(card);
    const toReply = async () => {
      await expect(reply).not.toBeInViewport();
      const doc = await scrollY(page);
      if (way === 'r') await page.keyboard.press('r');
      else await clickAt(page, replyButton(card));
      await expect(reply).toBeFocused();
      await expect(reply).toBeInViewport({ ratio: 1 });
      await still(page);
      expect(await scrollY(page)).toBe(doc);
      // The key isn't typed in the box it opens.
      await expect(reply).toHaveText('');
    };
    await cardTopAt(page, card, -300);
    await toReply();

    await reply.blur();
    await scrollBox(page).evaluate((b) => (b.scrollTop = 0));
    await still(page);
    await toReply();
  });
}

test('the bar has Reply only on a card taller than the window; r works on a short card and a detached one, from the doc too, types in a field, and does nothing with a modifier, under the list or on a resolved thread', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  await thread(page, review, 'expires', 0);
  const tall = await openCard(page, 'Redis');
  await expect(replyButton(tall)).toBeVisible();
  const nothing = async (press: () => Promise<void>) => {
    await press();
    await still(page);
    await expect(replyBox(tall)).not.toBeFocused();
  };
  for (const key of ['Shift+R', 'Alt+r', 'Meta+r']) await nothing(() => page.keyboard.press(key));
  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await expect(page.getByRole('complementary', { name: 'All threads' })).toBeVisible();
  await page.keyboard.press('r');
  await nothing(() => page.keyboard.press('Escape'));
  // The column comes back with the card open, and its bar with Reply.
  await expect(replyButton(tall)).toBeVisible();

  await page.locator('iframe.doc-frame').focus();
  await page.keyboard.press('r');
  await expect(replyBox(tall)).toBeFocused();
  await expect(replyBox(tall)).toHaveText('');
  await page.keyboard.press('r');
  await expect(replyBox(tall)).toHaveText('r');
  await page.keyboard.press('Backspace');
  await replyBox(tall).blur();

  // The agent resolves the open thread, which then takes no reply.
  await shit('resolve', review, id);
  await expect(tall).toHaveClass(/\bresolved\b/);
  await expect(replyBox(tall)).toHaveCount(0);
  // Still taller than the window, where a thread that takes replies has the button.
  expect((await tall.boundingBox())!.height).toBeGreaterThan(page.viewportSize()!.height);
  await expect(goButton(tall)).toBeVisible();
  await expect(replyButton(tall)).toHaveCount(0);
  const [at, scrolled] = [await scrollY(page), await scrollBox(page).evaluate((b) => b.scrollTop)];
  await page.keyboard.press('r');
  await still(page);
  expect([await scrollY(page), await scrollBox(page).evaluate((b) => b.scrollTop)]).toEqual([at, scrolled]);

  // The open card covers the other thread's.
  await page.keyboard.press('Escape');
  await expect(scrollBox(page)).toHaveCount(0);

  // A short card's reply box shows with it, so nothing scrolls.
  const short = await openCard(page, 'expires');
  await expect(goButton(short)).toBeVisible();
  await expect(replyButton(short)).toHaveCount(0);
  const doc = await scrollY(page);
  await page.keyboard.press('r');
  await expect(replyBox(short)).toBeFocused();
  await still(page);
  expect(await scrollY(page)).toBe(doc);
  await replyBox(short).blur();

  // The agent removes the open thread's passage.
  writeFileSync(path.join(work, 'plan.md'), spec.replace('The cache expires after an hour.\n\n', ''));
  await expect(short).toContainText('Text removed since');
  await page.keyboard.press('r');
  await expect(replyBox(short)).toBeFocused();
});

// Wheels the card under the mouse, up or down, as the owner scrolls it, and waits for the end of that scroll.
async function wheelCard(page: Page, card: Locator, by: number) {
  const bar = (await cardBar(card).boundingBox())!;
  // Beside the comments, which may scroll inside themselves.
  await page.mouse.move(bar.x + 8, bar.y + bar.height + 200);
  const ended = page.evaluate(() => new Promise<void>((done) => document.querySelector('.column-box.held')!.addEventListener('scrollend', () => done(), { once: true })));
  await page.mouse.wheel(0, by);
  await ended;
}

// Whether First message shows once a fade it is in ends: fading out, it is visible still.
const showsPastFade = (card: Locator) =>
  card.locator('.first-message').evaluate(async (pill) => {
    await Promise.all(pill.getAnimations().map((fade) => fade.finished.catch(() => undefined)));
    return getComputedStyle(pill).visibility === 'visible';
  });

test('First message comes up as the owner scrolls up the open card, goes once they stop, scroll down or get near the first comment, and shows that comment without moving the doc', async ({ page }) => {
  await page.clock.install();
  const review = await open(page);
  await thread(page, review, 'Redis');
  // With room to scroll it down too.
  const card = await openCard(page, 'Redis');
  await cardTopAt(page, card, -300);
  const first = firstMessage(card);
  await expect(first).toBeHidden();
  // From here the page's clock moves only as the test moves it, so First message goes when the test says.
  await page.clock.pauseAt(Date.now() + 1000);
  const wheel = (by: number) => wheelCard(page, card, by);

  // Scrolling down doesn't bring it, scrolling up does, and scrolling down again takes it at once.
  await wheel(100);
  await expect(first).toBeHidden();
  await wheel(-60);
  await expect(first).toBeVisible();
  const [pill, bar] = [(await first.boundingBox())!, (await cardBar(card).boundingBox())!];
  expect(pill.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  expect(pill.y).toBeLessThan(bar.y + bar.height + 20);
  expect(Math.abs(pill.x + pill.width / 2 - (bar.x + bar.width / 2))).toBeLessThan(2);
  await wheel(40);
  await expect(first).toBeHidden();

  // It goes a moment after the scrolling stops, but not while the mouse or the focus is on it.
  await wheel(-60);
  await expect(first).toBeVisible();
  await page.clock.fastForward(3000);
  await expect(first).toBeHidden();
  await wheel(-60);
  // Where it is, as clickAt does.
  const over = (await first.boundingBox())!;
  await page.mouse.move(over.x + over.width / 2, over.y + over.height / 2);
  await page.clock.fastForward(3000);
  expect(await showsPastFade(card)).toBe(true);
  await first.focus();
  // Onto the review bar: a mouse the test moves into the doc's frame, a process of its own, leaves nothing
  // in the page.
  await page.mouse.move(600, 20);
  await page.clock.fastForward(3000);
  expect(await showsPastFade(card)).toBe(true);
  await first.blur();
  await page.clock.fastForward(3000);
  await expect(first).toBeHidden();

  // It shows the first comment, the doc staying where it is, and goes.
  await wheel(-60);
  const doc = await scrollY(page);
  await clickAt(page, first);
  await expect(card.getByText('About Redis')).toBeInViewport({ ratio: 1 });
  await expect.poll(() => scrollBox(page).evaluate((b) => b.scrollTop)).toBe(0);
  await expect(first).toBeHidden();
  expect(await scrollY(page)).toBe(doc);
  // Near the first comment, scrolling up brings nothing.
  await wheel(100);
  await wheel(-40);
  await expect(first).toBeHidden();
});

test('a scroll the page makes up a card, to a comment a link names, doesn’t bring First message', async ({ page }) => {
  const review = await open(page);
  const id = await thread(page, review, 'Redis');
  const comments = [...(await shit('threads', review)).matchAll(/[Cc]omment (\d+)/g)].map((m) => m[1]);
  await shit('reply', review, id, `See [the second](shit:comment/${comments[2]}).`);
  const card = await backAtPassage(page, 'Redis');
  await scrollBox(page).evaluate((b) => (b.scrollTop = b.scrollHeight));
  await still(page);
  const up = scrollBox(page).evaluate((b) => new Promise<number>((done) => b.addEventListener('scrollend', () => done(b.scrollTop), { once: true })));
  const from = await scrollBox(page).evaluate((b) => b.scrollTop);
  await card.getByRole('link', { name: 'the second' }).click();
  expect(await up).toBeLessThan(from - 200);
  // Looked at once, as the scroll ends: brought up, it would go by itself a moment later.
  expect(await firstMessage(card).isVisible()).toBe(false);
  await expect(card.getByText('Reply 2 on Redis, line 1.')).toBeInViewport();
  // Not for being near the first comment: the owner's own scroll up from here brings it.
  await wheelCard(page, card, -40);
  await expect(firstMessage(card)).toBeVisible();
});

test('the page’s scroll to keep the place, as the doc gets shorter, doesn’t move the open card nor bring First message', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await openCard(page, 'Redis');
  await cardTopAt(page, card, -600);
  await awayFromPassage(page, 'Redis');
  const [pill, from, line] = [await countFirstMessage(card), await scrollY(page), await firstLine(page, card)];
  writeFileSync(path.join(work, 'plan.md'), spec.replace(`${filler(0, 12).join('\n')}\n`, ''));
  await expect.poll(() => scrollY(page)).toBeLessThan(from - 200);
  await still(page);
  await expectAt(card, line);
  await expect(pill).toHaveAttribute('data-showings', '0');
  // Not for being near the first comment: the owner's own scroll up from here brings it.
  await wheelCard(page, card, -40);
  await expect(pill).toHaveAttribute('data-showings', '1');
});

test('with reduced motion, First message shows and goes without moving or fading, and the card goes to its first comment at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis', -600);
  const first = firstMessage(card);
  const drawn = () => card.locator('.first-message').evaluate((e) => [getComputedStyle(e).transitionDuration, getComputedStyle(e).translate]);
  const hidden = await drawn();
  expect(hidden[0]).toBe('0s');
  await wheelCard(page, card, -100);
  await expect(first).toBeVisible();
  expect(await drawn()).toEqual(hidden);
  // Every place the card is scrolled to on the way.
  await scrollBox(page).evaluate((b) => {
    const w = window as unknown as { tops: number[] };
    w.tops = [];
    b.addEventListener('scroll', () => w.tops.push(b.scrollTop));
  });
  await clickAt(page, first);
  await expect(card.getByText('About Redis')).toBeInViewport({ ratio: 1 });
  await still(page);
  expect(await page.evaluate(() => (window as unknown as { tops: number[] }).tops)).toEqual([0]);
});

test('with reduced motion, the doc goes to the passage at once, without a pulse, and the card stays all the same', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await openCard(page, 'Redis');
  await cardTopAt(page, card, -500);
  await awayFromPassage(page, 'Redis');
  const line = await firstLine(page, card);
  // Every place the page is scrolled to on the way.
  await page.evaluate(() => {
    const w = window as unknown as { ys: number[] };
    w.ys = [];
    window.addEventListener('scroll', () => w.ys.push(window.scrollY));
  });
  await page.keyboard.press('g');
  await expect.poll(() => passageShows(page, 'Redis')).toBe(true);
  await still(page);
  expect(await page.evaluate(() => (window as unknown as { ys: number[] }).ys.length)).toBe(1);
  await expectAt(card, line);
  expect(await pulses(page)).toBe(0);
});

test('a notice over the open card’s top takes its first lines, the others staying where they are, and gives them back as it goes', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const bar = await barBottom(page);
  const first = await firstLine(page, card);
  const lower = card.getByText('Reply 4 on Redis, line 1.', { exact: true });
  const at = async () => (await lower.boundingBox())!.y;
  const before = await at();

  await page.frameLocator('iframe.doc-frame').getByRole('link', { name: 'Notes' }).click();
  await expect.poll(() => barBottom(page)).toBeGreaterThan(bar + 20);
  await still(page);
  expect(Math.abs((await at()) - before)).toBeLessThanOrEqual(1.5);
  expect((await scrollBox(page).boundingBox())!.y).toBeCloseTo(await barBottom(page), 0);

  await page.getByRole('banner').getByRole('button', { name: 'Details' }).click();
  await page.getByRole('banner').getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => barBottom(page)).toBe(bar);
  await still(page);
  await expectAt(card, first);
});

test('the agent’s reply on a card beside the open one brings no toast, and one on a card wholly behind it does, as soon as it rises over that card', async ({ page }) => {
  const review = await open(page);
  const other = await thread(page, review, 'Filler paragraph 2.', 0);
  const card = await openAt(page, review, 0, 470);
  const under = cardOn(page, 'Filler paragraph 2.');
  const box = async (of: Locator) => (await of.boundingBox())!;
  expect((await box(under)).y + (await box(under)).height).toBeLessThan(470);
  const toast = page.locator('.toast');
  await expect(toast).toHaveCount(0);
  await shit('reply', review, other, 'In sight.');
  await expect(under).toContainText('In sight.');
  await still(page);
  await expect(toast).toHaveCount(0);

  // A long reply being typed takes it up the window.
  await replyBox(card).click();
  for (let i = 1; i <= 14; i++) {
    await page.keyboard.type(`Typed ${i}`);
    await page.keyboard.press('Shift+Enter');
  }
  await still(page);
  expect((await box(card)).y).toBeLessThan((await box(under)).y);
  await shit('reply', review, other, 'Look here.');
  await expect(toast).toContainText('answered a thread');
});

test('with larger text, the open card keeps to its column', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Redis');
  const card = await backAtPassage(page, 'Redis');
  const more = await openMore(page, false);
  await more.locator('label', { has: page.getByRole('radio', { name: 'Largest' }) }).click();
  await page.keyboard.press('Escape');
  await still(page);
  const [track, box] = [(await page.locator('.threads-track').boundingBox())!, (await card.boundingBox())!];
  expect(box.width).toBeCloseTo(track.width, 0);
  // It steps 10px towards the doc, as any open card.
  expect(box.x).toBeCloseTo(track.x - 10, 0);
});
