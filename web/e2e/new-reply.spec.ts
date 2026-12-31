import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { shit } from './agent';
import { bundle, loadBundle } from './bundle';
import { openThread, press, sheetActions, unreadStepper } from './comments';
import { agentThread, allCame, lines, openReview, openShared, spec, still } from './passages';
import { fromChip, versionChip } from './reviewBar';
import type {} from './shared-review-page';

// A reply that comes in the open thread: shown at once with the thread's end in view, and pointed at from further up,
// where the lines being read stay.

let code: string;
let sharedCode: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
  sharedCode = await bundle('shared-review-page.tsx');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const WORD = 'expires';
const threadOf = (page: Page, isMobile: boolean, on = WORD) => (isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: `Thread on “${on}”` }));
const toast = (page: Page) => page.locator('.toast');
const button = (page: Page) => page.getByRole('button', { name: /^(New reply|\d+ new replies)$/ });
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
const comment = (page: Page, text: string) => page.locator('article.active li.comment', { hasText: text });

async function dismissToast(page: Page, isMobile: boolean) {
  await expect(toast(page)).toBeVisible();
  await press(toast(page).getByRole('button', { name: 'Dismiss' }), isMobile);
  await expect(toast(page)).toHaveCount(0);
}

// Opens a review with a thread the agent opened, with replies, which 6 make longer than the window.
async function openLong(page: Page, isMobile: boolean, replies = 6) {
  const review = await openReview(page, code, work);
  const id = await agentThread(review, WORD, replies);
  await allCame(page, isMobile, replies + 1);
  await dismissToast(page, isMobile);
  await reopen(page, isMobile);
  await expect(threadOf(page, isMobile)).toContainText(replies ? `Reply ${replies} on ${WORD}, line 5.` : `About ${WORD}`);
  await still(page);
  return { review, id };
}

async function reopen(page: Page, isMobile: boolean) {
  const at = isMobile ? page.getByRole('button', { name: /^(Resolved t|T)hread,/ }).last() : threadOf(page, false).locator('li.comment').first();
  await openThread(page, () => press(at, isMobile));
  await expect(page.locator('article.active')).toBeVisible();
}

// Scrolls the open thread, as the owner does, until its last comment ends by px under what shows of it.
async function endBelow(page: Page, by: number) {
  await page.evaluate((by) => {
    const card = document.querySelector('article.active')!;
    const box = card.closest('.sheet, .column-box.held')!;
    box.scrollBy({ top: card.querySelector('.comments')!.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom - by, behavior: 'instant' });
  }, by);
  await still(page);
}

// Sends the reply typed in the open thread without scrolling to its box.
async function sendReply(page: Page, isMobile: boolean, thread = threadOf(page, isMobile)) {
  if (isMobile) return press(sheetActions(page, thread, true).getByRole('button', { name: 'Reply' }), true);
  await thread.getByRole('textbox', { name: 'Reply' }).evaluate((e: HTMLElement) => e.focus({ preventScroll: true }));
  await page.keyboard.press('Control+Enter');
}

const readFurtherUp = (page: Page) => endBelow(page, 500);
const toEnd = (page: Page) => endBelow(page, -4);

// Where the comments and the doc are in the window.
const places = (page: Page) => page.evaluate(() => [window.scrollY, ...[...document.querySelectorAll('article.active li.comment')].slice(0, 5).map((c) => c.getBoundingClientRect().top)]);

// Whether the first line of the comment holding text shows in the thread. Not one just drawn anew, which is in no box.
async function firstLineShows(page: Page, text: string) {
  const at = await comment(page, text)
    .locator('p:not(.comment-meta)')
    .first()
    .evaluate((p) => ({ top: p.getBoundingClientRect().top, bottom: p.closest('.sheet, .column-box.held')?.getBoundingClientRect().bottom ?? 0 }));
  return at.top > 40 && at.top + 15 < at.bottom;
}

// Records the comments that glow from here on, by the start of their text.
async function watchGlows(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { glowed: string[] };
    w.glowed = [];
    document.addEventListener('animationstart', (e) => {
      const li = e.target instanceof Element ? e.target.closest('li.comment.glow') : null;
      if (li && e.animationName.startsWith('glow')) w.glowed.push(li.querySelector('.comment-text')!.textContent!.trim());
    });
  });
}
const glowed = (page: Page) => page.evaluate(() => (window as unknown as { glowed: string[] }).glowed);

