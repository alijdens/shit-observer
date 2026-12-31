import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { bundle } from './bundle';
import { openThread, press, wordAt } from './comments';
import { diagramReported, watchDiagrams } from './diagrams';
import { agentThread, allCame, forgetPoint, heard, marked, marks, openReview, pulses, scrollCard, spec, still, watchMarks } from './passages';

// Going from the open thread to where its passage was, once the agent removed it, on a desktop and a phone.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const GONE = 'The cache expires after an hour.\n\n';
// What starts where the passage was.
const AFTER = 'Filler paragraph 40.';
const BROKEN = 'svg.broken-link';

const threadOf = (page: Page, isMobile: boolean) => (isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “expires”' }));
const goButton = (page: Page, isMobile: boolean) => threadOf(page, isMobile).getByRole('button', { name: 'Go to where it was', exact: true });
const frameBody = (page: Page) => page.frameLocator('iframe.doc-frame').locator('body');
const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

// Opens the thread the agent opened on a passage it then removed from source.
async function openLost(page: Page, isMobile: boolean, { source = spec, replies = 6, point = true, gone = GONE } = {}) {
  const review = await openReview(page, code, work, source);
  const id = await agentThread(review, 'expires', replies);
  await allCame(page, isMobile, replies + 1);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  const last = replies ? `Reply ${replies} on expires, line 5.` : 'About expires';
  if (!isMobile) await expect(threadOf(page, isMobile)).toBeVisible();
  await openThread(page, () => (isMobile ? marker.tap() : threadOf(page, isMobile).locator('li.comment').first().click()));
  await expect(threadOf(page, isMobile)).toContainText(last);
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  if (await dismiss.isVisible()) await press(dismiss, isMobile);
  const without = source.replace(gone, '');
  writeFileSync(path.join(work, 'plan.md'), without);
  await expect(threadOf(page, isMobile)).toContainText('Text removed since');
  // Shown struck for a moment, then closing, which moves what follows.
  await expect(page.frameLocator('iframe.doc-frame').getByText('The cache expires')).toHaveCount(0);
  if (!point) {
    forgetPoint(id);
    writeFileSync(path.join(work, 'plan.md'), `${without}\nAdded later.\n`);
    await expect(page.frameLocator('iframe.doc-frame').getByText('Added later.')).toBeVisible();
  }
  await still(page);
  await watchMarks(page);
}

// Scrolls the doc away from where the passage was, with some of the thread in the window, and returns a line of
// the thread that shows.
async function away(page: Page, isMobile: boolean) {
  const thread = threadOf(page, isMobile);
  if (isMobile) {
    await thread.evaluate((s) => (s.scrollTop = (s.scrollHeight - s.clientHeight) / 2));
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  } else {
    await scrollCard(page, 600);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  }
  await still(page);
  expect(await shows(page, isMobile, AFTER)).toBe(false);
  const text = await thread.evaluate((t) => {
    const from = Math.max(0, t.getBoundingClientRect().top) + 150;
    return [...t.querySelectorAll('.comment-text p')].find((p) => p.getBoundingClientRect().top > from)!.textContent;
  });
  return { text, top: await lineTop(page, isMobile, text) };
}

const lineTop = (page: Page, isMobile: boolean, text: string) =>
  threadOf(page, isMobile)
    .getByText(text, { exact: true })
    .evaluate((e) => e.getBoundingClientRect().top);

// Whether text of the doc is in the part of the window nothing covers.
async function shows(page: Page, isMobile: boolean, text: string) {
  const bar = (await page.getByRole('banner').boundingBox())!;
  const bottom = isMobile ? (await threadOf(page, isMobile).boundingBox())!.y : page.viewportSize()!.height;
  const { y } = await wordAt(page, text);
  return y > bar.y + bar.height && y < bottom;
}

for (const way of ['the button', 'g'] as const) {
  test(`${way} brings where a removed passage was into view with the thread in place, and marks the line with a broken link that pulses and goes, no text highlighted`, async ({ page, isMobile }) => {
    await openLost(page, isMobile);
    const button = goButton(page, isMobile);
    await expect(button.locator(BROKEN)).toBeVisible();
    await expect(button).toHaveAttribute('title', 'Go to where it was (g)');
    await expect(button).toHaveText(isMobile ? '' : 'Go to where it was');
    const reply = threadOf(page, isMobile).getByRole('textbox', { name: 'Reply' });
    await reply.fill('Half a thought');
    await reply.blur();
    const line = await away(page, isMobile);

    if (way === 'g') await page.keyboard.press('g');
    else if (isMobile) await button.tap();
    else {
      // A locator's click first scrolls the page to where a sticky element would be without sticking.
      const { x, y, width, height } = (await button.boundingBox())!;
      await page.mouse.click(x + width / 2, y + height / 2);
    }
    const mark = await marked(page, 1);
    await still(page);
    expect(await shows(page, isMobile, AFTER)).toBe(true);
    expect(Math.abs((await lineTop(page, isMobile, line.text)) - line.top)).toBeLessThanOrEqual(1.5);

    const at = await wordAt(page, AFTER);
    expect(mark).toMatchObject({ badge: isMobile, moves: true, button: { pulses: true, moves: true } });
    expect(mark.icon).toContain('broken-link');
    // The badge is on its marker's corner, at the line.
    expect(Math.abs(mark.y - at.y)).toBeLessThan(isMobile ? 24 : 6);
    if (!isMobile) expect(mark.right).toBeLessThanOrEqual(at.left);
    expect(await heard(page)).toEqual(['The passage was removed. The doc is at the place where it was.']);
    // The badge is the draft's again.
    if (isMobile) await expect(page.locator('.markers .marker .badge svg')).toHaveClass(/\bpencil\b/);
    await expect(page.locator('.lost-mark')).toHaveCount(0);
    expect(await pulses(page)).toBe(0);
    expect(await frameBody(page).evaluate(() => document.querySelectorAll('.strokes path, [data-highlight]').length)).toBe(0);

    // In view already, nothing scrolls and it is marked again.
    const doc = await scrollY(page);
    await page.keyboard.press('g');
    await marked(page, 2);
    expect(await scrollY(page)).toBe(doc);
  });
}

const chain = Array.from({ length: 30 }, (_, i) => `  s${i} --> s${i + 1}`).join('\n');
const DIAGRAM = `\`\`\`mermaid\nflowchart TD\n${chain}\n\`\`\`\n\n`;

test('where a passage was before a diagram taller than the window is the diagram’s top, and nothing scrolls while that shows', async ({ page, isMobile }) => {
  await watchDiagrams(page);
  await openLost(page, isMobile, { source: spec.replace(GONE, GONE + DIAGRAM), replies: 0 });
  await diagramReported(page, 'drawn');
  const diagram = page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram');
  await expect.poll(async () => (await diagram.boundingBox())?.height).toBeGreaterThan(page.viewportSize()!.height);
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), (await diagram.boundingBox())!.y - 200);
  await still(page);
  const doc = await scrollY(page);
  await page.keyboard.press('g');
  const mark = await marked(page, 1);
  expect(await scrollY(page)).toBe(doc);
  expect(Math.abs(mark.y - (await diagram.boundingBox())!.y)).toBeLessThan(40);
});

