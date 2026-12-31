import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

import type { Asking, Share } from '../src/api/share';
import { bundle, loadBundle } from './bundle';
import { press, wordAt } from './comments';
import type { SharedReview } from './shared-review-page';

// How the bar of who asks to join, its Details and a phone's sheet are laid out, and that the doc stays put as the bar
// comes and goes: what ReviewScreenAsks.test.tsx can't see without a browser.

const since = new Date('2026-12-30T10:42:00Z');
const LONG = 'W'.repeat(60);
const asks = (id: string, name: string): Asking => ({ id, name, typed: name, code: '4821', since });
const ana = asks('a', 'Ana');
const SHARED: Share = { state: { kind: 'shared', link: 'https://app.example/v/8/join#k', since, guests: [] }, always: [] };

let code: string;

test.beforeAll(async () => {
  code = await bundle('shared-review-page.tsx');
});

async function show(page: Page, over: Partial<Parameters<SharedReview['show']>[0]> = {}) {
  await loadBundle(page, code);
  await page.evaluate((o) => window.sharedReview.show({ guest: false, ana: 'Ana', owner: 'Sam', ...o }), { share: SHARED, ...over });
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
}

const asksToJoin = (page: Page, a: Asking) => page.evaluate((a) => window.sharedReview.asksToJoin(a), a);
const answered = (page: Page, a: Asking) => page.evaluate((a) => window.sharedReview.answersElsewhere(a, 'once'), a);
const bar = (page: Page) => page.getByRole('region', { name: 'Asking to join' });
const details = (page: Page) => page.getByRole('group', { name: 'Details' });
const sheet = (page: Page) => page.getByRole('dialog');
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

const notifies = async (page: Page) => {
  await page.evaluate(() => window.sharedReview.notifies());
  await expect(page.locator('.notice-line')).toBeVisible();
};

// Where word is on screen, once two frames were drawn, by which the browser made any scroll of its own.
async function topOf(page: Page, word: string) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return (await wordAt(page, word)).top;
}

// Every control whole in root, and root in the window.
const cutOff = (root: Locator) =>
  root.evaluate((el) => {
    const { left, right } = el.getBoundingClientRect();
    if (left < 0 || right > window.innerWidth) return [`the whole of it: ${left} to ${right}`];
    return [...el.querySelectorAll('button, code')].flatMap((c) => {
      const r = c.getBoundingClientRect();
      return r.left < left - 1 || r.right > right + 1 || c.scrollWidth > c.clientWidth + 1 ? [c.outerHTML.slice(0, 120)] : [];
    });
  });

for (const [where, long, to, notice] of [
  ['at the start of a long doc', true, 0, false],
  ['further down one', true, 900, false],
  ['on a doc shorter than the window', false, 0, false],
  ['at the start, over a notice', true, 0, true],
  ['further down, over a notice', true, 900, true],
] as const) {
  test(`the doc stays where it is on screen as someone asks and is answered elsewhere, ${where}`, async ({ page, isMobile }) => {
    if (!long) await page.setViewportSize({ width: isMobile ? 412 : 1280, height: 1600 });
    await show(page, { long });
    if (notice) await notifies(page);
    await page.evaluate((to) => window.scrollTo(0, to), to);
    await expect.poll(() => scrollY(page)).toBe(to);
    const word = to ? 'Paragraph 20 of' : 'counted in';
    const top = () => topOf(page, word);
    const was = await top();
    await asksToJoin(page, ana);
    await expect(bar(page)).toBeVisible();
    expect(await top()).toBeCloseTo(was, 0);
    // The start of the doc is still in reach.
    if (!to) {
      await page.evaluate(() => window.scrollTo(0, 0));
      const under = (await bar(page).boundingBox())!;
      const heading = (await wordAt(page, 'Rate limits')).top;
      expect(heading).toBeGreaterThan(under.y + under.height);
    }
    const now = await top();
    await answered(page, ana);
    await expect(bar(page)).toHaveCount(0);
    expect(await top()).toBeCloseTo(now, 0);
  });
}

test('the room left at the doc’s start goes once it is scrolled out of sight, moving nothing', async ({ page }) => {
  await show(page, { long: true, asking: [ana] });
  const start = (await wordAt(page, 'Rate limits')).top;
  await answered(page, ana);
  await expect(bar(page)).toHaveCount(0);
  expect((await wordAt(page, 'Rate limits')).top).toBeCloseTo(start, 0);
  await page.evaluate(() => window.scrollTo(0, 500));
  await expect.poll(() => scrollY(page)).toBeLessThan(500);
  expect((await wordAt(page, 'Rate limits')).top).toBeCloseTo(start - 500, 0);
});