// Records whether the button or a toast ever shows from here on, as either may go by itself.
async function watchNotices(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { noticed: string[] };
    w.noticed = [];
    new MutationObserver(() => {
      for (const what of ['.new-below .shows', '.toast']) if (document.querySelector(what)) w.noticed.push(what);
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
}
const noticed = (page: Page) => page.evaluate(() => (window as unknown as { noticed: string[] }).noticed);

for (const replies of [0, 6]) {
  test(`with the end of a thread of ${replies} replies in view, each reply is scrolled into view and glows, also in quick succession, with no toast or button`, async ({ page, isMobile }) => {
    const { review, id } = await openLong(page, isMobile, replies);
    if (replies) await toEnd(page);
    await watchGlows(page);
    await watchNotices(page);
    const texts = ['One more thing.', 'And another.', 'The last.'];
    for (const text of texts) await shit('reply', review, id, text);
    for (const text of texts) await expect(comment(page, text)).toHaveCount(1);
    await expect.poll(() => firstLineShows(page, 'The last.')).toBe(true);
    await still(page);
    expect(await firstLineShows(page, 'The last.')).toBe(true);
    await expect.poll(async () => new Set(await glowed(page))).toEqual(new Set(texts));
    expect(await noticed(page)).toEqual([]);
  });
}

// Has the owner scroll back by px as soon as the page's next scroll moves the thread.
async function cutNextScroll(page: Page, by: number) {
  await page.evaluate((by) => {
    const w = window as unknown as { cut: boolean };
    w.cut = false;
    const box = document.querySelector('article.active')!.closest('.sheet, .column-box.held');
    const cut = (e: Event) => {
      if (e.target !== (box ?? document)) return;
      window.removeEventListener('scroll', cut, true);
      (box ?? window).scrollBy({ top: -by, behavior: 'instant' });
      w.cut = true;
    };
    window.addEventListener('scroll', cut, true);
  }, by);
}
const wasCut = (page: Page) => page.evaluate(() => (window as unknown as { cut: boolean }).cut);

test('a reply whose scroll into view the owner cuts short has the button, which goes to it', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  await toEnd(page);
  await cutNextScroll(page, 400);
  await shit('reply', review, id, lines('Missed'));
  await expect.poll(() => wasCut(page)).toBe(true);
  await expect(button(page)).toHaveText('New reply');
  expect(await firstLineShows(page, 'Missed')).toBe(false);
  await press(button(page), isMobile);
  await expect.poll(() => firstLineShows(page, 'Missed')).toBe(true);
  await expect(button(page)).toBeHidden();
});

test('once the owner cuts short the scroll to their own reply, the agent’s next one moves nothing and brings the button', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  const thread = threadOf(page, isMobile);
  await thread.getByRole('textbox', { name: 'Reply' }).fill('From here.');
  await readFurtherUp(page);
  await cutNextScroll(page, 300);
  await sendReply(page, isMobile);
  await expect.poll(() => wasCut(page)).toBe(true);
  await expect(comment(page, 'From here.')).toHaveCount(1);
  await still(page);
  const before = await places(page);
  await shit('reply', review, id, 'One more thing.');
  await expect(button(page)).toHaveText('New reply');
  await still(page);
  expect(await places(page)).toEqual(before);
});

test('a reply being typed that is longer than what shows of the thread keeps the owner at its end', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  const reply = threadOf(page, isMobile).getByRole('textbox', { name: 'Reply' });
  await reply.fill(Array.from({ length: 30 }, (_, i) => `Typed ${i}`).join('\n'));
  await endBelow(page, -200);
  await watchNotices(page);
  await shit('reply', review, id, 'One more thing.');
  await expect(comment(page, 'One more thing.')).toHaveCount(1);
  await expect.poll(() => firstLineShows(page, 'One more thing.')).toBe(true);
  expect(await noticed(page)).toEqual([]);
});

