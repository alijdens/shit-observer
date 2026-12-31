import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

import { bundle, loadBundle } from './bundle';
import { still } from './passages';
import type {} from './shared-review-page';

// Where the strip and the preview of the guests' comments that wait for the owner go on the page, and that everyone can
// use them; what they do is ReviewScreenSendGuests.test.tsx's.

let code: string;

test.beforeAll(async () => {
  code = await bundle('shared-review-page.tsx');
});

const strip = (page: Page) => page.getByRole('region', { name: 'Guests’ comments' });
const preview = (page: Page) => page.getByRole('dialog', { name: /^Send guest comments/ });

async function open(page: Page, waiting: number, ana = 'Ana') {
  await loadBundle(page, code);
  await page.evaluate(([waiting, ana]) => window.sharedReview.show({ guest: false, ana, owner: 'Sam', waiting }), [waiting, ana] as const);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
}

// The threads with the strip over them: beside the doc, or in a phone's sheet.
async function toStrip(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole('button', { name: /^Threads/ }).click();
  await expect(strip(page)).toBeVisible();
}

const bottomOf = (l: Locator) => l.evaluate((e) => e.getBoundingClientRect().bottom);

test('beside the doc, no card comes under the strip or over it: those next to the doc’s start, detached or open', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no column');
  await page.setViewportSize({ width: 1280, height: 400 });
  await open(page, 6);
  const cards = page.locator('.threads-column :is(.column-box:not(.folded) article, .circle-preview .marker)');
  const highest = () => cards.evaluateAll((all) => Math.min(...all.map((c) => c.getBoundingClientRect().top)));
  await expect(page.getByRole('article', { name: 'Thread on “one client”' }).first()).toBeVisible();
  await expect.poll(async () => (await highest()) - (await bottomOf(strip(page)))).toBeGreaterThanOrEqual(7);
  // At the column's top, level with the doc.
  expect((await strip(page).boundingBox())!.y).toBeCloseTo((await page.locator('.doc-area').boundingBox())!.y, 0);

  // Its passage is the doc's first line, above the strip's end. The threads there are in a circle, which shows their cards.
  await page.locator('.circle-preview .marker').first().click();
  await page.getByRole('article', { name: 'Thread on “Rate limits”' }).first().getByText('Is this the limit').click();
  const card = page.locator('.column-box.held article.active');
  await expect(card).toBeVisible();
  await still(page);
  const top = () => card.evaluate((e) => e.getBoundingClientRect().top);
  const clear = async () => (await top()) - (await bottomOf(strip(page)));
  await expect.poll(clear).toBeGreaterThanOrEqual(7);
  await card.getByRole('button', { name: 'Close' }).click();
  await expect(card).toHaveCount(0);

  // Opened where the strip was before the page scrolled, a card goes down as the strip comes back.
  await page.mouse.move(300, 300);
  const later = page.locator('.column-box:not(.folded) article').last();
  await page.mouse.wheel(0, Math.round((await later.boundingBox())!.y) - 90);
  await still(page);
  expect(await bottomOf(strip(page))).toBeLessThan(48);
  await later.getByText('We share one key').click();
  await expect(card).toBeVisible();
  await still(page);
  expect(await top()).toBeLessThan(130);
  await page.mouse.move(300, 300);
  const least = page.evaluate(
    () =>
      new Promise<number>((done) => {
        let least = Infinity;
        const measure = () => {
          const [over, open] = ['.column-strip', '.column-box.held article.active'].map((s) => document.querySelector(s)!.getBoundingClientRect());
          least = Math.min(least, open.top - over.bottom);
          if (scrollY > 0) requestAnimationFrame(measure);
          else done(least);
        };
        requestAnimationFrame(measure);
      }),
  );
  await page.mouse.wheel(0, -1000);
  // In every frame of the scroll.
  expect(await least).toBeGreaterThanOrEqual(7);
  await strip(page).getByRole('button', { name: 'Review and send' }).click();
  await expect(preview(page)).toBeVisible();
});

