import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { bundle } from './bundle';
import { wordAt } from './comments';
import { agentThread, cardOn, filler, openReview, still } from './passages';

// The mouse on a thread's passage or card, which shows the other.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, 'a phone has no hover');
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const source = ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler(0, 5), 'The cache expires after an hour.', '', ...filler(5, 5), 'Nothing is written to Postgres then.', '', ...filler(10, 20), 'Events go through Kafka in the end.', '', ...filler(30, 40)].join('\n');

// A review with a thread of the agent's on each word, their toast dismissed.
async function openWith(page: Page, words: string[], doc = source, replies = 0) {
  const review = await openReview(page, code, work, doc);
  for (const word of words) await agentThread(review, word, word === words[0] ? replies : 0, word === 'Postgres' ? 'It <b>should</b> be, for the *audit*. '.repeat(8) : '');
  await expect(page.locator('.threads-column article[data-thread]')).toHaveCount(words.length);
  const toast = page.locator('.toast');
  await toast.getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast).toHaveCount(0);
  return review;
}

// Moves the mouse onto word in the doc in one jump, as a quick hand does.
async function pointAt(page: Page, word: string) {
  const { x, y } = await wordAt(page, word);
  await page.mouse.move(x, y);
}

const label = (page: Page) => page.locator('.passage-label');
// How far a card or a circle has stepped toward the doc, once it rests.
const step = (of: Locator) => of.evaluate((e) => (e.getAnimations().length > 0 ? undefined : parseFloat(getComputedStyle(e).translate) || 0));
const outlined = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.marker[data-outlined]');
// Every card's box, with how far the page is scrolled.
const places = (page: Page) =>
  page.evaluate(() => [window.scrollY, ...[...document.querySelectorAll('.threads-column article[data-thread]')].map((a) => JSON.stringify(a.parentElement!.getBoundingClientRect()))]);

test('hovering a passage steps its card and outlines it, hovering a card outlines its passage, and both go as the mouse leaves or the doc scrolls', async ({ page }) => {
  await openWith(page, ['Redis', 'expires']);
  const [redis, expires] = [cardOn(page, 'Redis'), cardOn(page, 'expires')];
  await still(page);
  const before = await places(page);
  await pointAt(page, 'Redis');
  await expect.poll(() => step(redis)).toBe(-10);
  await expect(outlined(page)).toHaveCount(1);
  const ink = await page.locator('.threads-button').evaluate((e) => getComputedStyle(e).color);
  await expect(redis).toHaveCSS('border-top-color', ink);
  await expect(redis).toHaveClass(/preview/);
  expect(await step(expires)).toBe(0);
  expect(await places(page)).toEqual(before);
  // With nothing pinned, never a label. The panel's delay is past once another passage's card has stepped.
  await pointAt(page, 'expires');
  await expect.poll(() => step(expires)).toBe(-10);
  await expect.poll(() => step(redis)).toBe(0);
  await expect(label(page)).toHaveCount(0);

  // In one jump off the doc, and back.
  await page.mouse.move(1, 1);
  await expect.poll(() => step(expires)).toBe(0);
  await expect(outlined(page)).toHaveCount(0);

  // At the card's right edge, which steps away from the mouse.
  const box = (await redis.boundingBox())!;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await expect.poll(() => step(redis)).toBe(-10);
  await expect(outlined(page)).toHaveCount(1);
  expect(await places(page)).toEqual(before);
  await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2);
  expect(await step(redis)).toBe(-10);
  // In one jump into the doc, of which Chrome doesn't tell the page.
  await pointAt(page, 'Filler paragraph 2.');
  await expect.poll(() => step(redis)).toBe(0);
  await expect(outlined(page)).toHaveCount(0);

  // The doc scrolls under a still mouse, onto a passage and off it.
  await pointAt(page, 'expires');
  await expect.poll(() => step(expires)).toBe(-10);
  await page.mouse.wheel(0, 60);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(60);
  await expect.poll(() => step(expires)).toBe(0);
  await page.mouse.wheel(0, -60);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await still(page);
  await expect(outlined(page)).toHaveCount(0);
  await pointAt(page, 'expires');
  await page.mouse.move((await wordAt(page, 'expires')).x + 2, (await wordAt(page, 'expires')).y);
  await expect.poll(() => step(expires)).toBe(-10);
});