test('with the end out of view, replies move nothing: a toast shows and a button counts them, which goes to the first, that glows, and goes with the toast; one that comes later brings it back', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  await readFurtherUp(page);
  await watchGlows(page);
  const before = await places(page);
  await shit('reply', review, id, lines('The first'));
  await expect(button(page)).toHaveText('New reply');
  await expect(toast(page)).toContainText('answered a thread');
  await shit('reply', review, id, lines('The second'));
  await expect(button(page)).toHaveText('2 new replies');
  await still(page);
  expect(await places(page)).toEqual(before);
  expect(await glowed(page)).toEqual([]);

  // Over the thread, at the bottom of what shows of it, and not said by itself.
  const [pill, bottom] = [(await button(page).boundingBox())!, await page.evaluate(() => document.querySelector('.sheet')?.getBoundingClientRect().bottom ?? window.innerHeight)];
  expect(bottom - pill.y - pill.height).toBeCloseTo(12, 0);
  expect(await button(page).evaluate((b) => !!b.closest('[role=status], [aria-live]'))).toBe(false);

  const doc = await scrollY(page);
  await press(button(page), isMobile);
  await expect.poll(() => firstLineShows(page, 'The first, line 1.')).toBe(true);
  await expect(button(page)).toBeHidden();
  await expect(toast(page)).toHaveCount(0);
  await expect.poll(() => glowed(page)).toEqual([expect.stringContaining('The first, line 1.')]);
  expect(await scrollY(page)).toBe(doc);

  await readFurtherUp(page);
  await expect(button(page)).toBeHidden();
  await shit('reply', review, id, lines('The third'));
  await expect(button(page)).toBeVisible();
});

test('the button counts all that haven’t shown once another reply comes after it went', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  await readFurtherUp(page);
  // Each longer than what shows of the thread.
  const long = (what: string) => Array.from({ length: 40 }, (_, i) => `${what}, line ${i + 1}.`).join('\n\n');
  for (const what of ['The first', 'The second']) await shit('reply', review, id, isMobile ? long(what) : [long(what), '```', ...Array(5).fill('x'), '```'].join('\n'));
  await expect(button(page)).toHaveText('2 new replies');
  // Until only the first one's first lines show.
  await page.evaluate(() => {
    const first = [...document.querySelectorAll('article.active li.comment')].at(-2)!;
    const box = first.closest('.sheet, .column-box.held');
    const bottom = box ? box.getBoundingClientRect().bottom : window.innerHeight;
    (box ?? window).scrollBy({ top: first.getBoundingClientRect().top - bottom + 90, behavior: 'instant' });
  });
  await expect(button(page)).toBeHidden();
  await expect(toast(page)).toHaveCount(0);
  await shit('reply', review, id, 'The third.');
  await expect(button(page)).toHaveText('2 new replies');
});

test('a tap on a toast about the open thread alone scrolls it to the first reply that hasn’t shown, the doc and a sheet at full screen staying', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  if (isMobile) await press(threadOf(page, true).getByRole('button', { name: 'Full screen' }), true);
  await readFurtherUp(page);
  await shit('reply', review, id, lines('The first'));
  await expect(toast(page)).toContainText('answered a thread');
  await watchGlows(page);
  const doc = await scrollY(page);
  await press(toast(page).getByRole('button', { name: /answered a thread/ }), isMobile);
  await expect.poll(() => firstLineShows(page, 'The first, line 1.')).toBe(true);
  await expect.poll(() => glowed(page)).toEqual([expect.stringContaining('The first, line 1.')]);
  await still(page);
  expect(await scrollY(page)).toBe(doc);
  if (isMobile) await expect(threadOf(page, true)).toHaveClass(/\bfull\b/);
});