test('the bar is one line under the header’s, and stays there as the doc scrolls, its Details over the page moving nothing', async ({ page, isMobile }) => {
  await show(page, { long: true, asking: [ana] });
  const line = (await page.locator('.app-header-bar').boundingBox())!;
  const box = (await bar(page).boundingBox())!;
  expect(box.y).toBeCloseTo(line.y + line.height, 0);
  expect(box.height).toBeLessThanOrEqual(56);
  expect([box.x, box.width]).toEqual([0, page.viewportSize()!.width]);
  await page.evaluate(() => window.scrollTo(0, 700));
  expect((await bar(page).boundingBox())!.y).toBeCloseTo(box.y, 0);
  const word = (await wordAt(page, 'Paragraph 10 of')).top;
  if (isMobile) {
    await press(bar(page).getByRole('button', { name: 'Answer “Ana”' }), true);
    await expect(sheet(page)).toBeVisible();
    const { x, y, width, height } = (await sheet(page).boundingBox())!;
    const window_ = page.viewportSize()!;
    expect([x, width, y + height]).toEqual([0, window_.width, window_.height]);
  } else {
    await bar(page).getByRole('button', { name: 'Details' }).click();
    await expect(details(page)).toBeInViewport({ ratio: 1 });
    expect((await details(page).boundingBox())!.y).toBeGreaterThanOrEqual(box.y + box.height);
  }
  expect((await wordAt(page, 'Paragraph 10 of')).top).toBeCloseTo(word, 0);
  await page.getByText('shit config set sharing').click();
  expect(await page.evaluate(() => getSelection()!.toString().trim())).toBe('shit config set sharing.approve_guests false');
  await page.keyboard.press('Escape');
  await expect(isMobile ? sheet(page) : details(page)).toHaveCount(0);
  await expect(bar(page).getByRole('button', { name: isMobile ? /^Answer/ : 'Details' })).toBeFocused();
});

for (const [where, to] of [
  ['at the start', 0],
  ['further down', 900],
] as const) {
  test(`a notice has the same room under the bar as under the header’s line, and one that came meanwhile leaves the doc where it is as the bar goes, ${where}`, async ({ page }) => {
    await show(page, { long: true });
    await page.evaluate((to) => window.scrollTo(0, to), to);
    await asksToJoin(page, ana);
    await expect(bar(page)).toBeVisible();
    await notifies(page);
    const [notice, over] = [(await page.locator('.notice-line').boundingBox())!, (await bar(page).boundingBox())!];
    expect(notice.y - over.y - over.height).toBeCloseTo(8, 0);
    const was = await topOf(page, to ? 'Paragraph 20 of' : 'counted in');
    await answered(page, ana);
    await expect(bar(page)).toHaveCount(0);
    expect(await topOf(page, to ? 'Paragraph 20 of' : 'counted in')).toBeCloseTo(was, 0);
  });
}

test('after a refusal the new name shows whole in the bar, the note giving way to it, and both do in Details', async ({ page, isMobile }) => {
  await show(page, { asking: [ana, asks('b', 'Bo')], leavesAnswers: true });
  if (isMobile) await press(bar(page).getByRole('button', { name: /^Answer/ }), true);
  const where = isMobile ? sheet(page) : bar(page);
  const answer = where.getByRole('button', { name: /^Just this once/ });
  await expect(answer).toBeEnabled();
  await answer.click();
  await asksToJoin(page, asks('a', 'Mallory Jones'));
  const why = 'They changed their name since: check the new one, and answer again.';
  await page.evaluate((why) => window.sharedReview.refusesAnswer(why), why);
  const name = where.locator('.asks-name');
  await expect(name).toHaveText('Mallory Jones');
  for (const width of isMobile ? [412, 360] : [1280, 1000, 800]) {
    await page.setViewportSize({ width, height: 800 });
    // Once the page took in the breakpoint it is under.
    await expect.poll(() => name.evaluate((el) => el.scrollWidth - el.clientWidth), `${width}px`).toBe(0);
    expect(await cutOff(where), `${width}px`).toEqual([]);
    expect(await sideways(page), `${width}px`).toBe(0);
    if (!isMobile) expect((await where.locator('.asks-note').boundingBox())!.width, `${width}px`).toBeGreaterThan(90);
  }
  if (!isMobile) {
    await page.setViewportSize({ width: 660, height: 800 });
    await expect.poll(async () => (await name.boundingBox())!.width).toBeGreaterThan(60);
    const danger = await where.locator('.asks-note').evaluate((el) => getComputedStyle(el).color);
    await expect(where.getByRole('button', { name: 'Details' })).toHaveCSS('color', danger);
    expect(await cutOff(where)).toEqual([]);
    expect(await sideways(page)).toBe(0);
  }
  if (!isMobile) await bar(page).getByRole('button', { name: 'Details' }).click();
  const about = isMobile ? sheet(page) : details(page);
  await expect(about).toContainText(why);
  await expect(about).toContainText('They typed the name “Mallory Jones” themselves.');
});