test('with nothing pinned, hovering the passage of a collapsed thread steps its circle and then brings its card out, at once with reduced motion as a card steps', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
  await openWith(page, words, ['# Plan', '', 'We weigh Alpha, Beta, Gamma, Delta and Epsilon for the cache.', '', ...filler(0, 40)].join('\n'));
  const circle = page.locator('.circle-preview');
  await expect(circle.first().locator('.marker')).toBeVisible();
  await still(page);
  const keys = (await circle.first().getAttribute('data-threads'))!.split(' ');
  const wordOf = async (article: Locator) => (await article.getAttribute('aria-label'))!.match(/“(\w+)”/)![1];
  // The circle's step, which the card takes over.
  await page.evaluate(() => {
    const w = window as unknown as { steps: string[] };
    w.steps = [];
    new MutationObserver(() => {
      const marker = document.querySelector('.circle-preview.stepped .marker');
      if (!marker) return;
      const { translate, transitionProperty } = getComputedStyle(marker);
      w.steps.push(`${translate} ${transitionProperty}`);
    }).observe(document.querySelector('.threads-column')!, { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  const out = page.locator(`article[data-thread="${keys[0]}"]`);
  const word = await wordOf(out);
  await pointAt(page, word);
  const box = page.locator('.threads-column .column-box:not(.folded)').filter({ has: out });
  await expect(box).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { steps: string[] }).steps[0])).toBe('-10px none');
  expect(await step(out)).toBe(-10);
  await expect(box).toHaveCSS('transition-property', 'none');
  expect(Math.abs((await out.boundingBox())!.y - (await wordAt(page, word)).top)).toBeLessThan(6);
  await expect(page.locator('.circle-panel')).toHaveCount(0);
  await page.mouse.move(1, 1);
  await expect.poll(() => step(out)).toBe(0);
  const card = page.locator('.threads-column .column-box:not(.folded) article[data-thread]').first();
  await pointAt(page, await wordOf(card));
  await expect.poll(() => step(card)).toBe(-10);
  await expect(card).toHaveCSS('transition-property', 'none');
  await page.mouse.move(1, 1);
  await expect.poll(() => step(card)).toBe(0);
  // Hovering the circle shows its panel, and outlines nothing.
  await circle.first().locator('.marker').hover();
  await expect(page.locator('.circle-panel')).toBeVisible();
  await expect(outlined(page)).toHaveCount(0);
});

test('with a thread open, hovering the passage of one whose card it covers, or which is collapsed, shows its start under it, or above it near the window’s bottom, and the open card stays', async ({ page }) => {
  await openWith(page, ['Redis', 'expires', 'Postgres', 'Kafka'], source, 3);
  const open = page.locator('.threads-column article.active');
  await cardOn(page, 'Redis').locator('li.comment').first().click();
  await expect(open).toHaveCount(1);
  const reply = open.getByRole('textbox', { name: 'Reply' });
  await reply.click();
  await page.keyboard.type('Half a reply');
  await still(page);
  const card = await open.boundingBox();
  const same = async () => {
    expect(await open.boundingBox()).toEqual(card);
    await expect(reply).toBeFocused();
    await expect(reply).toHaveText('Half a reply');
  };

  // Collapsed, as the open card has the room by it.
  await expect(cardOn(page, 'expires')).toHaveCount(0);
  await pointAt(page, 'expires');
  await expect(label(page)).toBeVisible();
  await expect(label(page)).toContainText('About expires');
  const passage = await wordAt(page, 'expires');
  const under = (await label(page).boundingBox())!;
  expect(under.y).toBeGreaterThan(passage.y);
  expect(under.y - passage.y).toBeLessThan(40);
  expect(Math.abs(under.x - passage.left)).toBeLessThanOrEqual(1);
  await expect(outlined(page)).toHaveCount(1);
  await same();

  // The mouse goes through it, to the doc under it.
  await page.mouse.move(under.x + under.width / 2, under.y + under.height / 2);
  await expect(label(page)).toHaveCount(0);
  await expect(outlined(page)).toHaveCount(0);

  // The open thread's own passage does nothing.
  await pointAt(page, 'Redis');
  await pointAt(page, 'expires');
  await expect(label(page)).toContainText('About expires');
  await pointAt(page, 'Redis');
  await expect(label(page)).toHaveCount(0);
  await expect(outlined(page)).toHaveCount(0);

  // Near the window's bottom: cut to two lines, its text as text, inside the doc.
  const scrollTo = async (word: string, y: number) => {
    const by = (await wordAt(page, word)).top - y;
    await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), by);
    await still(page);
  };
  await scrollTo('Postgres', page.viewportSize()!.height - 60);
  await pointAt(page, 'Postgres');
  await expect(label(page)).toContainText('It <b>should</b> be, for the audit.');
  const low = await wordAt(page, 'Postgres');
  const above = (await label(page).boundingBox())!;
  expect(above.y + above.height).toBeLessThan(low.top);
  expect(low.top - (above.y + above.height)).toBeLessThan(12);
  expect(above.height).toBeLessThan(90);
  const area = (await page.locator('.doc-area').boundingBox())!;
  expect(above.x + above.width).toBeLessThanOrEqual(area.x + area.width + 1);
  await same();

  // A card the doc's scroll brought behind the open one, which neither shows nor steps.
  await scrollTo('Kafka', 300);
  const behind = (await cardOn(page, 'Kafka').boundingBox())!;
  expect(behind.y).toBeGreaterThan(card!.y);
  expect(behind.y + behind.height).toBeLessThan(card!.y + card!.height);
  await pointAt(page, 'Kafka');
  await expect(label(page)).toContainText('About Kafka');
  expect(await step(cardOn(page, 'Kafka'))).toBe(0);
  await same();
});
