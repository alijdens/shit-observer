import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, type Page } from '@playwright/test';

import { shit } from './agent';
import type {} from './app-pairing';
import { loadBundle } from './bundle';
import { wordAt } from './comments';
import { pair } from './dev';
import { LINE } from './line';
import { share } from './share';

// A doc longer than the window with long threads on its passages, to go from one to the other.

export const filler = (from: number, n: number) => Array.from({ length: n }, (_, i) => `Filler paragraph ${from + i}.\n`);
export const spec = ['# Plan', '', 'We keep sessions in Redis for speed. [Notes](ftp://example.com/notes)', '', ...filler(0, 40), 'The cache expires after an hour.', '', ...filler(40, 60)].join('\n');

export const lines = (what: string) => Array.from({ length: 5 }, (_, i) => `${what}, line ${i + 1}.`).join('\n\n');

// Pairs page's browser with code and opens a review shared already.
export async function openShared(page: Page, code: string, review: string) {
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();
}

// Opens a review of source, shared from the directory work, paired with code, the bundle of app-pairing.ts.
export async function openReview(page: Page, code: string, work: string, source = spec) {
  writeFileSync(path.join(work, 'plan.md'), source);
  const review = await share(work, 'plan.md');
  await openShared(page, code, review);
  // Counts the pulses that play in the doc.
  await page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => {
    const w = window as unknown as { pulses: number };
    w.pulses = 0;
    document.addEventListener('animationstart', (e) => {
      if (e.animationName.startsWith('shit-pulse')) w.pulses++;
    });
  });
  return review;
}

export const pulses = (page: Page) => page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => (window as unknown as { pulses: number }).pulses);

// A thread the agent opens on word, with replies. more goes on its first comment. Returns its id.
export async function agentThread(review: string, word: string, replies: number, more = '') {
  const id = (await shit('comment', review, word, `About ${word}${more && `\n\n${more}`}`)).match(/\d+/)![0];
  for (let i = 1; i <= replies; i++) await shit('reply', review, id, lines(`Reply ${i} on ${word}`));
  return id;
}

// Waits until the page shows all n messages of a thread the agent opened, the only one with that many: those that come
// right after the first show together, a moment after it.
export async function allCame(page: Page, isMobile: boolean, n: number) {
  const said = isMobile ? page.getByRole('button', { name: new RegExp(`^Thread, ${n} messages?\\b`) }) : page.getByRole('img', { name: `${n} new comment${n > 1 ? 's' : ''}`, exact: true });
  await expect(said).toBeVisible();
}

export const cardOn = (page: Page, word: string) => page.getByRole('article', { name: `Thread on “${word}”` });

export const barBottom = (page: Page) => page.getByRole('banner').evaluate((e) => e.getBoundingClientRect().bottom);

// Whether word's passage is in the part of the window the review bar leaves.
export async function passageShows(page: Page, word: string) {
  const [{ top }, under] = [await wordAt(page, word), await barBottom(page)];
  return top >= under && top < page.viewportSize()!.height - 20;
}

// Clicks the preview of the thread on word where it is, once the cards rest: a locator's click on one still sliding
// scrolls the page as it tries again.
export async function clickCard(page: Page, word: string) {
  const comment = cardOn(page, word).locator('li.comment').first();
  await comment.scrollIntoViewIfNeeded();
  await page.locator('.threads-column').evaluate((column) =>
    Promise.all(column.getAnimations({ subtree: true }).map((a) => a instanceof CSSTransition && a.finished.catch(() => undefined))),
  );
  await comment.click();
}

// Scrolls a desktop's open card by by, down with it positive, as far as it goes.
export const scrollCard = (page: Page, by: number) => page.locator('.column-box.held').evaluate((box, by) => box.scrollBy({ top: by, behavior: 'instant' }), by);

// Waits until neither the page nor the thread has scrolled or slid for a few frames.
export async function still(page: Page) {
  const at = () =>
    page.evaluate(
      () =>
        new Promise<boolean>((done) => {
          const thread = document.querySelector('.sheet, .column-box.held, article.active');
          // A held card moves in its box, which doesn't.
          const card = document.querySelector('article.active');
          const now = () => `${window.scrollY} ${thread?.scrollTop} ${thread?.getBoundingClientRect().top} ${card?.getBoundingClientRect().top}`;
          const before = now();
          const after = (frames: number) => void requestAnimationFrame(() => (frames > 1 ? after(frames - 1) : done(now() === before)));
          after(8);
        }),
    );
  await expect.poll(at).toBe(true);
}

// A mark that showed where a passage was: beside the line, or the badge of a phone's marker.
interface Mark {
  badge: boolean;
  icon: string;
  y: number;
  // How far the page was scrolled then.
  scroll: number;
  right: number;
  opacity: string;
  // Whether it moves or fades, and the icon of the thread's button with it.
  moves: boolean;
  button: { pulses: boolean; moves: boolean };
  // How long it showed, in ms, once it's gone.
  for?: number;
}

// Records each mark as it shows, which it does for a moment, and what a screen reader hears of it.
export async function watchMarks(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { marks: Mark[]; heard: string[] };
    w.marks = [];
    w.heard = [];
    let on: { el: Element; mark: Mark; at: number } | undefined;
    let said = '';
    const moves = (el: Element | null) => !!el && el.getAnimations().length > 0;
    new MutationObserver(() => {
      const says = [...document.querySelectorAll('[role=status]')].map((s) => s.textContent).find((t) => t.includes('passage was removed')) ?? '';
      if (says && says !== said) w.heard.push(says);
      said = says;
      const el = document.querySelector('.lost-mark, .markers .badge.pulse');
      if (el === (on?.el ?? null)) return;
      if (on) on.mark.for = performance.now() - on.at;
      on = undefined;
      if (!el) return;
      const { top, height, right } = el.getBoundingClientRect();
      const icon = document.querySelector('button[aria-keyshortcuts=g] svg');
      const mark: Mark = {
        badge: el.matches('.badge'),
        icon: el.querySelector('svg')!.getAttribute('class')!,
        y: top + height / 2,
        scroll: window.scrollY,
        right,
        opacity: getComputedStyle(el).opacity,
        moves: moves(el),
        button: { pulses: !!icon?.matches('.broken-link.pulse'), moves: moves(icon) },
      };
      w.marks.push(mark);
      on = { el, mark, at: performance.now() };
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

export const marks = (page: Page) => page.evaluate(() => (window as unknown as { marks: Mark[] }).marks);
export const heard = (page: Page) => page.evaluate(() => (window as unknown as { heard: string[] }).heard);

// Waits for the nth mark to have shown and gone.
export async function marked(page: Page, n: number) {
  await expect.poll(async () => (await marks(page)).filter((m) => m.for !== undefined).length).toBe(n);
  return (await marks(page))[n - 1];
}

// Takes the point a detached thread's passage was at out of the daemon's store. Only a store upgraded from
// before points were recorded has such a thread, which keeps none in the versions after.
export function forgetPoint(thread: string) {
  const db = new DatabaseSync(path.join(process.env.SHIT_E2E_RUNTIME_DIR!, 'data', 'shit', 'shit.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const { changes } = db.prepare('UPDATE thread_placements SET lost_at = NULL WHERE thread_id = ? AND lost_at IS NOT NULL').run(Number(thread));
  db.close();
  expect(changes).toBe(1);
}