test('the bar comes right after the header in the tab order', async ({ page, isMobile }) => {
  await show(page, { asking: [ana] });
  await page.getByRole('banner').getByRole('button', { name: 'More' }).focus();
  for (const name of isMobile ? [/^Answer/] : [/^Details/, /^Always/, /^Just this once/, /^Deny/]) {
    await page.keyboard.press('Tab');
    await expect(bar(page).getByRole('button', { name })).toBeFocused();
  }
});

test('a double click on an answer answers one, and the focus goes to the next one’s name, then to the doc', async ({ page, isMobile }) => {
  await show(page, { asking: [ana, asks('b', 'Bo'), asks('c', 'Cy')] });
  const where = isMobile ? sheet(page) : bar(page);
  if (isMobile) await press(bar(page).getByRole('button', { name: /^Answer/ }), true);
  await where.getByRole('button', { name: 'Just this once “Ana”' }).dblclick();
  for (const name of ['Bo', 'Cy']) {
    await expect(where.locator('.asks-name')).toHaveText(name);
    const next = where.getByRole('button', { name: `Just this once “${name}”` });
    await expect(next).toBeEnabled();
    // The second click of the first one is on Bo's button, which so has the focus.
    if (name === 'Cy') await expect(where.locator('.asks-name')).toBeFocused();
    await next.click();
  }
  await expect(bar(page)).toHaveCount(0);
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('iframe.doc-frame')).toBeFocused();
});

test('a long name is cut on its line, with the rest of it and every control whole, at any width and text size', async ({ page, isMobile }) => {
  await show(page, { asking: [asks('l', LONG), asks('b', 'Bo'), asks('c', 'Cy')] });
  for (const scale of ['100%', '150%', '200%']) {
    await page.evaluate((s) => (document.documentElement.style.fontSize = s), scale);
    for (const width of isMobile ? [412, 360] : [1280, 960, 660]) {
      await page.setViewportSize({ width, height: 800 });
      // The breakpoints follow the window, not the size a zoom sets here, so only what they expect of a desktop is asked.
      if (!isMobile && scale !== '100%' && width < 1280) continue;
      const at = `${width}px at ${scale}`;
      expect(await sideways(page), at).toBe(0);
      expect(await cutOff(bar(page)), at).toEqual([]);
      const [name, line] = [(await bar(page).locator('.asks-name').boundingBox())!, (await bar(page).boundingBox())!];
      expect(name.width, at).toBeGreaterThan(20);
      expect(name.height, at).toBeLessThan(line.height);
      await expect(bar(page).getByText('+2 more')).toBeInViewport({ ratio: 1 });
      if (scale === '100%') expect(line.height, at).toBeLessThanOrEqual(56);
    }
  }
  await press(bar(page).getByRole('button', { name: isMobile ? /^Answer/ : 'Details' }), isMobile);
  const about = isMobile ? sheet(page) : details(page);
  expect(await cutOff(about)).toEqual([]);
  const whole = about.getByText(LONG).last();
  expect(await whole.evaluate((el) => el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right + 1)).toBe(true);
});

test('its text and controls are ones everyone can use, in both themes', async ({ page, isMobile }) => {
  await show(page, { asking: [ana, asks('b', 'Bo')] });
  if (!isMobile) await expect(bar(page).getByRole('button', { name: /^Deny/ })).toBeEnabled();
  await press(bar(page).getByRole('button', { name: isMobile ? /^Answer/ : 'Details' }), isMobile);
  if (isMobile) await expect(sheet(page).getByRole('button', { name: /^Deny/ })).toBeEnabled();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const root of ['.app-header', ...(isMobile ? ['.modal'] : [])]) expect((await new AxeBuilder({ page }).include(root).analyze()).violations).toEqual([]);
  }
  if (!isMobile) return;
  const small = await page.locator('.modal button, .asks-bar button').evaluateAll((bs) => bs.filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.outerHTML));
  expect(small).toEqual([]);
});
