import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { shit } from './agent';
import { bundle } from './bundle';
import { comment, pressOverFrame, select, wordAt, wordIn } from './comments';
import { agentThread, barBottom, cardOn, clickCard, forgetPoint, lines, openReview, passageShows, spec, still } from './passages';

// The open card on a desktop, a thread's or a new comment's, which stays where it is on screen from the moment it
// opens until it closes.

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
const write = (source: string) => writeFileSync(path.join(work, 'plan.md'), source);
const doc = (page: Page) => page.frameLocator('iframe.doc-frame');
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
const composer = (page: Page) => page.getByRole('form', { name: 'New comment' });
// The open card, by which of the threads on a word it isn't told.
const openCard = (page: Page) => page.locator('.threads-column').locator('article.active, form.composer');
const replyBox = (card: Locator) => card.getByRole('textbox', { name: 'Reply' });
const box = async (of: Locator) => (await of.boundingBox())!;
const height = (page: Page) => page.viewportSize()!.height;
// The room kept above and below a card, for what it draws outside itself.
const ROOM = 12;

// Scrolls the page until word is y down the window.
async function wordTo(page: Page, word: string, y: number) {
  const { top } = await wordAt(page, word);
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), top - y);
  await still(page);
}

const pageTo = async (page: Page, top: number) => {
  await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), top);
  await still(page);
};

// A thread the agent opens on word, with replies, once its card shows them. Returns its id.
async function thread(page: Page, review: string, word: string, replies = 0) {
  const id = await agentThread(review, word, replies);
  await expect(cardOn(page, word).last()).toContainText(replies ? `Reply ${replies} on ${word}, line 1.` : `About ${word}`);
  return id;
}

async function dismissToast(page: Page) {
  const toast = page.locator('.toast');
  if (await toast.count()) await toast.getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast).toHaveCount(0);
}

async function clickPassage(page: Page, word: string) {
  const { holder, position } = await wordIn(page, word);
  await holder.click({ position });
}

async function fromList(page: Page, word: string, tab = 'Open') {
  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await page.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
  await page.getByRole('complementary', { name: 'All threads' }).locator('.list-item', { hasText: word }).click();
}

// Records where the open card is on screen on each frame from now on, a place it stays at once, and where the page
// was scrolled to as it got to the last.
async function watchCard(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { tops: number[]; scrolled: number };
    w.tops = [];
    const look = () => {
      const card = document.querySelector('.threads-column :is(article.active, form.composer)');
      if (card?.checkVisibility()) {
        const { top } = card.getBoundingClientRect();
        if (w.tops.length === 0 || Math.abs(w.tops.at(-1)! - top) > 1) {
          w.tops.push(top);
          w.scrolled = window.scrollY;
        }
      }
      requestAnimationFrame(look);
    };
    look();
  });
}
const tops = (page: Page) => page.evaluate(() => (window as unknown as { tops: number[] }).tops);

// The doc scrolls, by the wheel over it and from the keyboard, and the open card stays where it is.
async function staysAsDocScrolls(page: Page) {
  // Not its step towards the doc as it opens.
  const place = async () => {
    const { y, height } = await box(openCard(page));
    return { y, height };
  };
  const at = await place();
  const from = await scrollY(page);
  const by = from > 1500 ? -1 : 1;
  await page.mouse.move(200, 400);
  await page.mouse.wheel(0, 700 * by);
  await expect.poll(async () => (await scrollY(page)) * by).toBeGreaterThan(from * by + 500);
  await still(page);
  expect(await place()).toEqual(at);

  const then = await scrollY(page);
  await page.locator('iframe.doc-frame').focus();
  await page.keyboard.press(by > 0 ? 'PageDown' : 'PageUp');
  await expect.poll(async () => (await scrollY(page)) * by).toBeGreaterThan(then * by + 200);
  await still(page);
  expect(await place()).toEqual(at);
}

async function levelWith(page: Page, word: string) {
  const [passage, card] = [await wordAt(page, word), await box(openCard(page))];
  expect(Math.abs(passage.top - card.y)).toBeLessThan(24);
}

