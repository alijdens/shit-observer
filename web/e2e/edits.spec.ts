import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { background, shit, shitWith } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { comment, press, pressOverFrame, select, wordAt, wordIn } from './comments';
import { api, launchDaemon } from './daemon';
import { devBin, devOf, pair } from './dev';
import { addAfter, editBlock, editParagraph, expectField, fieldSelection, pressEdit, retypeWord, saveEdit, selectInField, typeInField } from './edits';
import { LINE } from './line';
import { needsRelease } from './release';
import { openChip, openMore, showAs, versionChip } from './reviewBar';
import { share } from './share';

// The owner's edits of the doc against a real daemon: that the editor, the instance and the agent's
// commands are wired together. Their cases are the unit and screen tests'.

let code: string;
let work: string;

test.beforeAll(async () => {
  code = await bundle('app-pairing.ts');
});

test.beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const doc = '# Plan\n\nWe keep sessions in Redis for speed. The cache expires after an hour.\n';

const plan = () => path.join(work, 'plan.md');

const frame = (page: Page) => page.frameLocator('iframe.doc-frame');

// Pairs the page's browser and opens review on it: on the shared daemon, or the one at origin that run's
// `shit dev` pairs with.
async function open(page: Page, review: string, origin = '', run?: (...args: string[]) => Promise<string>) {
  await loadBundle(page, code, origin);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()), run);
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${origin}${LINE}/i/${paired['instance id']}/r/${review}`);
  await expect(frame(page).getByRole('heading', { name: 'Plan' })).toBeVisible();
}

async function openShared(page: Page) {
  writeFileSync(plan(), doc);
  const review = await share(work, 'plan.md');
  await open(page, review);
  return review;
}

test('a save reaches the doc’s file, and every device sees the new version as the owner’s', async ({ page, browser, isMobile }) => {
  needsRelease('1.2.0');
  const review = await openShared(page);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await open(other, review);

    const field = await editParagraph(page, 'Redis', isMobile);
    await typeInField(field, 'We keep sessions in Postgres.');
    await saveEdit(page, isMobile);

    await expect(field).toBeHidden();
    await expect(versionChip(page)).toContainText('v2');
    // Read once: a retrying assertion would pass after a toast had gone on its own.
    expect(await page.locator('.toast-region:not(.new-version)').textContent()).toBe('');
    await expect.poll(() => readFileSync(plan(), 'utf8')).toBe('# Plan\n\nWe keep sessions in Postgres.\n');
    for (const device of [page, other]) {
      await expect(frame(device).getByText('We keep sessions in Postgres.')).toBeVisible();
      await press((await openChip(device, isMobile)).getByRole('menuitem', { name: 'All versions' }), isMobile);
      await expect(device.getByRole('button', { name: /^v2 You edited/ })).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

test('a paragraph and a code block edited in the source view are saved, and show in both views', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  writeFileSync(plan(), `${doc}\n\`\`\`\nredis-cli ping\n\`\`\`\n`);
  await open(page, await share(work, 'plan.md'));
  await showAs(page, 'Source', isMobile);
  const lines = frame(page).locator('.source-line');
  await expect(lines.first()).toHaveText('# Plan');

  await typeInField(await editParagraph(page, 'speed', isMobile), 'We keep sessions in Postgres.');
  await saveEdit(page, isMobile);
  await expect(versionChip(page)).toContainText('v2');
  await expect(lines.filter({ hasText: 'Postgres' })).toBeVisible();

  const code = await editBlock(page, 'ping', isMobile, 'code block');
  await expectField(code, '```\nredis-cli ping\n```');
  // The draft, caret and focus go with the field to the other view and back.
  await typeInField(code, '```\nredis-cli info\n```');
  await selectInField(code, 4, 9);
  for (const view of ['Rendered', 'Source'] as const) {
    await showAs(page, view, isMobile);
    await expect(lines).toHaveCount(view === 'Source' ? 7 : 0);
    await expectField(code, '```\nredis-cli info\n```');
    expect(await fieldSelection(code)).toEqual([4, 9]);
    await expect(code).toBeFocused();
  }
  await saveEdit(page, isMobile);
  await expect(versionChip(page)).toContainText('v3');
  await expect(lines.filter({ hasText: 'redis-cli info' })).toBeVisible();

  await showAs(page, 'Rendered', isMobile);
  await expect(frame(page).getByText('We keep sessions in Postgres.')).toBeVisible();
  await expect(frame(page).locator('pre')).toHaveText('redis-cli info\n');
  expect(readFileSync(plan(), 'utf8')).toBe('# Plan\n\nWe keep sessions in Postgres.\n\n```\nredis-cli info\n```\n');
});