for (const how of ['closing', 'resolving', 'opening another from'] as const) {
  test(`a reply that hasn’t shown stays unread after ${how} its thread, and one that has doesn’t`, async ({ page, isMobile }) => {
    test.skip(how === 'resolving' && !isMobile, 'a desktop’s Resolve is under the thread’s last reply, which shows on the way to it');
    const { review, id } = await openLong(page, isMobile);
    if (how === 'opening another from') {
      await agentThread(review, 'Redis', 0);
      await dismissToast(page, isMobile);
    }
    const thread = threadOf(page, isMobile);
    const leave = async () => {
      // A desktop's Close is under the last reply too: a click on it scrolls there first, and the reply shows.
      if (how === 'closing') return isMobile ? press(thread.getByRole('button', { name: 'Close' }), true) : page.keyboard.press('Escape');
      if (how === 'opening another from') {
        const other = isMobile ? thread : page.getByRole('article', { name: 'Thread on “Redis”' });
        // Under the open card on a desktop.
        await openThread(page, () => (isMobile ? press(thread.getByRole('button', { name: 'Previous' }), true) : page.keyboard.press('k')));
        await expect(page.locator('article.active')).toContainText('About Redis');
        return press(other.getByRole('button', { name: 'Close' }), isMobile);
      }
      await press(sheetActions(page, thread, isMobile).getByRole('button', { name: 'Resolve' }), isMobile);
    };
    await toEnd(page);
    await shit('reply', review, id, 'Shown.');
    await expect.poll(() => firstLineShows(page, 'Shown.')).toBe(true);
    await readFurtherUp(page);
    await shit('reply', review, id, 'Not shown.');
    await expect(button(page)).toBeVisible();
    await leave();
    await expect(page.locator('article.active')).toHaveCount(0);
    await expect(unreadStepper(page, isMobile)).toContainText('Unread 1');
    if (isMobile) await expect(page.getByRole('button', { name: /^(Resolved t|T)hread,.*new reply/ })).toBeVisible();
    else await expect(thread.getByRole('img', { name: '1 new reply' })).toBeVisible();
    await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
    await expect(page.getByRole('tab', { name: 'New (1)' })).toBeVisible();
    if (isMobile) await press(page.getByRole('dialog', { name: 'All threads' }).getByRole('button', { name: 'Close' }), true);
    else await page.keyboard.press('Escape');

    // Opening it reads all it holds.
    await reopen(page, isMobile);
    await press(thread.getByRole('button', { name: 'Close' }), isMobile);
    await expect(page.locator('article.active')).toHaveCount(0);
    await expect(unreadStepper(page, isMobile)).toHaveCount(0);
  });
}

test('a tap on the open thread’s own passage leaves a reply that hasn’t shown unread', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'on a desktop it takes the owner to the reply box, past the reply');
  const { review, id } = await openLong(page, isMobile);
  await readFurtherUp(page);
  await shit('reply', review, id, 'Not shown.');
  await expect(button(page)).toBeVisible();
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  await expect(button(page)).toBeVisible();
  await press(threadOf(page, true).getByRole('button', { name: 'Close' }), true);
  await expect(unreadStepper(page, isMobile)).toContainText('Unread 1');
});

