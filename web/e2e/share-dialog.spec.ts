import { expect, test, type Page } from '@playwright/test';

import type { Share } from '../src/api/share';
import { bundle, loadBundle } from './bundle';
import { openMore, openShare, shareButton, versionChip } from './reviewBar';
import type { SharedReview } from './shared-review-page';

// How the Share dialog and the ways into it are laid out, and how the dialog keeps the focus: what
// ReviewScreenShare.test.tsx can't see without a browser.

type Shown = Partial<Parameters<SharedReview['show']>[0]>;

const since = new Date('2026-12-29T10:42:00Z');
const LINK = `https://app.example/v/8/join#${'k'.repeat(80)}`;
const guest = (id: string, name: string, always = false) => ({ id, always, name, commentedAs: 'Someone else', since });
const ana = guest('a', 'Ana', true);
const shared = (...guests: (typeof ana)[]): Share => ({ state: { kind: 'shared', link: LINK, since, guests }, always: guests.filter((g) => g.always) });
const NOT_SHARED: Share = { state: { kind: 'not_shared' }, always: [] };

let code: string;

test.beforeAll(async () => {
  code = await bundle('shared-review-page.tsx');
});

async function show(page: Page, over: Shown) {
  await loadBundle(page, code);
  await page.evaluate((o) => window.sharedReview.show({ guest: false, ana: 'Ana', owner: 'Sam', ...o }), over);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
}

const noSideways = (page: Page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.app-header-bar, .modal, .modal-body')].map((e) => e.scrollWidth - e.clientWidth));

test('Share in a desktop’s bar folds to its icon as the bar narrows, before anything the owner is doing does, and stays out of ⋯', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has it in ⋯');
  await page.setViewportSize({ width: 1500, height: 800 });
  await show(page, { share: shared(), edits: 3 });
  const [share, words] = [shareButton(page), shareButton(page).locator('.share-words')];
  const tell = page.getByRole('banner').getByRole('button', { name: /Tell/ });
  await expect(words).toBeVisible();
  const wide = (await tell.boundingBox())!.width;
  let folded = false;
  for (const width of [1400, 1300, 1200, 1100, 1000, 900, 800, 700]) {
    await page.setViewportSize({ width, height: 800 });
    // In a medium window it's in the bottom bar.
    const beside = width >= 960;
    await expect(tell).toBeVisible({ visible: beside });
    await expect(share).toBeVisible();
    folded ||= !(await words.isVisible());
    if (beside && (await tell.boundingBox())!.width < wide) expect(folded, `Tell Claude folded before Share at ${width}`).toBe(true);
    expect((await page.getByRole('banner').boundingBox())!.height).toBe(48);
    expect(await noSideways(page), `at ${width}`).toEqual([0, 0]);
  }
  expect(folded).toBe(true);
  await expect(share).toHaveAccessibleName('Shared');
  await expect((await openMore(page, isMobile)).getByRole('button', { name: 'Share this review' })).toHaveCount(0);
});

for (const [edits, asking] of [[0, 0], [3, 0], [0, 2], [3, 2]]) {
  test(`in a desktop’s bar${edits ? ' with Tell Claude' : ''}${asking ? ' as two ask to join' : ''}, Share is last before ⋯, on screen and for the keyboard, and stays there as Unread goes, with the file name whole`, async ({ page, isMobile }) => {
    test.skip(isMobile, 'a phone has it in ⋯');
    await page.setViewportSize({ width: 1500, height: 800 });
    await show(page, { share: shared(), edits, asking: ['Bo', 'Cy'].slice(0, asking).map((name) => ({ id: name, name, typed: name, code: '1234', since })) });
    const header = page.getByRole('banner');
    const [share, more, unread] = [header.locator('.share-button'), header.getByRole('button', { name: 'More' }), page.getByRole('group', { name: 'Unread replies' })];
    const name = header.locator('.doc-name');
    // Right above each fold, where the bar is tightest, and between them.
    const widths = [1500, 1440, 1248, 1152, 1088, 1056, 1024, 992, 960, 900, 700];
    const places = async () => {
      const at = [];
      for (const width of widths) {
        await page.setViewportSize({ width, height: 800 });
        // The threads' controls have moved between the bar and the bottom bar.
        await expect(page.locator(`.review-body.${width >= 960 ? 'wide' : 'narrow'}`)).toBeVisible();
        // The bar's pills as they are on screen, from its left.
        const shown = await header.locator('.header-actions button, .version-chip').evaluateAll((els) =>
          els.filter((e) => e.checkVisibility()).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map((e) => e.className),
        );
        expect(shown.slice(-2), `the bar's end at ${width}`).toEqual(['share-button', 'overflow-button']);
        expect(await name.evaluate((n) => n.scrollWidth - n.clientWidth), `the file name cut at ${width}`).toBe(0);
        expect(await noSideways(page), `at ${width}`).toEqual([0, 0]);
        at.push(await share.boundingBox());
      }
      return at;
    };
    await expect(unread).toBeVisible();
    const before = await places();
    // Read, the threads take Unread with them.
    await page.setViewportSize({ width: 1500, height: 800 });
    await expect(async () => {
      if (await unread.isVisible()) await unread.getByRole('button').last().click({ timeout: 500 });
      await expect(unread).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 10_000 });
    expect(await places()).toEqual(before);

    // Tab goes through the bar as it reads, from the version chip to ⋯.
    await page.setViewportSize({ width: 1500, height: 800 });
    await versionChip(page).focus();
    const xs = [];
    for (let i = 0; i < 12 && !(await more.evaluate((e) => e === document.activeElement)); i++) {
      xs.push(await page.evaluate(() => document.activeElement!.getBoundingClientRect().x));
      await page.keyboard.press('Tab');
    }
    await expect(more).toBeFocused();
    expect(xs).toEqual(xs.toSorted((a, b) => a - b));
    await page.keyboard.press('Shift+Tab');
    await expect(share).toBeFocused();

    const panel = (await (await openMore(page, isMobile)).boundingBox())!;
    const end = (await more.boundingBox())!;
    expect(panel.x + panel.width).toBeCloseTo(end.x + end.width, 0);
    expect(panel.y).toBeGreaterThanOrEqual(end.y + end.height);
  });
}