test('the frontmatter shows as its properties under the doc’s heading, and is edited as one block of source, in both views', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  let source = '---\ntitle: Sessions\nstores:\n  - redis\n---\n\n# Plan\n\nThe cache is fast.\n';
  writeFileSync(plan(), source);
  await open(page, await share(work, 'plan.md'));
  const line = frame(page).getByRole('button', { name: /^Properties/, expanded: false });
  await expect(frame(page).getByRole('heading')).toHaveText(['Plan']);
  if (!isMobile) {
    await line.hover();
    await expect(page.getByRole('button', { name: 'Edit block' })).toBeVisible();
  }
  await press(line, isMobile);
  const values = frame(page).locator('.frontmatter dd');
  await expect(values).toHaveText(['Sessions', 'redis']);

  for (const [view, word, by] of [
    ['Rendered', 'redis', 'postgres'],
    ['Source', 'Sessions', 'Accounts'],
  ] as const) {
    if (view === 'Source') await showAs(page, view, isMobile);
    const field = await editBlock(page, word, isMobile, 'block');
    await expectField(field, source.slice(0, source.indexOf('\n\n# Plan')));
    await retypeWord(page, field, word, by);
    await saveEdit(page, isMobile);
    await expect(field).toBeHidden();
    source = source.replace(word, by);
    await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(source);
  }
  await expect(frame(page).locator('.source-line').first()).toHaveText('---');
  await showAs(page, 'Rendered', isMobile);
  // Still open, over the versions and the views since.
  await expect(values).toHaveText(['Accounts', 'postgres']);
  await expect(values.first()).toBeVisible();
  await expect(frame(page).getByRole('heading')).toHaveText(['Plan']);
});

test('a paragraph, a heading, a quote and a nested list item are edited as they read, a table as its source with its preview, and a word changed is all the file changes', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  const source = '# Plan\n\nWe keep sessions in Redis for *speed*.\n\n## Storage\n\n> Sessions are _never_ shared.\n\n* One\n  * Nested item\n\n| Store | Use |\n| - | - |\n| alpha | cache |\n';
  writeFileSync(plan(), source);
  await open(page, await share(work, 'plan.md'));
  const bar = page.getByRole('group', { name: 'Editing' });
  let expected = source;
  for (const [kind, word, by] of [
    ['paragraph', 'Redis', 'Postgres'],
    ['heading', 'Storage', 'Keeping'],
    ['quote', 'shared', 'copied'],
    ['list item', 'item', 'entry'],
  ] as const) {
    const field = await editBlock(page, word, isMobile, kind);
    await expect(field).toHaveAccessibleName(`${kind[0].toUpperCase()}${kind.slice(1)}`);
    // No preview: the field is what it would show.
    if (isMobile) await expect(bar.getByRole('group', { name: 'Show the draft' })).toHaveCount(0);
    else await expect(frame(page).getByRole('button', { name: 'Preview' })).toHaveCount(0);
    await retypeWord(page, field, word, by);
    await saveEdit(page, isMobile);
    await expect(field).toBeHidden();
    expected = expected.replace(word, by);
    await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(expected);
  }

  await editBlock(page, 'alpha', isMobile, 'table');
  await expect(frame(page).getByRole('textbox', { name: 'Table, Markdown source' })).toBeVisible();
  if (isMobile) await press(bar.getByRole('button', { name: 'Preview' }), isMobile);
  else await pressOverFrame(frame(page).getByRole('button', { name: 'Preview' }), isMobile);
  await expect(frame(page).getByRole('region', { name: 'Preview' }).getByRole('table')).toBeVisible();
});

test('a paragraph, two items in the middle of a numbered list and a code block are added as they read, and the file reads as the page does', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  const source = '# Plan\n\nWe keep sessions in Redis.\n\n1. one\n2. two\n3. three\n\nThe end.\n';
  writeFileSync(plan(), source);
  await open(page, await share(work, 'plan.md'));
  const added = async (field: Locator, expected: string) => {
    await saveEdit(page, isMobile);
    await expect(field).toBeHidden();
    await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(expected);
  };

  let field = await addAfter(page, 'Redis', isMobile);
  await expect(field).toHaveAccessibleName('New text');
  await page.keyboard.type('Then **more** words.');
  await expect(field.locator('strong')).toHaveText('more');
  let expected = source.replace('Redis.\n', 'Redis.\n\nThen **more** words.\n');
  await added(field, expected);

  // A desktop's Add here goes between top-level blocks: new items are typed in the item's own edit there,
  // whose items after aren't renumbered.
  field = isMobile ? await addAfter(page, 'one', isMobile) : await editBlock(page, 'one', isMobile, 'list item');
  if (!isMobile) await page.keyboard.press('Enter');
  await page.keyboard.type('new a');
  await page.keyboard.press('Enter');
  await page.keyboard.type('new b');
  expected = expected.replace('1. one\n2. two\n3. three', isMobile ? '1. one\n2. new a\n3. new b\n4. two\n5. three' : '1. one\n2. new a\n3. new b\n2. two\n3. three');
  await added(field, expected);
  await expect(frame(page).locator('ol > li')).toHaveText(['one', 'new a', 'new b', 'two', 'three']);

  field = await addAfter(page, 'The end', isMobile);
  await page.keyboard.type('```sh');
  await page.keyboard.press('Enter');
  await page.keyboard.type('redis-cli ping');
  await expect(field.locator('pre')).toHaveText('redis-cli ping');
  await added(field, expected.replace('The end.\n', 'The end.\n\n```sh\nredis-cli ping\n```\n'));
});