// What takes the thread out of sight, and what brings it back.
const covers: Record<string, { on: 'desktop' | 'phone' | 'both'; cover: (page: Page, isMobile: boolean) => Promise<void>; uncover: (page: Page, isMobile: boolean) => Promise<void> }> = {
  'the list': {
    on: 'desktop',
    cover: (page) => page.getByRole('button', { name: /^Threads \(/ }).click(),
    uncover: (page) => page.keyboard.press('Escape'),
  },
  'the versions': {
    on: 'desktop',
    cover: (page) => fromChip(page, 'All versions', false),
    uncover: (page) => page.keyboard.press('Escape'),
  },
  'an older version': {
    on: 'both',
    cover: async (page, isMobile) => {
      await fromChip(page, /^v1\b/, isMobile);
      await expect(page.getByRole('button', { name: 'Back to latest' })).toBeVisible();
    },
    uncover: (page, isMobile) => press(page.getByRole('button', { name: 'Back to latest' }), isMobile),
  },
  'its minimized sheet': {
    on: 'phone',
    cover: (page) => press(threadOf(page, true).getByRole('button', { name: 'Minimize' }), true),
    uncover: (page) => press(threadOf(page, true).getByRole('button', { name: 'Expand' }), true),
  },
};

for (const [what, { on, cover, uncover }] of Object.entries(covers)) {
  test(`a reply that comes while the thread is under ${what} has the button once it shows again, unless its end is in view then`, async ({ page, isMobile }) => {
    test.skip(on !== 'both' && (on === 'phone') !== isMobile);
    const { review, id } = await openLong(page, isMobile);
    writeFileSync(path.join(work, 'plan.md'), spec.replace('for speed', 'for more speed'));
    await expect(versionChip(page)).toHaveClass(/\bnew\b/);
    // About the change, out of view, which a reply's would join.
    await dismissToast(page, isMobile);
    await readFurtherUp(page);
    await cover(page, isMobile);
    await expect(page.locator('article.active')).toBeHidden();
    await shit('reply', review, id, 'Out of sight.');
    // Its toast shows on the latest version only.
    if (what === 'an older version') await expect(page.locator('article.active')).toContainText('Out of sight.');
    else await expect(toast(page)).toContainText('answered a thread');
    await uncover(page, isMobile);
    await expect(button(page)).toHaveText('New reply');

    await toEnd(page);
    await expect(button(page)).toBeHidden();
    await expect(toast(page)).toHaveCount(0);
    await cover(page, isMobile);
    await expect(page.locator('article.active')).toBeHidden();
    await shit('reply', review, id, 'And again.');
    if (what === 'an older version') await expect(page.locator('article.active')).toContainText('And again.');
    else await expect(toast(page)).toContainText('answered a thread');
    await uncover(page, isMobile);
    await expect(page.locator('article.active')).toBeVisible();
    await toEnd(page);
    await expect(button(page)).toBeHidden();
    await expect(toast(page)).toHaveCount(0);
  });
}

for (const end of ['out of', 'in'] as const) {
  test(`a reply that came while the page was disconnected, the thread’s end ${end} view, scrolls and glows nothing and brings no toast`, async ({ page, isMobile }) => {
    // While cut, no connection opens; cutting closes the one there is.
    let cut = false;
    const drops: (() => void)[] = [];
    await page.routeWebSocket(/.*/, (ws) => {
      if (cut) return void ws.close();
      const server = ws.connectToServer();
      drops.push(() => {
        void ws.close();
        void server.close();
      });
    });
    const { review, id } = await openLong(page, isMobile);
    if (end === 'in') await toEnd(page);
    else await readFurtherUp(page);
    await watchGlows(page);
    const before = await places(page);
    cut = true;
    for (const drop of drops) drop();
    await shit('reply', review, id, lines('Meanwhile'));
    await expect(comment(page, 'Meanwhile')).toHaveCount(0);
    cut = false;
    await expect(comment(page, 'Meanwhile')).toHaveCount(1, { timeout: 20_000 });
    if (end === 'out of') await expect(button(page)).toHaveText('New reply');
    await still(page);
    expect(await places(page)).toEqual(before);
    expect(await glowed(page)).toEqual([]);
    await expect(toast(page)).toHaveCount(0);
    // At the end, the reply took the reply box's place, its first line in view.
    if (end === 'in') await expect(button(page)).toBeVisible({ visible: !(await firstLineShows(page, 'Meanwhile, line 1.')) });
  });
}

test('the owner’s own reply shows wherever the thread was, and reads the others; one from another device only shows with the end in view', async ({ page, isMobile, browser }) => {
  const { review, id } = await openLong(page, isMobile);
  const thread = threadOf(page, isMobile);
  await thread.getByRole('textbox', { name: 'Reply' }).fill('From here.');
  await readFurtherUp(page);
  await shit('reply', review, id, 'Not shown.');
  await expect(button(page)).toBeVisible();
  await sendReply(page, isMobile);
  await expect.poll(() => firstLineShows(page, 'From here.')).toBe(true);
  await expect(button(page)).toBeHidden();
  await expect(toast(page)).toHaveCount(0);
  await still(page);

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, baseURL: test.info().project.use.baseURL });
  try {
    const other = await context.newPage();
    await openShared(other, code, review);
    const card = other.getByRole('article', { name: `Thread on “${WORD}”` });
    await openThread(other, () => card.locator('li.comment').first().click());
    const say = async (text: string) => {
      await card.getByRole('textbox', { name: 'Reply' }).fill(text);
      await card.locator('form').getByRole('button', { name: 'Reply', exact: true }).click();
      await expect(comment(page, text)).toHaveCount(1);
    };
    await readFurtherUp(page);
    await watchNotices(page);
    const before = await places(page);
    await say('From afar.');
    await still(page);
    expect(await places(page)).toEqual(before);
    await toEnd(page);
    await say('From afar again.');
    await expect.poll(() => firstLineShows(page, 'From afar again.')).toBe(true);
    expect(await noticed(page)).toEqual([]);
  } finally {
    await context.close();
  }
});