for (const way of ['its card', 'its passage', 'a circle', 'the list', 'a toast', 'a link', 'Next', 'Previous', 'the page’s address'] as const) {
  test(`a thread opened by ${way} is at once level with its passage, where it stays as the doc scrolls`, async ({ page }) => {
    const review = await open(page);
    const word = 'expires';
    const id = await thread(page, review, word);
    if (way === 'a circle') for (let i = 0; i < 4; i++) await agentThread(review, word, 0);
    if (way === 'a circle') await expect(page.getByRole('button', { name: 'Threads (5)' })).toBeVisible();
    if (way === 'a link') {
      await shit('comment', review, 'Redis', `See [the expiry](shit:thread/${id}).`);
      await expect(cardOn(page, 'Redis')).toContainText('See the expiry.');
    }
    if (way === 'Next') await thread(page, review, 'Redis');
    if (way === 'Previous') await thread(page, review, 'Filler paragraph 80.');
    await dismissToast(page);
    if (way === 'a link' || way === 'Next') await clickCard(page, 'Redis');
    if (way === 'Previous') await fromList(page, 'Filler paragraph 80.');
    await still(page);
    if (way === 'its card' || way === 'its passage' || way === 'a circle') await wordTo(page, word, 300);
    if (way === 'a toast') {
      await shit('reply', review, id, 'Look here.');
      await expect(page.locator('.toast')).toContainText('answered a thread');
    }

    if (way === 'a circle') await page.locator('.threads-column .marker').first().hover();
    if (way === 'a link' || way === 'Next' || way === 'Previous') await page.evaluate(() => (document.querySelector('article.active')!.id = 'before'));
    const act = {
      'its card': () => clickCard(page, word),
      'its passage': () => clickPassage(page, word),
      'a circle': () => page.locator('.circle-preview .circle-entry').last().click(),
      'the list': () => fromList(page, word),
      'a toast': () => page.locator('.toast').getByText('answered a thread').click(),
      'a link': () => openCard(page).getByRole('link', { name: 'the expiry' }).click(),
      Next: () => page.keyboard.press('j'),
      Previous: () => page.keyboard.press('k'),
      'the page’s address': async () => void (await page.goto(`${new URL(page.url()).pathname}?thread=${id}`)),
    }[way];
    if (way === 'a link' || way === 'Next' || way === 'Previous') {
      // From the thread open before.
      await expect(openCard(page)).toBeVisible();
      const other = await box(openCard(page));
      await watchCard(page);
      await act();
      await expect(cardOn(page, word)).toHaveClass(/\bactive\b/);
      await still(page);
      expect((await tops(page)).filter((top) => Math.abs(top - other.y) > 1).length).toBeLessThanOrEqual(1);
    } else {
      if (way !== 'the page’s address') await watchCard(page);
      await act();
      await expect(openCard(page)).toHaveAttribute('aria-label', `Thread on “${word}”`);
      await expect.poll(() => passageShows(page, word)).toBe(true);
      await still(page);
      if (way !== 'the page’s address') expect(await tops(page)).toHaveLength(1);
    }
    await expect.poll(() => passageShows(page, word)).toBe(true);
    await still(page);
    await levelWith(page, word);
    await staysAsDocScrolls(page);
  });
}

for (const [where, word, from] of [
  ['start', 'Plan', 2500],
  ['end', 'Filler paragraph 99.', 0],
] as const) {
  test(`a card whose passage is near the doc’s ${where} is at once where it is once the doc got there, showing whole`, async ({ page }) => {
    const review = await open(page);
    await thread(page, review, word);
    await dismissToast(page);
    await pageTo(page, from);
    await watchCard(page);
    await fromList(page, word);
    await expect.poll(() => passageShows(page, word)).toBe(true);
    await still(page);
    expect(await tops(page)).toHaveLength(1);
    const card = await box(openCard(page));
    const { top } = await wordAt(page, word);
    if (card.y + card.height < height(page) - ROOM - 2) expect(Math.abs(top - card.y)).toBeLessThan(24);
    else {
      expect(top).toBeGreaterThan(card.y);
      expect(card.y + card.height).toBeCloseTo(height(page) - ROOM, 0);
    }
    await staysAsDocScrolls(page);
  });
}