test('a draft typed as the doc reads is kept as markdown, and opens again as it reads after a reload', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  await openShared(page);
  const field = await editParagraph(page, 'Redis', isMobile);
  await retypeWord(page, field, 'Redis', '**Postgres**');
  // Escape reports the draft at once, and keeps it.
  await page.keyboard.press('Escape');
  await expect(field).toBeHidden();

  await page.reload();
  await expect(field.locator('strong')).toHaveText('Postgres');
  await expect(field).toHaveText('We keep sessions in Postgres for speed. The cache expires after an hour.');
  await saveEdit(page, isMobile);
  await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(doc.replace('Redis', '**Postgres**'));
});

test('another block over a draft put away with Escape waits for what to do with it: Continue shows it in view, Accept saves it and opens the block', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  const between = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the plan.`).join('\n\n');
  const long = `${doc}\n${between}\n\nThe end is near.\n`;
  writeFileSync(plan(), long);
  await open(page, await share(work, 'plan.md'));
  const field = await editParagraph(page, 'Redis', isMobile);
  await retypeWord(page, field, 'Redis', 'Postgres');
  await page.keyboard.press('Escape');
  await expect(field).toBeHidden();

  const warning = page.getByRole('dialog', { name: 'Your edit has unsaved changes' });
  await pressEdit(page, 'near', isMobile);
  await expect(warning).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(warning).toBeHidden();
  await expect(field).toBeHidden();

  await pressEdit(page, 'near', isMobile);
  await press(warning.getByRole('button', { name: 'Continue' }), isMobile);
  await expect(warning).toBeHidden();
  await expect(field).toBeFocused();
  await expect(field).toHaveText('We keep sessions in Postgres for speed. The cache expires after an hour.');
  const inView = async () => {
    const box = (await field.boundingBox())!;
    return box.y >= 0 && box.y + box.height <= page.viewportSize()!.height;
  };
  await expect.poll(inView).toBe(true);
  await page.keyboard.press('Escape');
  await expect(field).toBeHidden();

  await pressEdit(page, 'near', isMobile);
  const accept = warning.getByRole('button', { name: 'Accept' });
  if (isMobile) await press(accept, isMobile);
  else {
    await expect(warning.getByRole('button', { name: 'Continue' })).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(accept).toBeFocused();
    await page.keyboard.press('Enter');
  }
  await expect(warning).toBeHidden();
  await expect(field).toHaveText('The end is near.');
  await expect(field).toBeFocused();
  expect(readFileSync(plan(), 'utf8')).toBe(long.replace('Redis', 'Postgres'));
});

test('another block asked for right after typing, the field still open, waits for what to do with the edit', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  await openShared(page);
  const field = await editParagraph(page, 'Redis', isMobile);
  await retypeWord(page, field, 'Redis', 'Postgres');
  await pressEdit(page, 'Plan', isMobile, 'heading');
  const warning = page.getByRole('dialog', { name: 'Your edit has unsaved changes' });
  await expect(warning).toBeVisible();
  await press(warning.getByRole('button', { name: 'Accept' }), isMobile);
  await expect(frame(page).getByRole('textbox', { name: 'Heading' })).toBeFocused();
  expect(readFileSync(plan(), 'utf8')).toBe(doc.replace('Redis', 'Postgres'));
});

test('the margin pencil has a border and a background only while hovered or focused from the keyboard', async ({ page, isMobile }) => {
  test.skip(isMobile, 'touch never shows it');
  needsRelease('1.2.0');
  await openShared(page);
  const pencil = page.getByRole('button', { name: 'Edit paragraph' });
  const { holder, position } = await wordIn(page, 'Redis');
  const bare = await holder.screenshot();
  // Again until the frame takes the pointer.
  await expect(async () => {
    await holder.hover({ position });
    await expect(pencil).toBeVisible({ timeout: 1000 });
  }).toPass();
  // Nothing is drawn over the block.
  expect((await holder.screenshot()).equals(bare)).toBe(true);
  const drawn = () =>
    pencil.evaluate((el) => {
      const s = getComputedStyle(el);
      return [s.borderTopColor, s.backgroundColor].map((c) => c !== 'rgba(0, 0, 0, 0)');
    });

  expect(await drawn()).toEqual([false, false]);
  const box = await pencil.boundingBox();
  await pencil.hover();
  await expect.poll(drawn).toEqual([true, true]);
  expect(await pencil.boundingBox()).toEqual(box);

  await holder.hover({ position });
  await expect.poll(drawn).toEqual([false, false]);
  // Away and back, so the focus comes from the keyboard.
  await pencil.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(pencil).toBeFocused();
  expect(await drawn()).toEqual([true, true]);
  await expect(pencil).toHaveCSS('outline-style', 'solid');
});

test.describe('the margin’s “+”, in the gap between two blocks', () => {
  test.skip(({ isMobile }) => isMobile, 'touch never shows it');

  const text = '# Plan\n\nFirst.\n\n***\n\nLast.\n';
  const plus = (page: Page) => page.locator('.add-button');
  const pencil = (page: Page) => page.locator('.edit-pencil');
  const article = (page: Page) => frame(page).locator('#doc');
  const midOf = (b: { y: number; height: number }) => b.y + b.height / 2;
  // The doc's blocks as they are drawn, in the window.
  const blocks = (page: Page) => Promise.all([0, 1, 2, 3].map(async (i) => (await article(page).locator('> *').nth(i).boundingBox())!));

  async function openText(page: Page) {
    needsRelease('1.3.0');
    writeFileSync(plan(), text);
    await open(page, await share(work, 'plan.md'));
  }

  // Moves the mouse to y, over the doc's column, until shows is visible: the frame just drawn may not take the pointer.
  async function hoverAt(page: Page, y: number, shows: Locator) {
    const { x } = (await article(page).boundingBox())!;
    await expect(async () => {
      await page.mouse.move(x + 60, y + 1);
      await page.mouse.move(x + 60, y);
      await expect(shows).toBeVisible({ timeout: 1000 });
    }).toPass();
  }

  test('is the pencil’s button centred on the gap, draws nothing over the doc, stays as the mouse crosses to it, and adds there', async ({ page }) => {
    await openText(page);
    const [heading, first, rule, end] = await blocks(page);
    await page.mouse.move(0, 0);
    const bare = await article(page).screenshot();
    await hoverAt(page, midOf(first), pencil(page));
    const pencilBox = (await pencil(page).boundingBox())!;

    const middle = (heading.y + heading.height + first.y) / 2;
    await hoverAt(page, middle, plus(page));
    await expect(pencil(page)).toHaveCount(0);
    expect((await article(page).screenshot()).equals(bare)).toBe(true);
    const box = (await plus(page).boundingBox())!;
    expect(box).toMatchObject({ x: pencilBox.x, width: 28, height: 28 });
    expect(midOf(box)).toBeCloseTo(middle, 0);
    await expect(plus(page)).toHaveAttribute('title', 'Add here');

    const drawn = () =>
      plus(page).evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.borderTopColor, s.backgroundColor].map((c) => c !== 'rgba(0, 0, 0, 0)');
      });
    expect(await drawn()).toEqual([false, false]);
    // Level with the gap, near its edge, into the margin and onto the button.
    await page.mouse.move(heading.x + 60, first.y - 1);
    await page.mouse.move(heading.x - 14, first.y - 1, { steps: 12 });
    await expect.poll(drawn).toEqual([true, true]);
    expect((await plus(page).boundingBox())!).toEqual(box);

    // The first and last, past the doc's edges, are whole; the thin line between two gaps has its pencil.
    for (const [y, at] of [[heading.y + 2, heading.y], [end.y + end.height + 2, undefined]] as const) {
      await hoverAt(page, y, plus(page));
      const b = (await plus(page).boundingBox())!;
      expect(b.height).toBe(28);
      if (at !== undefined) expect(Math.abs(midOf(b) - at)).toBeLessThanOrEqual(1);
      expect(
        await plus(page).evaluate((e) => {
          const r = e.getBoundingClientRect();
          return [r.top + 2, r.bottom - 2].every((y) => e.contains(document.elementFromPoint((r.left + r.right) / 2, y)));
        }),
      ).toBe(true);
    }
    await hoverAt(page, midOf(rule), pencil(page));
    await expect(plus(page)).toHaveCount(0);
    await page.mouse.move(heading.x - 14, midOf(rule) + 2, { steps: 12 });
    await expect(pencil(page)).toBeVisible();

    await hoverAt(page, middle, plus(page));
    await page.mouse.move(box.x + 14, middle, { steps: 12 });
    await page.mouse.down();
    await page.mouse.up();
    await expect(frame(page).getByRole('textbox', { name: 'New text' })).toBeFocused();
    await page.keyboard.type('Added.');
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(text.replace('First.', 'Added.\n\nFirst.'));
  });

  test('is 16px, whole, in a window under 40rem', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 700 });
    await openText(page);
    const [heading, first] = await blocks(page);
    await hoverAt(page, (heading.y + heading.height + first.y) / 2, plus(page));
    expect(await plus(page).boundingBox()).toMatchObject({ width: 16, height: 16 });
    await expect(plus(page)).toBeInViewport({ ratio: 1 });
  });

  test('stays the focus’s as the page scrolls to its gap under a mouse at rest over the doc', async ({ page }) => {
    needsRelease('1.3.0');
    writeFileSync(plan(), `# Plan\n\n${Array.from({ length: 40 }, (_, i) => `Paragraph ${i}.`).join('\n\n')}\n`);
    await open(page, await share(work, 'plan.md'));
    const buttons = frame(page).getByRole('button', { name: 'Add here' });
    await hoverAt(page, midOf((await article(page).locator('p').nth(3).boundingBox())!), pencil(page));
    await buttons.nth(4).focus();
    await expect(plus(page)).toBeVisible();
    for (let i = 5; i < 30; i++) {
      await page.keyboard.press('Tab');
      await expect(buttons.nth(i)).toBeFocused();
    }
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(200);
    const gap = async () => {
      const [a, b] = await Promise.all([28, 29].map(async (i) => (await article(page).locator('> *').nth(i).boundingBox())!));
      return (a.y + a.height + b.y) / 2;
    };
    await expect.poll(async () => Math.abs(midOf((await plus(page).boundingBox())!) - (await gap()))).toBeLessThanOrEqual(1);
    await expect(plus(page)).toHaveCSS('outline-style', 'solid');
    await expect(plus(page)).toBeInViewport({ ratio: 1 });
    await expect(pencil(page)).toHaveCount(0);
  });

  for (const view of ['Rendered', 'Source'] as const) {
    test(`shows for each gap the keyboard’s focus goes to, once, in the doc’s order, and Enter adds there (${view})`, async ({ page }) => {
      await openText(page);
      if (view === 'Source') {
        await showAs(page, 'Source', false);
        await expect(frame(page).locator('.source-line').first()).toBeVisible();
      }
      const buttons = frame(page).getByRole('button', { name: 'Add here' });
      await expect(buttons).toHaveCount(5);
      const middles: number[] = [];
      await buttons.first().focus();
      for (let i = 0; i < 5; i++) {
        if (i > 0) await page.keyboard.press('Tab');
        await expect(buttons.nth(i)).toBeFocused();
        await expect(plus(page)).toHaveCount(1);
        await expect.poll(async () => midOf((await plus(page).boundingBox())!)).toBeGreaterThan(middles.at(-1) ?? 0);
        middles.push(midOf((await plus(page).boundingBox())!));
        await expect(plus(page)).toHaveCSS('outline-style', 'solid');
      }
      // On to what follows the doc.
      await page.keyboard.press('Tab');
      await expect(plus(page)).toHaveCount(0);
      expect(await page.evaluate(() => document.activeElement?.closest('iframe, .edit-margin'))).toBeNull();
      await page.keyboard.press('Shift+Tab');
      await expect(buttons.last()).toBeFocused();

      // The mouse over a block has its pencil, and the gap with the focus its "+" again as the mouse leaves.
      const row = view === 'Source' ? frame(page).locator('.source-line').first() : article(page).locator('h1');
      await hoverAt(page, midOf((await row.boundingBox())!), pencil(page));
      await expect(plus(page)).toHaveCount(0);
      await page.mouse.move(2, 2);
      await expect(plus(page)).toHaveCSS('outline-style', 'solid');
      await expect(pencil(page)).toHaveCount(0);

      await page.keyboard.press('Enter');
      await expect(frame(page).getByRole('textbox', { name: /^New text/ })).toBeFocused();
      await page.keyboard.type('Added.');
      await page.keyboard.press('Control+Enter');
      await expect.poll(() => readFileSync(plan(), 'utf8')).toBe(`${text}\nAdded.\n`);
    });
  }
});