for (const [state, over] of [
  ['with many let in', { share: shared(ana, ...Array.from({ length: 12 }, (_, i) => guest(`g${i}`, 'W'.repeat(60)))), asksOwner: false }],
  ['before the first link, with no name', { share: NOT_SHARED, owner: undefined, asksOwner: false }],
] satisfies [string, Shown][]) {
  test(`the Share dialog ${state} fits a small window with large text, its title and what ends it in sight as the rest scrolls`, async ({ page, isMobile }) => {
    await page.setViewportSize(isMobile ? { width: 360, height: 640 } : { width: 900, height: 600 });
    await show(page, over);
    await page.evaluate(() => (document.documentElement.style.fontSize = '150%'));
    const dialog = await openShare(page, isMobile);
    await expect(dialog.locator('.modal-footer button').last()).toBeVisible();
    expect(await noSideways(page)).toEqual([0, 0, 0, 0]);
    const body = dialog.locator('.modal-body');
    expect(await body.evaluate((b) => b.scrollHeight - b.clientHeight)).toBeGreaterThan(0);
    const window_ = page.viewportSize()!;
    for (const end of [false, true]) {
      await body.evaluate((b, end) => b.scrollTo(0, end ? b.scrollHeight : 0), end);
      for (const part of ['.modal-header', '.modal-footer']) {
        const box = (await dialog.locator(part).boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(window_.height);
      }
    }
    if (!isMobile) return;
    const box = (await dialog.boundingBox())!;
    expect([box.x, box.width, box.y + box.height]).toEqual([0, window_.width, window_.height]);
  });
}

test('the Share dialog’s regions for what comes up later are there while empty, for a screen reader to say it, and take no room', async ({ page, isMobile }) => {
  await show(page, { share: shared() });
  const dialog = await openShare(page, isMobile);
  await expect(dialog.getByRole('button', { name: 'Copy link' })).toBeVisible();
  // getByRole matches only what is in the accessibility tree.
  for (const region of [dialog.getByRole('status').first(), dialog.getByRole('alert')]) await expect(region).toBeEmpty();
  await expect(dialog.getByRole('status')).toHaveCount(2);
  const room = () => dialog.locator('.modal-body').evaluate((b) => b.scrollHeight);
  const before = await room();
  await dialog.locator('.share-region').evaluateAll((els) => els.forEach((e) => e.remove()));
  expect(await room()).toBe(before);
});

test('everything pressed in the Share dialog is at least 44px tall on a phone', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch');
  for (const over of [{ share: shared(ana) }, { share: NOT_SHARED }, { share: NOT_SHARED, owner: undefined }] satisfies Shown[]) {
    await show(page, over);
    const dialog = await openShare(page, isMobile);
    await expect(dialog.locator('.modal-footer')).toBeVisible();
    const small = await dialog.locator('button, input').evaluateAll((els) => els.filter((e) => e.checkVisibility() && e.getBoundingClientRect().height < 44).map((e) => e.outerHTML));
    expect(small).toEqual([]);
  }
});

test('Tab stays in the Share dialog, and Escape closes it with the focus back where it was', async ({ page, isMobile }) => {
  await show(page, { share: shared(ana) });
  const dialog = await openShare(page, isMobile);
  await expect(dialog.getByRole('button', { name: 'Remove Ana' })).toBeVisible();
  const reached = new Set<string>();
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab');
    // The body: the browser's own controls, between the last and the first.
    const at = await page.evaluate(() => {
      const el = document.activeElement!;
      return el === document.body ? 'browser' : el.closest('.modal') ? (el.getAttribute('aria-label') ?? el.textContent) : `outside: ${el.outerHTML}`;
    });
    reached.add(at);
  }
  expect([...reached].filter((r) => r.startsWith('outside'))).toEqual([]);
  expect([...reached]).toEqual(expect.arrayContaining(['Close', 'Share link', 'Copy link', 'Change your name', 'Remove Ana', 'Stop sharing']));
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(isMobile ? page.getByRole('banner').getByRole('button', { name: 'More' }) : shareButton(page)).toBeFocused();
});

test('a press beside the Share dialog closes it, and none reaches the page under it', async ({ page, isMobile }) => {
  await show(page, { share: shared() });
  const dialog = await openShare(page, isMobile);
  const chip = (await versionChip(page).boundingBox())!;
  await page.mouse.click(chip.x + chip.width / 2, chip.y + chip.height / 2);
  await expect(dialog).toHaveCount(0);
  await expect(versionChip(page)).toHaveAttribute('aria-expanded', 'false');
});