test('a card that would run past the window’s bottom sits higher, by the least that shows it whole, and one taller than the window fills it', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'expires');
  await thread(page, review, 'Redis', 6);
  await dismissToast(page);
  await wordTo(page, 'expires', height(page) - 60);
  const doc_ = await scrollY(page);
  await watchCard(page);
  await clickPassage(page, 'expires');
  await expect(openCard(page)).toBeVisible();
  await still(page);
  const short = await box(openCard(page));
  expect(short.y + short.height).toBeCloseTo(height(page) - ROOM, 0);
  expect(await tops(page)).toHaveLength(1);
  expect(await scrollY(page)).toBe(doc_);
  await page.keyboard.press('Escape');

  await pageTo(page, 0);
  await clickCard(page, 'Redis');
  await still(page);
  const tall = await box(openCard(page));
  expect(tall.y).toBeCloseTo((await barBottom(page)) + ROOM, 0);
  expect(tall.y + tall.height).toBeGreaterThan(height(page));
  expect((await wordAt(page, 'Redis')).top).toBeGreaterThan(tall.y + 24);
});

test('a card whose passage the frame opens the closed properties for moves once at most, before the doc scrolls to it', async ({ page }) => {
  const review = await open(page, `---\ntitle: Sessions\nareas: [api, reliability]\n---\n\n${spec}`);
  await thread(page, review, 'reliability');
  await dismissToast(page);
  await expect(doc(page).getByText('reliability', { exact: true })).toBeHidden();
  await pageTo(page, 2500);
  await watchCard(page);
  await fromList(page, 'reliability');
  await expect(doc(page).getByText('reliability', { exact: true })).toBeInViewport();
  await still(page);
  await levelWith(page, 'reliability');
  expect((await tops(page)).length).toBeLessThanOrEqual(2);
  // Where the page was as the card got to its place: the properties opening above moves it a little too.
  expect(await page.evaluate(() => (window as unknown as { scrolled: number }).scrolled)).toBeGreaterThan(2300);
});

test('the owner scrolling as the doc goes to the passage leaves the card where it is', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Filler paragraph 80.');
  await dismissToast(page);
  await watchCard(page);
  // As soon as the page's scroll starts.
  await page.evaluate(() => window.addEventListener('scroll', () => window.scrollTo({ top: 600, behavior: 'instant' }), { once: true }));
  await fromList(page, 'Filler paragraph 80.');
  await expect.poll(() => scrollY(page)).toBe(600);
  await still(page);
  expect(await scrollY(page)).toBe(600);
  expect(await tops(page)).toHaveLength(1);
});

for (const way of ['a click on the passage', 'Enter on the preview'] as const) {
  test(`${way} of a card taller than the window puts the caret in its reply box without scrolling to it, and a click on the passage again shows the box`, async ({ page }) => {
    const review = await open(page);
    const id = await thread(page, review, 'Redis', way === 'Enter on the preview' ? 0 : 6);
    const card = cardOn(page, 'Redis');
    if (way === 'Enter on the preview') {
      // Closing it leaves the focus on it.
      await clickCard(page, 'Redis');
      await page.keyboard.press('Escape');
      await expect(card).toBeFocused();
      for (let i = 1; i <= 6; i++) await shit('reply', review, id, lines(`Reply ${i}`));
      await expect(card).toContainText('Reply 6, line 1.');
      await page.keyboard.press('Enter');
    } else await clickPassage(page, 'Redis');
    await expect(replyBox(card)).toBeFocused();
    await still(page);
    await expect(replyBox(card)).not.toBeInViewport();
    await expect(card.getByText('About Redis')).toBeInViewport();
    const at = await scrollY(page);
    await clickPassage(page, 'Redis');
    await expect(replyBox(card)).toBeInViewport({ ratio: 1 });
    await expect(replyBox(card)).toBeFocused();
    expect(await scrollY(page)).toBe(at);
  });
}

test('a thread nowhere in the version shown stays where it is at the column’s top, or at the window’s when that is out of it', async ({ page }) => {
  const review = await open(page);
  const gone = spec.replace('We keep sessions in Redis for speed.', 'We keep sessions in Memcached.');
  const id = await thread(page, review, 'Redis');
  await thread(page, review, 'expires');
  await dismissToast(page);
  write(gone);
  const lost = cardOn(page, 'Redis');
  await expect(lost).toContainText('Text removed since');
  forgetPoint(id);
  write(`${gone}\nAdded later.\n`);
  await expect(doc(page).getByText('Added later.')).toBeAttached();
  await pageTo(page, 0);
  const before = await box(lost);
  await lost.locator('li.comment').first().click();
  await still(page);
  // It steps towards the doc as it opens, no higher or lower.
  expect((await box(lost)).y).toBeCloseTo(before.y, 0);
  await staysAsDocScrolls(page);

  await page.keyboard.press('Escape');
  await pageTo(page, 2000);
  await watchCard(page);
  await fromList(page, 'Redis', 'Detached');
  await still(page);
  expect(await scrollY(page)).toBe(2000);
  expect(await tops(page)).toHaveLength(1);
  expect((await box(lost)).y).toBeCloseTo((await barBottom(page)) + ROOM, 0);
  await staysAsDocScrolls(page);
});

