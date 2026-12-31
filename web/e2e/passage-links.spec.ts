import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { shit } from './agent';
import { bundle } from './bundle';
import { openThread, press, pressOverFrame, select, sheetActions, wordAt } from './comments';
import { agentThread, allCame, filler, heard, marked, marks, openReview, scrollCard, spec, still, watchMarks } from './passages';
import { needsRelease } from './release';

// Following the links to passages and headings in a thread's comments, with the thread left in place, on a desktop
// and a phone.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(() => {
  needsRelease('1.3.0');
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const ATTEMPTS = 'at most 3 attempts';
const WAIT = 'thirty seconds';
// The doc once the agent edited it, for a comment on "expires": what it changed is far from that and from each other.
const edited = spec.replace('Filler paragraph 10.', `A call has ${ATTEMPTS} now.`).replace('Filler paragraph 85.', `Each waits ${WAIT} for an answer.`);
const both = `Capped the [retry budget](shit:passage "${ATTEMPTS}") and [the wait](shit:passage "${WAIT}").`;

const write = (source: string, name = 'plan.md') => writeFileSync(path.join(work, name), source);
const doc = (page: Page) => page.frameLocator('iframe.doc-frame');
const threadOf = (page: Page, isMobile: boolean, word = 'expires') => (isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: `Thread on “${word}”` }));
const linkIn = (page: Page, isMobile: boolean, name: string) => threadOf(page, isMobile).getByRole('link', { name });
const entries = (page: Page) => page.evaluate(() => window.history.length);

const topOf = (page: Page, isMobile: boolean, name: string) => linkIn(page, isMobile, name).evaluate((e) => e.getBoundingClientRect().top);

// Whether text of the doc is in the part of the window nothing covers.
async function shows(page: Page, isMobile: boolean, text: string) {
  const bar = (await page.getByRole('banner').boundingBox())!;
  const sheet = isMobile ? await threadOf(page, isMobile).boundingBox() : null;
  const { y } = await wordAt(page, text);
  return y > bar.y + bar.height && y < (sheet?.y ?? page.viewportSize()!.height);
}

// Follows a link where it is: a locator's click may first scroll the page.
async function follow(page: Page, isMobile: boolean, name: string) {
  const { x, y, width, height } = (await linkIn(page, isMobile, name).boundingBox())!;
  if (isMobile) await page.touchscreen.tap(x + width / 2, y + height / 2);
  else await page.mouse.click(x + width / 2, y + height / 2);
}