// Taller than the window on either profile.
const MAP = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="1500"><rect width="300" height="1500" fill="teal"/></svg>';

const TEXTLESS = [
  { what: 'an image taller than the window', source: `${GONE}![the map](map.svg)\n\n`, gone: GONE, at: 'img' },
  { what: 'an image with text under it in its paragraph', source: `${GONE}![the map](map.svg)\nThe map’s caption.\n\n`, gone: GONE, at: 'img' },
  { what: 'an image in the same paragraph', source: 'See this. The cache expires. ![the map](map.svg)\n\n', gone: 'The cache expires. ', at: 'img' },
  // Rules in a row, so that the text after them is well below the first.
  { what: 'a rule', source: `${GONE}${'---\n\n'.repeat(5)}`, gone: GONE, at: 'hr' },
  { what: 'a rule in a quote', source: `> The cache expires.\n>\n${'> ---\n>\n'.repeat(5)}> Quoted after.\n\n`, gone: '> The cache expires.\n>\n', at: 'hr' },
];

for (const { what, source, gone, at } of TEXTLESS) {
  test(`where a passage was before ${what} is its top: the thread sits there, and going there brings it into view, marked`, async ({ page, isMobile }) => {
    writeFileSync(path.join(work, 'map.svg'), MAP);
    await openLost(page, isMobile, { source: spec.replace(GONE, source), replies: 0, gone });
    const shown = page.frameLocator('iframe.doc-frame').locator(at).first();
    await expect(shown).toBeVisible();
    if (at === 'img') await expect.poll(async () => (await shown.boundingBox())!.height).toBeGreaterThan(page.viewportSize()!.height);
    const top = async () => (await shown.boundingBox())!.y;
    // The open card stays where it opened.
    if (!isMobile) await page.keyboard.press('Escape');
    const place = isMobile ? page.locator('.markers .marker') : threadOf(page, isMobile);
    await expect.poll(async () => Math.abs((await place.boundingBox())!.y - (await top()))).toBeLessThan(40);
    if (!isMobile) await threadOf(page, isMobile).locator('li.comment').first().click();
    await still(page);

    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await still(page);
    await page.keyboard.press('g');
    const mark = await marked(page, 1);
    await still(page);
    const y = await top();
    const bar = (await page.getByRole('banner').boundingBox())!;
    expect(y).toBeGreaterThanOrEqual(bar.y + bar.height);
    expect(y).toBeLessThan(isMobile ? (await threadOf(page, isMobile).boundingBox())!.y : page.viewportSize()!.height);
    expect(Math.abs(mark.y + mark.scroll - (y + (await scrollY(page))))).toBeLessThan(40);
  });
}