test('a link followed in a preview keeps its height, unless the card would then run past the window’s bottom', async ({ page }) => {
  const review = await open(page);
  await shit('comment', review, 'expires', 'See [the start](#plan).');
  const card = cardOn(page, 'expires');
  const link = card.getByRole('link', { name: 'the start' });
  await expect(link).toBeAttached();
  await dismissToast(page);
  for (const y of [300, height(page) - 60]) {
    await wordTo(page, 'expires', y);
    const at = await box(link);
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
    await expect(card).toHaveClass(/\bactive\b/);
    await expect.poll(() => scrollY(page)).toBeLessThan(200);
    await still(page);
    const now = await box(card);
    if (y === 300) expect((await box(link)).y).toBeCloseTo(at.y, 0);
    else expect(now.y + now.height).toBeCloseTo(height(page) - ROOM, 0);
    await staysAsDocScrolls(page);
    await page.keyboard.press('Escape');
    await expect(card).not.toHaveClass(/\bactive\b/);
  }
});

for (const way of ['its card', 'a toast', 'a link'] as const) {
  test(`a card taller than the window opened by ${way} is at once scrolled to its first reply not seen or the comment linked, the doc at its passage`, async ({ page }) => {
    const review = await open(page);
    const id = await thread(page, review, 'expires', 6);
    await dismissToast(page);
    const card = cardOn(page, 'expires');
    await fromList(page, 'expires');
    await expect(card).toHaveClass(/\bactive\b/);
    await page.keyboard.press('Escape');
    await expect(card).not.toHaveClass(/\bactive\b/);
    const third = [...(await shit('threads', review)).matchAll(/[Cc]omment (\d+)/g)][3][1];
    let shows = 'Fresh 1, line 1.';
    if (way === 'a link') {
      shows = 'Reply 3 on expires, line 1.';
      await shit('comment', review, 'Redis', `See [the third](shit:comment/${third}).`);
      await expect(cardOn(page, 'Redis')).toBeVisible();
      await pageTo(page, 0);
      await clickCard(page, 'Redis');
    } else {
      await pageTo(page, 0);
      for (let i = 1; i <= 5; i++) await shit('reply', review, id, lines(`Fresh ${i}`));
      await expect(card).toContainText('Fresh 5, line 1.');
      await expect(page.locator('.toast')).toContainText('answered a thread');
    }
    await still(page);
    if (way === 'its card') {
      await dismissToast(page);
      await wordTo(page, 'expires', 300);
      await watchCard(page);
      await clickCard(page, 'expires');
    } else if (way === 'a toast') {
      await watchCard(page);
      await page.locator('.toast').getByText('answered a thread').click();
    } else {
      await cardOn(page, 'Redis').getByRole('link', { name: 'the third' }).click();
    }
    await expect(card).toHaveClass(/\bactive\b/);
    await expect.poll(() => passageShows(page, 'expires')).toBe(true);
    await still(page);
    await expect(card.getByText(shows, { exact: true })).toBeInViewport({ ratio: 1 });
    if (way !== 'a link') expect(await tops(page)).toHaveLength(1);
    expect((await box(card)).y).toBeLessThan(await barBottom(page));
    await staysAsDocScrolls(page);
  });
}

// Where the cards but the open one are down the page.
const others = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.threads-column .column-box:not(.held) > article, .threads-column .marker')].map((c) => Math.round(c.getBoundingClientRect().top + window.scrollY)),
  );

test('the other cards keep room for the open one level with its passage, no more than the window’s, and stay as the doc scrolls and goes to the passage', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'expires', 6);
  await thread(page, review, 'Filler paragraph 55.');
  await dismissToast(page);
  await wordTo(page, 'expires', 300);
  await clickCard(page, 'expires');
  await still(page);
  // Settled for the open card's height.
  const room = height(page) - (await barBottom(page));
  const below = async () => (await box(cardOn(page, 'Filler paragraph 55.'))).y - (await wordAt(page, 'expires')).top;
  await expect.poll(below).toBeGreaterThan(room - 24);
  expect(await below()).toBeLessThan(room + 40);
  await still(page);
  const [laid, card] = [await others(page), await box(openCard(page))];
  await pageTo(page, 200);
  expect(await others(page)).toEqual(laid);
  await page.keyboard.press('g');
  await expect.poll(() => passageShows(page, 'expires')).toBe(true);
  await still(page);
  expect(await others(page)).toEqual(laid);
  expect(await box(openCard(page))).toEqual(card);
});