// Sets the gutter the doc's frame has on each side of the doc column, on the page and in the frame; 0px lays
// the doc out as before there was one, null as the app does.
async function setGutter(page: Page, gutter: string | null) {
  for (const html of [page.locator('html'), frame(page).locator('html')]) {
    await html.evaluate((e, g) => (g === null ? e.style.removeProperty('--doc-gutter') : e.style.setProperty('--doc-gutter', g)), gutter);
  }
}

// Where the frame is on the page, rather than in the window, which scrolls.
const frameOnPage = (page: Page) =>
  page.locator('iframe.doc-frame').evaluate((f) => {
    const b = f.getBoundingClientRect();
    return { x: b.x + scrollX, y: b.y + scrollY, width: b.width };
  });

// Where each word of the first element in the doc matching selector is drawn on the page.
async function wordsOnPage(page: Page, selector: string) {
  const at = await frameOnPage(page);
  const words = await frame(page)
    .locator(selector)
    .first()
    .evaluate((root) => {
      const out: { word: string; x: number; y: number }[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (const m of n.textContent!.matchAll(/\S+/g)) {
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          const b = r.getBoundingClientRect();
          out.push({ word: m[0], x: b.left, y: b.top });
        }
      }
      return out;
    });
  return words.map((w) => ({ word: w.word, x: at.x + w.x, y: at.y + w.y }));
}