// Opens a thread longer than the window of a shared review, as its owner or as a guest.
async function openLongShared(page: Page, isMobile: boolean, guest: boolean) {
  await loadBundle(page, sharedCode);
  await page.evaluate((guest) => window.sharedReview.show({ guest, ana: 'Ana', owner: 'Sam', replies: 6 }), guest);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
  const thread = threadOf(page, isMobile, 'counted in Redis');
  const at = isMobile ? page.getByRole('button', { name: /^Thread,/ }).first() : thread.locator('li.comment').first();
  await openThread(page, () => press(at, isMobile));
  await expect(page.locator('article.active')).toContainText('Reply 6.');
  await still(page);
  return thread;
}

test('a guest’s reply out of view has the button too, and is read once scrolled to', async ({ page, isMobile }) => {
  const thread = await openLongShared(page, isMobile, false);
  await readFurtherUp(page);
  await page.evaluate(() => window.sharedReview.replies('Bo', 'From Bo.'));
  await expect(button(page)).toHaveText('New reply');
  await toEnd(page);
  await expect(button(page)).toBeHidden();
  await press(thread.getByRole('button', { name: 'Close' }), isMobile);
  await expect(page.locator('article.active')).toHaveCount(0);
  // The other thread's, which nobody opened.
  await expect(unreadStepper(page, isMobile)).toContainText('Unread 1');
});

test('a guest’s own reply shows wherever the thread was', async ({ page, isMobile }) => {
  const thread = await openLongShared(page, isMobile, true);
  await thread.getByRole('textbox', { name: 'Reply' }).fill('From here.');
  await readFurtherUp(page);
  await sendReply(page, isMobile, thread);
  await expect.poll(() => firstLineShows(page, 'From here.')).toBe(true);
});

test('the agent resolving the open thread without a reply, its end out of view, brings no toast', async ({ page, isMobile }) => {
  const { review, id } = await openLong(page, isMobile);
  await readFurtherUp(page);
  await watchNotices(page);
  await shit('resolve', review, id);
  await expect(threadOf(page, isMobile).getByText(/^Resolved by/)).toHaveCount(1);
  await still(page);
  expect(await noticed(page)).toEqual([]);
});

test('with reduced motion the button shows and goes without moving or fading', async ({ page, isMobile }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { review, id } = await openLong(page, isMobile);
  const drawn = () => page.locator('.new-below button').evaluate((e) => [getComputedStyle(e).transitionDuration, getComputedStyle(e).translate]);
  const hidden = await drawn();
  expect(hidden[0]).toBe('0s');
  await readFurtherUp(page);
  await shit('reply', review, id, 'One more thing.');
  await expect(button(page)).toBeVisible();
  expect(await drawn()).toEqual(hidden);
});

test('on a phone, the button covers neither the round buttons nor a toast, at the open height and at full screen', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s toast is over the doc, and its card has no round buttons');
  await page.setViewportSize({ width: 360, height: 740 });
  const { review, id } = await openLong(page, isMobile);
  const sheet = threadOf(page, true);
  const apart = async (of: Locator) => {
    const [a, b] = [(await button(page).boundingBox())!, (await of.boundingBox())!];
    return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  };
  for (const height of ['open', 'full']) {
    if (height === 'full') await press(sheet.getByRole('button', { name: 'Full screen' }), true);
    await readFurtherUp(page);
    for (let i = 1; i <= 2; i++) await shit('reply', review, id, lines(`At ${height}, ${i}`));
    await expect(comment(page, `At ${height}, 2, line 1.`)).toHaveCount(1);
    await expect(button(page)).toBeVisible();
    await expect(toast(page)).toBeVisible();
    // Not while it still rises from below the button.
    await toast(page).evaluate((t) => Promise.all(t.getAnimations().map((a) => a.finished)));
    await expect.poll(() => apart(toast(page))).toBe(true);
    // Where they are whether or not they show.
    for (const round of await sheet.locator('.sheet-jumps button').all()) expect(await apart(round)).toBe(true);
    await dismissToast(page, true);
    await expect.poll(async () => (await sheet.evaluate((s) => s.getBoundingClientRect().bottom)) - (await button(page).evaluate((b) => b.getBoundingClientRect().bottom))).toBeCloseTo(12, 0);
    await press(button(page), true);
    await expect(button(page)).toBeHidden();
  }
});