// Types a word with a letter missing, and leaves the caret where it goes.
async function typeShort(page: Page, field: Locator) {
  await field.click();
  await page.keyboard.type('Fast enogh');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
}

// The caret is where typeShort left it, and what it typed can be undone.
async function keptWriting(page: Page, field: Locator) {
  await expect(field).toBeFocused();
  await page.keyboard.type('u');
  await expect(field).toHaveText('Fast enough');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Control+z');
  await expect(field).toHaveText('');
}

for (const replies of [0, 6]) {
  test(`a new version, one that moves its passage past another thread’s, and the thread losing its passage, its place and getting them back, leave a card with ${replies} replies where it is, with the reply being written, its caret and undo`, async ({ page }) => {
    const review = await open(page);
    const id = await thread(page, review, 'expires', replies);
    await thread(page, review, 'Redis');
    await dismissToast(page);
    const card = cardOn(page, 'expires');
    await wordTo(page, 'expires', 300);
    await clickCard(page, 'expires');
    await typeShort(page, replyBox(card));
    await still(page);
    const line = () => card.getByText('About expires', { exact: true }).evaluate((e) => e.getBoundingClientRect().top);
    const at = await line();
    const stays = async () => {
      await still(page);
      expect(Math.abs((await line()) - at)).toBeLessThanOrEqual(1.5);
      await expect(replyBox(card)).toBeFocused();
    };
    write(spec.replace('Filler paragraph 5.', 'Another paragraph.'));
    await expect(doc(page).getByText('Another paragraph.')).toBeAttached();
    await stays();
    const without = spec.replace('The cache expires after an hour.\n\n', '');
    const isAbove = async () => (await wordAt(page, 'expires')).top < (await wordAt(page, 'Redis')).top;
    write(without.replace('# Plan\n', '# Plan\n\nThe cache expires after an hour.\n'));
    await expect.poll(isAbove).toBe(true);
    await stays();
    write(spec);
    await expect.poll(isAbove).toBe(false);
    await stays();
    write(without);
    await expect(card).toContainText('Text removed since');
    await stays();
    forgetPoint(id);
    write(`${without}\nAdded later.\n`);
    await expect(doc(page).getByText('Added later.')).toBeAttached();
    await stays();
    write(spec);
    await expect(card).not.toContainText('Text removed since');
    await stays();
    await keptWriting(page, replyBox(card));
  });
}

test('a window that gets shorter lifts the card by the least that shows what it did, and one that gets taller leaves it', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'expires');
  await dismissToast(page);
  await wordTo(page, 'expires', 300);
  await clickCard(page, 'expires');
  await still(page);
  const from = await box(openCard(page));
  const [{ width }, tall] = [page.viewportSize()!, height(page)];
  const resize = async (to: number) => {
    await page.setViewportSize({ width, height: to });
    await still(page);
    return box(openCard(page));
  };
  const end = from.y + from.height;
  expect((await resize(Math.ceil(end) + 60)).y).toBeCloseTo(from.y, 0);
  const lifted = await resize(Math.ceil(end) - 80);
  expect(lifted.y + lifted.height).toBeCloseTo(Math.ceil(end) - 80 - ROOM, 0);
  expect((await resize(tall)).y).toBeCloseTo(lifted.y, 0);
});

test('a window too narrow for the column lets go of the card, and one wide again places it as it opens, the doc staying', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'expires');
  await dismissToast(page);
  await wordTo(page, 'expires', 300);
  await clickCard(page, 'expires');
  await still(page);
  const [{ width }, tall] = [page.viewportSize()!, height(page)];
  await page.setViewportSize({ width: 700, height: tall });
  await expect(page.getByRole('dialog', { name: 'Thread' })).toBeVisible();
  // The passage above the window.
  await wordTo(page, 'Filler paragraph 50.', 300);
  await page.setViewportSize({ width, height: tall });
  await expect(cardOn(page, 'expires')).toBeVisible();
  await still(page);
  expect(await passageShows(page, 'expires')).toBe(false);
  expect((await box(openCard(page))).y).toBeCloseTo((await barBottom(page)) + ROOM, 0);
  await staysAsDocScrolls(page);
});