// Where l is drawn on the page.
const onPage = (l: Locator) =>
  l.evaluate((e) => {
    const b = e.getBoundingClientRect();
    return { x: b.x + scrollX, y: b.y + scrollY, width: b.width, height: b.height };
  });

function samePlaces<T extends Record<string, unknown>>(after: T[], before: T[]) {
  expect(after).toHaveLength(before.length);
  for (const [i, a] of after.entries()) {
    for (const [k, v] of Object.entries(a)) {
      if (typeof v === 'number') expect(Math.abs(v - (before[i][k] as number)), `${i} ${k}`).toBeLessThanOrEqual(0.5);
      else expect(v).toEqual(before[i][k]);
    }
  }
}

test('the frame’s gutter moves none of the doc’s words, the Comment button, a marker or the pencil, and a block opened as it reads moves no word', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  // A phone's tap selects the first sentence, whose Comment isn't held at the doc's right edge.
  writeFileSync(plan(), doc.replace('We keep', 'Short one. We keep'));
  const review = await share(work, 'plan.md');
  await open(page, review);
  await shit('comment', review, 'Redis', 'Postgres instead?');
  const marker = isMobile ? page.locator('.markers .marker') : page.locator('aside.threads-column article');
  const stroke = frame(page).locator('.strokes svg.marker.thread');
  const comment = page.getByRole('button', { name: 'Comment', exact: true });
  // On a phone, the tap's pencil beside Comment.
  const pencil = page.getByRole('button', { name: isMobile ? 'Edit options' : 'Edit paragraph' });
  const { holder, position } = await wordIn(page, 'Short');

  // Again until the frame takes the pointer, which just drawn it may not.
  const shown = async (act: () => Promise<void>) =>
    expect(async () => {
      await act();
      await expect(pencil).toBeVisible({ timeout: 1000 });
    }).toPass();
  const placed = async () => {
    await expect(marker).toHaveCount(1);
    const at = { words: await wordsOnPage(page, '#doc > p'), marker: await onPage(marker) };
    let edit;
    if (isMobile) {
      await shown(() => holder.tap({ position }));
      edit = await onPage(pencil);
    } else {
      await shown(() => holder.hover({ position }));
      edit = await onPage(pencil);
      await select(page, 'Short', false);
    }
    await expect(comment).toBeVisible();
    return { ...at, comment: await onPage(comment), pencil: edit };
  };
  const gutter = async () => (await frameOnPage(page)).width - (await page.locator('.doc-frame-slot').evaluate((s) => s.getBoundingClientRect().width));

  await setGutter(page, '0px');
  await expect.poll(gutter).toBe(0);
  const before = await placed();
  // Drawn anew with the gutter, nothing selected.
  await page.reload();
  await expect(frame(page).getByRole('heading', { name: 'Plan' })).toBeVisible();
  await expect.poll(gutter).toBe(24);
  const after = await placed();
  samePlaces(after.words, before.words);
  samePlaces([after.marker, after.comment, after.pencil], [before.marker, before.comment, before.pencil]);
  // The frame stays inside the page, which doesn't scroll sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // The thread's stroke is over its passage, which the frame draws where its words are.
  await expect(stroke).toHaveCount(1);
  const [over, redis] = [(await stroke.boundingBox())!, await wordAt(page, 'Redis')];
  expect(over.x).toBeLessThanOrEqual(redis.left);
  expect(over.x + over.width).toBeGreaterThanOrEqual(redis.right);

  await page.reload();
  await expect(frame(page).getByRole('heading', { name: 'Plan' })).toBeVisible();
  const words = await wordsOnPage(page, '#doc > p');
  const field = await editParagraph(page, 'cache', isMobile);
  await expect(field).toHaveAccessibleName('Paragraph');
  samePlaces(await wordsOnPage(page, '.doc-editor-rich-text'), words);
});