test('the open card goes down for the strip that a link to a heading brings back', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no column');
  await page.setViewportSize({ width: 1280, height: 600 });
  await open(page, 6);
  const scrollY = () => page.evaluate(() => window.scrollY);
  await page.mouse.move(300, 300);
  await page.mouse.wheel(0, 80);
  await expect.poll(scrollY).toBe(80);
  await still(page);
  // Not by the mouse, for which the page would scroll.
  await page.getByRole('button', { name: /^Thread, 3 messages/ }).evaluate((b: HTMLElement) => b.click());
  const card = page.locator('.column-box.held article.active');
  await expect(card).toBeVisible();
  await still(page);
  const top = () => card.evaluate((e) => e.getBoundingClientRect().top);
  const opened = await top();
  await page.frameLocator('iframe.doc-frame').getByRole('link', { name: 'the start' }).click();
  await expect.poll(scrollY).toBeLessThan(80);
  await still(page);
  expect(await bottomOf(strip(page))).toBeGreaterThan(opened);
  expect((await top()) - (await bottomOf(strip(page)))).toBeGreaterThanOrEqual(7);
});

test('in a window the strip would take most of, the open card goes over it', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no column');
  await page.setViewportSize({ width: 1280, height: 200 });
  await open(page, 6);
  await page.locator('.circle-preview .marker').first().click();
  await page.getByRole('article', { name: 'Thread on “Rate limits”' }).first().getByText('Is this the limit').evaluate((e: HTMLElement) => e.click());
  const card = page.locator('.column-box.held article.active');
  await expect(card).toBeVisible();
  await still(page);
  const top = await card.evaluate((e) => e.getBoundingClientRect().top);
  expect(top).toBeLessThan(await bottomOf(strip(page)));
});

test('a comment that comes to wait leaves the open card where it is, over the strip, until the owner scrolls back up', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no column');
  await page.setViewportSize({ width: 1280, height: 400 });
  await open(page, 6);
  await page.evaluate(() => window.sharedReview.sentElsewhere());
  await expect(strip(page)).toHaveCount(0);
  await page.locator('.circle-preview .marker').first().click();
  await page.getByRole('article', { name: 'Thread on “Rate limits”' }).first().getByText('Is this the limit').click();
  const card = page.locator('.column-box.held article.active');
  await expect(card).toBeVisible();
  await still(page);
  const top = () => card.evaluate((e) => e.getBoundingClientRect().top);
  const clear = async () => (await top()) - (await bottomOf(strip(page)));
  const before = await top();
  await page.evaluate(() => window.sharedReview.asks());
  await expect(strip(page)).toBeVisible();
  await still(page);
  expect(await top()).toBeCloseTo(before, 0);
  expect(await clear()).toBeLessThan(0);

  await page.mouse.move(300, 300);
  const down = async () => {
    await page.mouse.wheel(0, 150);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(150);
    await still(page);
    expect(await top()).toBeCloseTo(before, 0);
  };
  await down();
  // The page scrolls up by itself.
  await card.getByRole('button', { name: 'Go to passage' }).click();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await still(page);
  expect(await top()).toBeCloseTo(before, 0);
  await page.mouse.move(300, 300);
  await down();
  await page.mouse.wheel(0, -150);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await expect.poll(clear).toBeGreaterThanOrEqual(7);
});

for (const by of [0, 40]) {
  test(`the strip leaves the rows of the list of threads where they are as it comes and goes, scrolled by ${by}`, async ({ page, isMobile }) => {
    await page.setViewportSize({ width: isMobile ? 390 : 1280, height: 400 });
    await open(page, 30);
    await page.evaluate(() => window.sharedReview.sentElsewhere());
    await page.getByRole('button', { name: /^Threads/ }).click();
    const row = page.locator('.thread-list li').nth(3);
    await expect(row).toBeVisible();
    await expect(strip(page)).toHaveCount(0);
    await page.locator(isMobile ? '.sheet' : '.threads-column .thread-list').evaluate((e, by) => e.scrollTo({ top: by, behavior: 'instant' }), by);
    const top = () => row.evaluate((e) => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(e.getBoundingClientRect().top)))));
    const before = await top();
    await page.evaluate(() => window.sharedReview.asks());
    await expect(strip(page)).toHaveCount(1);
    expect(await top()).toBeCloseTo(before, 0);
    // Scrolled past the strip's height by now.
    await page.evaluate(() => window.sharedReview.sentElsewhere());
    await expect(strip(page)).toHaveCount(0);
    expect(await top()).toBeCloseTo(before, 0);
  });
}