// Selects word, y down the window, and asks to comment on it.
async function compose(page: Page, word: string, y: number) {
  await select(page, word, false);
  await wordTo(page, word, y);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), false);
  await expect(composer(page)).toBeVisible();
  await still(page);
}

test('a new comment opens level with its passage, higher when it would run past the window’s bottom, and stays as the doc scrolls with its text, caret and undo, a click outside too', async ({ page }) => {
  await open(page);
  for (const [word, y] of [
    ['expires', height(page) - 40],
    ['Redis', 200],
  ] as const) {
    await compose(page, word, y);
    const at = await box(composer(page));
    if (word === 'Redis') await levelWith(page, word);
    else expect(at.y + at.height).toBeCloseTo(height(page) - ROOM, 0);
    const field = composer(page).getByRole('textbox', { name: 'Comment' });
    await typeShort(page, field);
    await staysAsDocScrolls(page);
    await field.focus();
    await keptWriting(page, field);
    await page.mouse.click((await box(page.locator('.doc-area'))).x / 2, height(page) / 2);
    await still(page);
    await expect(composer(page)).toBeVisible();
    await composer(page).getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(composer(page)).toHaveCount(0);
  }
});

const CLOSES = {
  'a click outside': async (page: Page) => page.mouse.click((await box(page.locator('.doc-area'))).x / 2, height(page) / 2),
  Close: async (page: Page) => {
    // Where it is: a locator's click may first scroll the page.
    const close = openCard(page).getByRole('button', { name: 'Close', exact: true });
    const { x, y, width, height } = await box(close);
    await page.mouse.click(x + width / 2, y + height / 2);
  },
  Escape: (page: Page) => page.keyboard.press('Escape'),
};
for (const [way, close] of Object.entries(CLOSES)) {
  test(`${way} puts the card back in the column as a preview without moving the doc, its passage in the window, out of it, and the page at its end`, async ({ page }) => {
    const review = await open(page);
    // Tall enough to take the column past the doc's end.
    const word = 'Filler paragraph 97.';
    await thread(page, review, word);
    for (let i = 1; i <= 6; i++) await shit('reply', review, (await cardOn(page, word).getAttribute('data-thread'))!.slice(1), `Reply ${i}.`);
    await expect(cardOn(page, word)).toContainText('Reply 6.');
    await dismissToast(page);
    for (const where of ['in the window', 'out of it', 'at the page’s end']) {
      await fromList(page, word);
      await expect(cardOn(page, word)).toHaveClass(/\bactive\b/);
      await still(page);
      if (where === 'out of it') await pageTo(page, 500);
      if (where === 'at the page’s end') await pageTo(page, 1e6);
      const at = await scrollY(page);
      const text = await wordAt(page, word);
      await close(page);
      await test.step(where, async () => {
        await expect(cardOn(page, word)).toHaveClass(/\bpreview\b/);
        await still(page);
        expect(await scrollY(page)).toBe(at);
        expect((await wordAt(page, word)).top).toBeCloseTo(text.top, 0);
        await expect(page.locator('.column-box.held')).toHaveCount(0);
        // The column's own place, however near the doc's end.
        expect(Math.abs((await box(cardOn(page, word))).y - (await wordAt(page, word)).top)).toBeLessThan(24);
      });
    }
  });
}

test('closing a card that was in a circle puts it back in it', async ({ page }) => {
  const review = await open(page);
  for (let i = 0; i < 5; i++) await agentThread(review, 'expires', 0);
  await expect(page.getByRole('button', { name: 'Threads (5)' })).toBeVisible();
  await dismissToast(page);
  await wordTo(page, 'expires', 300);
  const circle = page.locator('.threads-column .marker');
  await expect(circle).toHaveCount(1);
  const [at, before] = [await scrollY(page), await circle.getAttribute('aria-label')];
  await circle.hover();
  await page.locator('.circle-preview .circle-entry').last().click();
  await expect(openCard(page)).toBeVisible();
  const key = await openCard(page).getAttribute('data-thread');
  await page.keyboard.press('Escape');
  await expect(openCard(page)).toHaveCount(0);
  await expect(circle).toHaveAttribute('aria-label', before!);
  await expect(page.locator(`.circle-preview[data-threads~="${key}"]`)).toHaveCount(1);
  expect(await scrollY(page)).toBe(at);
});