test('where a passage was at the doc’s end, after a diagram taller than the window, is the diagram’s foot', async ({ page, isMobile }) => {
  await watchDiagrams(page);
  await openLost(page, isMobile, { source: `${spec.slice(0, spec.indexOf(GONE))}${DIAGRAM}${GONE}`, replies: 0 });
  await diagramReported(page, 'drawn');
  const diagram = page.frameLocator('iframe.doc-frame').locator('.mermaid-diagram');
  await expect.poll(async () => (await diagram.boundingBox())?.height).toBeGreaterThan(page.viewportSize()!.height);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await still(page);
  await page.keyboard.press('g');
  const mark = await marked(page, 1);
  await still(page);
  const { y, height } = (await diagram.boundingBox())!;
  expect(Math.abs(mark.y + mark.scroll - (y + height + (await scrollY(page))))).toBeLessThan(40);
  const bottom = isMobile ? (await threadOf(page, isMobile).boundingBox())!.y : page.viewportSize()!.height;
  expect(y + height).toBeGreaterThan(0);
  expect(y + height).toBeLessThanOrEqual(bottom);
});

test('before a level 1 heading, the mark is level with the middle of its words', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone marks the badge of the thread’s marker');
  await openLost(page, isMobile, { source: spec.replace(GONE, `${GONE}# Rollout\n\n`), replies: 0 });
  await page.keyboard.press('g');
  const mark = await marked(page, 1);
  await still(page);
  expect(Math.abs(mark.y - (await wordAt(page, 'Rollout')).y)).toBeLessThan(2);
});

test('a detached thread with no point has no button, and g does nothing', async ({ page, isMobile }) => {
  await openLost(page, isMobile, { replies: 0, point: false });
  await expect(threadOf(page, isMobile).getByRole('button', { name: /^Go to (where it was|passage)$/ })).toHaveCount(0);
  await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
  await still(page);
  const doc = await scrollY(page);
  await page.keyboard.press('g');
  // Answered after g's, had it asked for the point.
  await frameBody(page).evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await still(page);
  expect(await scrollY(page)).toBe(doc);
  expect(await marks(page)).toEqual([]);
});

test('with reduced motion the mark shows for as long, without moving or fading', async ({ page, isMobile }) => {
  await openLost(page, isMobile, { replies: 0 });
  await page.keyboard.press('g');
  const moving = await marked(page, 1);
  expect(moving.moves).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.keyboard.press('g');
  const mark = await marked(page, 2);
  expect(mark).toMatchObject({ badge: isMobile, moves: false, opacity: '1', button: { pulses: true, moves: false } });
  // The pulse and fade it has with motion; a loaded machine only shows it for longer.
  for (const m of [moving, mark]) expect(m.for).toBeGreaterThan(1150);
});