// Records the text each followed passage's strokes are drawn over, which last a moment.
async function watchGlows(page: Page) {
  await doc(page)
    .locator('body')
    .evaluate(() => {
      const w = window as unknown as { glowed: string[] };
      w.glowed = [];
      new MutationObserver(() => {
        const strokes = [...document.querySelectorAll('.marker.followed')].map((s) => s.getBoundingClientRect());
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n && strokes.length; n = walker.nextNode()) {
          for (const m of n.textContent!.matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(n, m.index);
            range.setEnd(n, m.index + m[0].length);
            const r = range.getBoundingClientRect();
            const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
            if (!w.glowed.includes(m[0]) && strokes.some((s) => x > s.left && x < s.right && y > s.top && y < s.bottom)) w.glowed.push(m[0]);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
}

// The words that lit up since it was last asked.
const glowed = (page: Page) =>
  doc(page)
    .locator('body')
    .evaluate(() => (window as unknown as { glowed: string[] }).glowed.splice(0).join(' '));

// Notes whether a followed passage lights up in the docs' frames page loads from now on.
const watchFollowed = (page: Page) =>
  page.addInitScript(() => new MutationObserver(() => ((window as unknown as { followed: boolean }).followed ||= !!document.querySelector('.marker.followed'))).observe(document, { childList: true, subtree: true }));
const followed = async (page: Page) => (await Promise.all(page.frames().map((f) => f.evaluate(() => (window as unknown as { followed?: boolean }).followed).catch(() => false)))).some(Boolean);

async function glows(page: Page, text: string) {
  let all = '';
  await expect.poll(async () => (all += await glowed(page))).toBe(text);
}

// Dismisses the toast about the agent's edit and reply, which may be over a link.
async function dismissToast(page: Page, isMobile: boolean) {
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  await press(dismiss, isMobile);
  await expect(dismiss).toHaveCount(0);
}

// Waits until nothing moves, nor glows as a new version's changes do when it arrives, nor lights up.
async function settled(page: Page) {
  await still(page);
  await expect(doc(page).locator('.marker:is(.word-glow, .followed)')).toHaveCount(0);
  await glowed(page);
}

// The agent edits the doc and says so in its thread on "expires", linking both passages, and the owner opens the
// thread and scrolls to that reply.
async function openLinking(page: Page, isMobile: boolean, { reply = both, source = edited, replies = 5 } = {}) {
  const review = await openReview(page, code, work);
  const id = await agentThread(review, 'expires', replies);
  write(source);
  const said = await shit('reply', review, id, reply);
  await expect(doc(page).getByText(ATTEMPTS)).toBeAttached();
  const thread = threadOf(page, isMobile);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  await allCame(page, isMobile, replies + 2);
  if (!isMobile) await expect(linkIn(page, isMobile, 'retry budget')).toBeAttached();
  await dismissToast(page, isMobile);
  await openThread(page, () => (isMobile ? marker.tap() : thread.locator('li.comment').first().click()));
  await expect(linkIn(page, isMobile, 'retry budget')).toBeVisible();
  // Mid-window on a desktop, whose bar and window's end cover none of it.
  if (!isMobile) await scrollCard(page, (await topOf(page, isMobile, 'retry budget')) - 400);
  else await linkIn(page, isMobile, 'retry budget').evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await watchGlows(page);
  await settled(page);
  return { review, id, said };
}

test('two links of the agent’s reply each bring their text into view and light it up, the thread’s lines staying at their height, and the thread’s button goes back', async ({ page, isMobile }) => {
  const { said } = await openLinking(page, isMobile);
  expect(said).toMatch(/Passage \d+ on line \d+/);
  const [top, length, url] = [await topOf(page, isMobile, 'retry budget'), await entries(page), page.url()];
  const box = isMobile ? await threadOf(page, isMobile).boundingBox() : undefined;

  for (const [name, text] of [
    ['retry budget', ATTEMPTS],
    ['the wait', WAIT],
  ]) {
    expect(await shows(page, isMobile, text)).toBe(false);
    await follow(page, isMobile, name);
    await expect.poll(() => shows(page, isMobile, text)).toBe(true);
    await glows(page, text);
    await still(page);
    expect(Math.abs((await topOf(page, isMobile, 'retry budget')) - top)).toBeLessThanOrEqual(1.5);
    await settled(page);
  }

  expect(await shows(page, isMobile, 'expires')).toBe(false);
  const back = threadOf(page, isMobile).getByRole('button', { name: 'Go to passage' });
  const { x, y, width, height } = (await back.boundingBox())!;
  if (isMobile) await back.tap();
  else await page.mouse.click(x + width / 2, y + height / 2);
  await expect.poll(() => shows(page, isMobile, 'expires')).toBe(true);
  await still(page);
  expect(Math.abs((await topOf(page, isMobile, 'retry budget')) - top)).toBeLessThanOrEqual(1.5);
  if (isMobile) expect(await threadOf(page, isMobile).boundingBox()).toEqual(box);
  expect(await entries(page)).toBe(length);
  expect(page.url()).toBe(url);
});

test('a link followed while another’s text lights up drops it for its own, which closing the thread or following a heading’s link drops', async ({ page, isMobile }) => {
  await page.clock.install();
  await openLinking(page, isMobile, { source: `${edited}\n## Endings\n`, reply: `${both}\n\nSee [the end](#endings).` });
  // From here the page's clock moves only as the test moves it, so nothing that lights up ends by itself.
  await page.clock.pauseAt(Date.now() + 60_000);
  const strokes = doc(page).locator('.marker.followed');

  await follow(page, isMobile, 'retry budget');
  await expect(strokes).toHaveCount(1);
  await glows(page, ATTEMPTS);
  await page.clock.runFor(600);
  await expect(strokes).toHaveCount(1);
  await follow(page, isMobile, 'the wait');
  await glows(page, WAIT);
  await expect(strokes).toHaveCount(1);
  await page.clock.runFor(600);
  await expect(strokes).toHaveCount(1);

  await follow(page, isMobile, 'the end');
  await expect(strokes).toHaveCount(0);

  await follow(page, isMobile, 'the wait');
  await expect(strokes).toHaveCount(1);
  await press(threadOf(page, isMobile).getByRole('button', { name: 'Close' }), isMobile);
  await expect(strokes).toHaveCount(0);
});

test('a link goes to its text as the agent edits it, shows broken once it is removed and goes to where it was, and is a link again when it comes back', async ({ page, isMobile }) => {
  await openLinking(page, isMobile);
  const link = linkIn(page, isMobile, 'retry budget');
  const icon = link.locator('svg.broken-link');
  await expect(icon).toHaveCount(0);

  write(edited.replace(ATTEMPTS, 'at most 4 attempts'));
  await expect(doc(page).getByText('at most 4 attempts')).toBeAttached();
  await settled(page);
  await follow(page, isMobile, 'retry budget');
  await expect.poll(() => shows(page, isMobile, 'at most 4 attempts')).toBe(true);
  await expect.poll(() => glowed(page)).toContain('attempts');
  await still(page);

  await follow(page, isMobile, 'the wait');
  await expect.poll(() => shows(page, isMobile, WAIT)).toBe(true);
  write(edited.replace(`A call has ${ATTEMPTS} now.\n\n`, ''));
  await expect(icon).toBeVisible();
  await expect(link).toHaveAccessibleDescription('This text was removed from the doc');
  await expect(link).toHaveAttribute('title', 'This text was removed from the doc');
  await expect(linkIn(page, isMobile, 'the wait').locator('svg')).toHaveCount(0);
  await settled(page);
  await watchMarks(page);
  await follow(page, isMobile, 'retry budget');
  const mark = await marked(page, 1);
  await still(page);
  expect(await shows(page, isMobile, 'Filler paragraph 11.')).toBe(true);
  expect(mark.icon).toContain('broken-link');
  const line = (await wordAt(page, 'Filler paragraph 11.')).y + (await page.evaluate(() => window.scrollY));
  expect(Math.abs(mark.y + mark.scroll - line)).toBeLessThan(6);
  expect(await heard(page)).toEqual(['The passage was removed. The doc is at the place where it was.']);
  expect(await glowed(page)).toBe('');

  write(edited);
  await expect(icon).toHaveCount(0);
  await expect(link).toHaveAccessibleDescription('');
  await settled(page);
  await follow(page, isMobile, 'retry budget');
  await expect.poll(() => shows(page, isMobile, ATTEMPTS)).toBe(true);
  await glows(page, ATTEMPTS);
  expect(await marks(page)).toHaveLength(1);
});

test('a link followed in a preview opens its thread, held with the link where it was', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no previews');
  const review = await openReview(page, code, work);
  const id = await agentThread(review, 'expires', 0);
  write(edited);
  await shit('reply', review, id, both);
  const card = threadOf(page, isMobile);
  await expect(card).toHaveClass(/\bpreview\b/);
  await expect(linkIn(page, isMobile, 'retry budget')).toBeAttached();
  await dismissToast(page, isMobile);
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), (await topOf(page, isMobile, 'retry budget')) - 400);
  await watchGlows(page);
  await settled(page);
  const top = await topOf(page, isMobile, 'retry budget');
  await follow(page, isMobile, 'retry budget');
  await expect.poll(() => shows(page, isMobile, ATTEMPTS)).toBe(true);
  await glows(page, ATTEMPTS);
  await still(page);
  await expect(card).toHaveClass(/\bactive\b/);
  await expect(card.getByRole('textbox', { name: 'Reply' })).toBeAttached();
  await expect(page.locator('.column-box.held')).toBeVisible();
  expect(Math.abs((await topOf(page, isMobile, 'retry budget')) - top)).toBeLessThanOrEqual(1.5);
});

test('a link to a passage of another file opens the file there, and in a new tab a link opens the review at its passage, on its file', async ({ page, isMobile }) => {
  const notes = ['# Notes', '', ...filler(0, 60), 'Sessions move to Memcached.', '', ...filler(60, 40)].join('\n');
  write(notes, 'notes.md');
  const review = await openReview(page, code, work);
  const other = (await shit('comment', '--file', 'notes.md', review, 'Notes', 'See [the move](shit:passage "Memcached").')).match(/Passage (\d+)/)![1];
  const id = await agentThread(review, 'Redis', 0);
  const own = (await shit('reply', review, id, `It is [in the notes](shit:passage/${other}), then [the expiry](shit:passage "an hour").`)).match(/Passage (\d+) on/)![1];
  const thread = threadOf(page, isMobile, 'Redis');
  if (isMobile) await openThread(page, () => page.getByRole('button', { name: /^Thread,/ }).tap());
  const link = (name: string) => thread.getByRole('link', { name });
  await expect(link('in the notes')).toBeVisible();
  const review_ = new URL(page.url()).pathname;

  for (const [name, passage, text, file] of [
    ['the expiry', own, 'an hour', ''],
    ['in the notes', other, 'Memcached', '#file=notes.md'],
  ]) {
    const href = (await link(name).getAttribute('href'))!;
    const tab = await page.context().newPage();
    await watchFollowed(tab);
    await tab.goto(new URL(href, page.url()).href);
    await expect.poll(async () => (await doc(tab).getByText(text).count()) > 0 && (await shows(tab, false, text))).toBe(true);
    const at = new URL(tab.url());
    expect(at.pathname + at.search + at.hash).toBe(`${review_}?passage=${passage}${file}`);
    await expect.poll(() => followed(tab)).toBe(true);
    await tab.close();
  }

  await watchFollowed(page);
  await press(link('in the notes'), isMobile);
  await expect(doc(page).getByRole('heading', { name: 'Notes' })).toBeAttached();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'notes.md');
  await expect.poll(() => shows(page, false, 'Memcached')).toBe(true);
  await expect.poll(() => followed(page)).toBe(true);
});

test('a link the owner wrote to no passage of the review is not followed, and a click says so', async ({ page, isMobile }) => {
  await openReview(page, code, work);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  // Typed, as the box escapes what is pasted in it whole.
  await composer.getByRole('textbox', { name: 'Comment' }).pressSequentially('As [you said](shit:passage/87000).');
  await press(sheetActions(page, composer, isMobile).getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const thread = threadOf(page, isMobile, 'Redis');
  if (isMobile) await pressOverFrame(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  const link = thread.locator('a', { hasText: 'you said' });
  await expect(link).toBeVisible();
  await expect(link).not.toHaveAttribute('href');
  await press(link, isMobile);
  await expect(page.getByRole('status', { name: 'Not in this review' })).toContainText("Passage 87000 isn't in this review");
});

test('a heading link keeps the thread in place, on a phone without minimizing its sheet', async ({ page, isMobile }) => {
  const source = edited.replace('Filler paragraph 5.', '## Retries\n\nThey back off.');
  await openLinking(page, isMobile, { source, reply: `${both}\n\nSee [the section](#retries).` });
  const [top, length, url] = [await topOf(page, isMobile, 'the section'), await entries(page), page.url()];
  const box = isMobile ? await threadOf(page, isMobile).boundingBox() : undefined;
  expect(await shows(page, isMobile, 'Retries')).toBe(false);
  await follow(page, isMobile, 'the section');
  await expect.poll(() => shows(page, isMobile, 'Retries')).toBe(true);
  await still(page);
  expect(Math.abs((await topOf(page, isMobile, 'the section')) - top)).toBeLessThanOrEqual(1.5);
  if (isMobile) {
    await expect(threadOf(page, isMobile)).not.toHaveClass(/\bminimized\b/);
    expect(await threadOf(page, isMobile).boundingBox()).toEqual(box);
  }
  expect(await entries(page)).toBe(length);
  expect(page.url()).toBe(url);
});