test('the agent’s rewrite of other words in the block the owner is editing and the owner’s edit both land', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  await openShared(page);
  const field = await editParagraph(page, 'Redis', isMobile);
  await typeInField(field, 'We keep sessions in Postgres for speed. The cache expires after an hour.');

  writeFileSync(plan(), doc.replace('an hour', 'two hours'));
  await expect(versionChip(page)).toContainText('v2');
  await saveEdit(page, isMobile);

  const both = 'We keep sessions in Postgres for speed. The cache expires after two hours.';
  await expect(frame(page).getByText(both)).toBeVisible();
  expect(readFileSync(plan(), 'utf8')).toBe(`# Plan\n\n${both}\n`);
});

test('an edit that conflicts opens a conflict thread for the agent', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  const review = await openShared(page);
  const field = await editParagraph(page, 'Redis', isMobile);
  await typeInField(field, 'We keep sessions in Postgres for speed. The cache expires after an hour.');

  writeFileSync(plan(), doc.replace('Redis', 'Memcached'));
  await expect(versionChip(page)).toContainText('v2');
  await saveEdit(page, isMobile);

  await expect(page.getByText('Your edit conflicted with the agent’s; the agent is merging it')).toBeVisible();
  const threads = await shit('threads', review);
  expect(threads).toContain('an edit conflict');
  expect(threads).toContain('> We keep sessions in Postgres for speed.');
  expect(readFileSync(plan(), 'utf8')).toContain('Memcached');
});