test('opening another thread, or a new comment, at the page’s end pins that one in its own place, the doc staying though the page gets shorter', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Filler paragraph 95.', 6);
  await thread(page, review, 'Filler paragraph 98.');
  await dismissToast(page);
  await fromList(page, 'Filler paragraph 95.');
  await still(page);
  await pageTo(page, 1e6);
  const at = await scrollY(page);
  // Its passage in view, so the doc has nowhere to go.
  expect(await passageShows(page, 'Filler paragraph 98.')).toBe(true);
  await clickPassage(page, 'Filler paragraph 98.');
  await expect(cardOn(page, 'Filler paragraph 98.')).toHaveClass(/\bactive\b/);
  await still(page);
  await expect(cardOn(page, 'Filler paragraph 95.')).not.toHaveClass(/\bactive\b/);
  expect(await scrollY(page)).toBe(at);
  const card = await box(openCard(page));
  if (card.y + card.height < height(page) - ROOM - 2) await levelWith(page, 'Filler paragraph 98.');

  await fromList(page, 'Filler paragraph 95.');
  await still(page);
  await pageTo(page, 1e6);
  const end = await scrollY(page);
  const { holder, position } = await wordIn(page, 'Filler paragraph 97.');
  const frame = await box(holder);
  await page.mouse.dblclick(frame.x + position.x, frame.y + position.y);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), false);
  await expect(composer(page)).toBeVisible();
  await still(page);
  expect(await scrollY(page)).toBe(end);
  await expect(page.locator('.column-box.held')).toHaveCount(1);
});

test('a passage near the doc’s end gets level with its card though the page is long enough for that only by the tall card it closes', async ({ page }) => {
  const review = await open(page);
  await thread(page, review, 'Filler paragraph 98.');
  await thread(page, review, 'Filler paragraph 99.', 6);
  await dismissToast(page);
  await fromList(page, 'Filler paragraph 99.');
  await still(page);
  await pageTo(page, 500);
  await page.keyboard.press('k');
  await expect(cardOn(page, 'Filler paragraph 98.')).toHaveClass(/\bactive\b/);
  await expect.poll(() => passageShows(page, 'Filler paragraph 98.')).toBe(true);
  await still(page);
  await levelWith(page, 'Filler paragraph 98.');
});

test('a version that cuts the doc short with the page at its end leaves no empty room under it', async ({ page }) => {
  await open(page);
  await pageTo(page, 1e6);
  const under = () => page.evaluate(() => document.documentElement.scrollHeight - window.scrollY - document.querySelector('iframe.doc-frame')!.getBoundingClientRect().bottom);
  const before = await under();
  write(spec.slice(0, spec.indexOf('Filler paragraph 50.')));
  await expect(doc(page).getByText('Filler paragraph 99.')).toHaveCount(0);
  await still(page);
  expect(await under()).toBeCloseTo(before, 0);
});

test('cards show at their passages at once as the page opens and as a comment is posted, without sliding there', async ({ page }) => {
  // The cards off their place in the column on any frame.
  await page.addInitScript(() => {
    const w = window as unknown as { slid: string[] };
    w.slid = [];
    const look = () => {
      for (const b of document.querySelectorAll<HTMLElement>('.column-box:not(.held)')) {
        if (b.checkVisibility() && Math.abs(b.getBoundingClientRect().top - b.parentElement!.getBoundingClientRect().top - parseFloat(b.style.top)) > 1) w.slid.push(b.textContent!);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  const slid = () => page.evaluate(() => (window as unknown as { slid: string[] }).slid);
  const review = await open(page);
  await thread(page, review, 'Filler paragraph 5.');
  const level = (word: string) => expect.poll(async () => Math.abs((await box(cardOn(page, word))).y - (await wordAt(page, word)).top)).toBeLessThan(24);
  await level('Filler paragraph 5.');
  await page.reload();
  await level('Filler paragraph 5.');
  await select(page, 'expires', false);
  await comment(page, 'expires', 'For whom?', false);
  await expect(cardOn(page, 'expires').getByText('Not picked up yet')).toBeVisible();
  await level('expires');
  expect(await slid()).toEqual([]);
});