test('the preview’s list scrolls with its button in place, all of it by keyboard, and gives the focus back', async ({ page, isMobile }) => {
  await open(page, 12);
  await toStrip(page, isMobile);
  if (isMobile) {
    const tabs = (await page.getByRole('tablist').boundingBox())!;
    const over = (await strip(page).boundingBox())!;
    expect(over.y + over.height).toBeLessThanOrEqual(tabs.y);
  }
  const review = strip(page).getByRole('button', { name: 'Review and send' });
  await review.focus();
  await page.keyboard.press('Enter');
  const send = preview(page).getByRole('button', { name: 'Send 13 comments' });
  await expect(send).toBeInViewport({ ratio: 1 });
  const { y } = (await send.boundingBox())!;
  const box = (await preview(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  if (isMobile) expect(box).toMatchObject({ x: 0, width: viewport.width });
  else expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(10);

  const last = preview(page).getByRole('checkbox').last();
  await expect(last).not.toBeInViewport();
  for (let i = 0; i < 20 && !(await last.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Space');
  await expect(preview(page).getByRole('button', { name: 'Send 12 comments' })).toBeInViewport({ ratio: 1 });
  expect((await preview(page).getByRole('button', { name: /^Send \d/ }).boundingBox())!.y).toBe(y);

  await page.keyboard.press('Escape');
  await expect(preview(page)).toHaveCount(0);
  await expect(review).toBeFocused();
  // Escape was the preview's alone.
  await expect(strip(page)).toBeVisible();
});

test('the preview’s command is selected whole by a click', async ({ page, isMobile }) => {
  await open(page, 0);
  await toStrip(page, isMobile);
  await strip(page).getByRole('button').click();
  await preview(page).getByText('shit config set').click();
  expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe('shit config set sharing.send_guest_comments true');
  await expect(preview(page)).toBeVisible();
});

test('the strip, a comment’s button and the preview keep to what everyone can use, at any text size', async ({ page, isMobile }) => {
  await open(page, 4, 'W'.repeat(60));
  await toStrip(page, isMobile);
  const contrast = (root: string) => new AxeBuilder({ page }).include(root).analyze();
  // Nothing wider than what holds it, and every control whole in it.
  const fits = (root: Locator) =>
    root.evaluate((el) => {
      const { left, right } = el.getBoundingClientRect();
      const out = [...el.querySelectorAll<HTMLElement>('button, input, code, p, h2, .guest-tick')].filter((c) => {
        const r = c.getBoundingClientRect();
        return r.width > 0 && (r.left < left - 1 || r.right > right + 1 || c.scrollWidth > c.clientWidth + 1);
      });
      return out.map((c) => c.outerHTML.slice(0, 120));
    });
  const tall = (buttons: Locator) => buttons.evaluateAll((all) => all.filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.outerHTML));
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    expect((await contrast('.guest-strip')).violations).toEqual([]);
  }
  if (isMobile) expect(await tall(strip(page).getByRole('button'))).toEqual([]);
  await strip(page).getByRole('button').click();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    expect((await contrast('.guest-preview')).violations).toEqual([]);
  }
  expect(await tall(preview(page).locator('button, .guest-tick'))).toEqual([]);

  // Text at twice its size, as a browser zoomed in on a narrow window has it.
  await page.evaluate(() => document.documentElement.style.setProperty('font-size', '200%'));
  await page.setViewportSize({ width: 390, height: 700 });
  expect(await fits(preview(page))).toEqual([]);
  await preview(page).getByRole('button', { name: /^Send \d/ }).scrollIntoViewIfNeeded();
  await expect(preview(page).getByRole('button', { name: /^Send \d/ })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  if (await strip(page).isHidden()) await page.getByRole('button', { name: /^Threads/ }).click();
  expect(await fits(strip(page))).toEqual([]);
});