test('with the merge setting turned off in ⋯, saved to the config file, the editor shows a conflict and Keep mine saves', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  // Its own daemon: the setting is the daemon's, and the other tests' conflicts go to the agent.
  const daemon = await launchDaemon();
  try {
    writeFileSync(plan(), doc);
    const { connection } = await api<{ connection: string }>(daemon, 'POST', '/agents', {});
    const { handle } = await api<{ handle: string }>(daemon, 'POST', '/reviews', { working_dir: work, path: 'plan.md', agent_connection: connection });
    await open(page, handle, daemon.url, (...args) => devOf(devBin, daemon.env, ...args));

    const more = await openMore(page, isMobile);
    const merges = more.getByRole('switch', { name: 'Let the agent merge conflicts' });
    await expect(merges).toHaveAttribute('aria-checked', 'true');
    await press(merges, isMobile);
    await expect.poll(() => shitWith(daemon.env, 'config')).toContain('edits.agent_merges_conflicts = false');
    const config = /^config\s+(.+)$/m.exec(await shitWith(daemon.env, 'config'))![1];
    expect(readFileSync(config, 'utf8')).toMatch(/^agent_merges_conflicts = false$/m);
    if (isMobile) await press(page.getByRole('dialog', { name: 'More' }).getByRole('button', { name: 'Close' }), isMobile);
    else await page.keyboard.press('Escape');

    const field = await editParagraph(page, 'Redis', isMobile);
    const mine = 'We keep sessions in Postgres for speed. The cache expires after an hour.';
    await typeInField(field, mine);
    writeFileSync(plan(), doc.replace('Redis', 'Memcached'));
    await expect(versionChip(page)).toContainText('v2');
    await saveEdit(page, isMobile);

    await expect(frame(page).getByRole('alert')).toContainText('Not saved');
    await expectField(field, mine);
    await pressOverFrame(frame(page).getByRole('button', { name: 'Keep mine' }), isMobile);
    await expect(frame(page).getByText(mine)).toBeVisible();
    expect(readFileSync(plan(), 'utf8')).toBe(`# Plan\n\n${mine}\n`);
    expect(await shitWith(daemon.env, 'threads', handle)).not.toContain('edit conflict');
  } finally {
    await daemon.stop();
  }
});

test('on a phone, a tap on a code block or a diagram offers Comment, Edit and Add after, and Edit opens its source', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s click selects nothing, which the frame’s tests show');
  needsRelease('1.2.0');
  const blocks = [
    { name: 'code block', label: 'Code block', tapped: 'pre:not(.mermaid-block > pre)', source: '```\nredis-cli ping\n```' },
    { name: 'diagram', label: 'Diagram', tapped: '.mermaid-diagram', source: '```mermaid\ngraph TD; A-->B\n```' },
  ];
  writeFileSync(plan(), `# Plan\n\n${blocks.map((b) => b.source).join('\n\n')}\n`);
  await open(page, await share(work, 'plan.md'));
  await expect(frame(page).locator('.mermaid-diagram svg')).toBeVisible();

  for (const { name, label, tapped, source } of blocks) {
    const options = page.getByRole('button', { name: 'Edit options' });
    // Again until the frame takes the pointer, which just drawn or scrolled it may not.
    await expect(async () => {
      await frame(page).locator(tapped).tap();
      await expect(options).toBeVisible({ timeout: 1000 });
    }).toPass();
    await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
    await pressOverFrame(options, isMobile);
    await expect(page.getByRole('menuitem')).toHaveText([`Edit ${name}`, 'Add after']);
    await press(page.getByRole('menuitem', { name: `Edit ${name}` }), isMobile);
    await expectField(frame(page).getByRole('textbox', { name: `${label}, Markdown source` }), source);
    await press(page.getByRole('group', { name: 'Editing' }).getByRole('button', { name: 'Cancel' }), isMobile);
    await expect(frame(page).getByRole('textbox')).toBeHidden();
  }
});

// On a phone, a paragraph being typed in with a thread's sheet open, the keyboard open.
async function editUnderSheet(page: Page) {
  await openShared(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  const thread = page.getByRole('dialog', { name: 'Thread' });
  const bar = page.getByRole('group', { name: 'Editing' });
  const full = page.viewportSize()!;
  // Chrome on Android shrinks the window under its keyboard (index.html, interactive-widget).
  const keyboard = (open: boolean) => page.setViewportSize(open ? { width: full.width, height: full.height - 330 } : full);
  const field = frame(page).getByRole('textbox', { name: 'Paragraph', exact: true });
  // A trial tap fails on a button something else covers. The field stays above the sheet on the bar.
  const tappable = async (sheet: Locator) => {
    for (const name of ['Cancel', 'Save']) await bar.getByRole('button', { name }).tap({ trial: true, timeout: 5000 });
    await expect.poll(async () => (await sheet.boundingBox())!.y - (await field.boundingBox())!.y - (await field.boundingBox())!.height).toBeGreaterThanOrEqual(0);
  };

  // The selection that offers Edit paragraph minimizes the sheet, which a tap on the doc would close.
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  await select(page, 'speed', true);
  await expect(thread).toHaveClass(/minimized/);
  await pressOverFrame(page.getByRole('button', { name: 'Edit options' }), true);
  await press(page.getByRole('menuitem', { name: 'Edit paragraph' }), true);
  await typeInField(field, 'We keep sessions in Postgres.');
  await keyboard(true);
  return { thread, bar, field, keyboard, tappable };
}

test('on a phone, a thread’s sheet stays off the edit bar while the owner types in an edit, and comes back once it closes', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no sheets');
  needsRelease('1.2.0');
  const { thread, bar, field, keyboard, tappable } = await editUnderSheet(page);
  await tappable(thread);

  // Expanded with the keyboard closed, then typed in again.
  await keyboard(false);
  await press(thread.getByRole('button', { name: 'Expand' }), true);
  await expect(thread).not.toHaveClass(/minimized/);
  await pressOverFrame(field, true);
  await keyboard(true);
  await expect(thread).toHaveClass(/minimized/);
  await tappable(thread);

  await press(bar.getByRole('button', { name: 'Cancel' }), true);
  await expect(field).toBeHidden();
  await keyboard(false);
  await expect(thread).not.toHaveClass(/minimized/);
});

test('on a phone, the list of threads stays off the edit bar while the owner types in an edit, and comes back once it closes', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no sheets');
  needsRelease('1.2.0');
  const { thread, bar, field, keyboard, tappable } = await editUnderSheet(page);
  const list = page.getByRole('dialog', { name: 'All threads' });
  const row = list.getByText('Why Redis?');

  // The expanded sheet's bar has Threads, in the edit's Cancel and Save's place.
  await keyboard(false);
  await press(thread.getByRole('button', { name: 'Expand' }), true);
  await press(page.getByRole('button', { name: /^Threads \(/ }), true);
  await expect(row).toBeVisible();
  await pressOverFrame(field, true);
  await keyboard(true);
  await expect(list).toHaveClass(/minimized/);
  await tappable(list);

  await press(bar.getByRole('button', { name: 'Cancel' }), true);
  await expect(field).toBeHidden();
  await keyboard(false);
  await expect(row).toBeVisible();
});

test('Tell the agent wakes the agent’s wait, which a save alone doesn’t', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  const review = await openShared(page);
  const wait = background('wait', review);
  try {
    await expect(page.locator('.review-header .review-state')).toContainText('Agent listening');
    const tell = page.getByRole('button', { name: /^Tell the agent/ });
    for (const [word, store] of [
      ['Redis', 'Postgres'],
      ['Postgres', 'Memcached'],
    ]) {
      const field = await editParagraph(page, word, isMobile);
      await typeInField(field, `We keep sessions in ${store}.`);
      await saveEdit(page, isMobile);
      await expect(field).toBeHidden();
      await expect(frame(page).getByText(`We keep sessions in ${store}.`)).toBeVisible();
    }
    // Its count in parentheses, as Threads (n) has it; the accessible name says what it counts.
    await expect(tell).toHaveText('Tell the agent (2)');
    await expect(tell).toHaveAccessibleName('Tell the agent, 2 edits');
    expect(await tell.locator('.tell-count').evaluate((c) => getComputedStyle(c).backgroundColor), 'no pill').toBe('rgba(0, 0, 0, 0)');

    // A phone's sheet takes its place with its actions, until it's minimized.
    if (isMobile) {
      // On a line above Threads where it doesn't fit beside Unread's place, there or not.
      const threads = page.getByRole('navigation', { name: 'Threads' }).getByRole('button', { name: /^Threads/ });
      const full = page.viewportSize()!;
      const at = (await threads.boundingBox())!;
      expect((await tell.boundingBox())!.y).toBeCloseTo(at.y, 0);
      await page.setViewportSize({ width: 300, height: full.height });
      expect(await threads.boundingBox()).toEqual(at);
      const box = (await tell.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(at.y);
      expect(box.x + box.width).toBeLessThanOrEqual(300);
      await page.setViewportSize(full);

      await select(page, 'Memcached', true);
      await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
      const sheet = page.getByRole('dialog', { name: 'New comment' });
      await expect(sheet).toBeVisible();
      await expect(tell).toBeHidden();
      await press(sheet.getByRole('button', { name: 'Minimize' }), true);
      await expect(tell).toBeVisible();
      await press(sheet.getByRole('button', { name: 'Close' }), true);
    }

    // A wait the first save had woken would have printed one edit at most.
    await press(tell, isMobile);
    expect(await wait.printed).toContain('2 edits by the owner');
    await expect(tell).toBeHidden();
  } finally {
    if (wait.running()) await wait.stop();
  }
});
