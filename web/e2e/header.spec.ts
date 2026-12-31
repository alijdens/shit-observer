import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { background, McpSession, shit } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { pair } from './dev';
import { press } from './comments';
import { editBlock, editParagraph, saveEdit, typeInField } from './edits';
import { LINE } from './line';
import { needsRelease } from './release';
import { closeMore, fromChip, openMore, shareButton, versionChip, viewSwitch } from './reviewBar';
import { share } from './share';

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

const box = async (l: Locator) => (await l.boundingBox())!;

// The one header, above the page and as wide as it, with the logo for the colour scheme: the page's
// heading at home, a link home elsewhere, but for a phone's review bar, which has none. The page keeps
// its own heading.
async function expectHeader(page: Page, scheme: 'light' | 'dark', heading: string | null, logo = true) {
  const header = page.getByRole('banner');
  await expect(header).toBeVisible();
  await expect(page.locator('header')).toHaveCount(1);
  await expect(page.locator('main header')).toHaveCount(0);
  if (heading === null) {
    await expect(header.getByRole('heading', { name: 'S.H.I.T.' })).toBeVisible();
    await expect(header.getByRole('link')).toHaveCount(0);
  } else {
    if (logo) await expect(header.getByRole('link', { name: 'S.H.I.T.' })).toHaveAttribute('href', `${LINE}/`);
    else await expect(header.getByRole('link', { name: 'S.H.I.T.' })).toBeHidden();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  }
  const other = scheme === 'light' ? 'dark' : 'light';
  if (logo) await expect(header.locator(`.logo svg.${scheme}`)).toBeVisible();
  await expect(header.locator(`.logo svg.${other}`)).toBeHidden();

  const [bar, main] = [await box(page.locator('.app-header-bar')), await box(page.locator('main'))];
  expect(bar.x).toBe(main.x);
  expect(bar.width).toBe(main.width);
  expect(bar.y + bar.height).toBeLessThanOrEqual(main.y);
  const [scrollWidth, innerWidth] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(scrollWidth).toBe(innerWidth);
}

// The review bar is one 48px line ending with ⋯: on a desktop the logo, the path, the agent's state, the
// version chip and the actions; on a phone the agent's dot (a linked doc's way back in its place), the file
// name, its version chip and ⋯ alone.
async function expectReviewRow(page: Page, isMobile: boolean) {
  const header = page.getByRole('banner');
  const more = await box(header.getByRole('button', { name: 'More' }));
  const middle = (b: { y: number; height: number }) => b.y + b.height / 2;
  expect((await box(header)).height).toBe(48);
  const linkedDoc = (await header.getByRole('link', { name: /^Back to/ }).count()) > 0;
  const parts = [...(isMobile ? ['.doc-name'] : ['.doc-name', '.review-state', '.header-actions', '.app-logo']), '.version-chip'];
  for (const b of await Promise.all(parts.map((p) => box(header.locator(p))))) {
    expect(Math.abs(middle(b) - middle(more))).toBeLessThan(more.height / 2);
    expect(b.x + b.width).toBeLessThanOrEqual(more.x + more.width);
  }
  const bar = page.locator('.app-header-bar');
  expect(await bar.evaluate((b) => b.scrollWidth - b.clientWidth)).toBe(0);
  if (!isMobile) return;
  // Each of the bar's items that's drawn, left to right.
  const drawn = await bar.evaluate((b) =>
    [...b.querySelectorAll('.app-logo, .back, .doc-dir, .doc-name, .review-state, .state-words, .version-chip, .switch, .overflow-button')]
      .map((e) => ({ name: e.classList[0], box: e.getBoundingClientRect() }))
      .filter((e) => e.box.width > 0)
      .sort((a, b) => a.box.x - b.box.x)
      .map((e) => e.name),
  );
  expect(drawn).toEqual([linkedDoc ? 'back' : 'review-state', 'doc-name', 'version-chip', 'overflow-button']);
}

async function openReview(page: Page, doc: string, shareDoc: (name: string) => Promise<string> = (name) => share(work, name)) {
  writeFileSync(path.join(work, 'spec.md'), doc);
  const review = await shareDoc('spec.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  return review;
}

const filler = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the filler.`).join('\n\n');

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`in the ${scheme} scheme`, () => {
    test.use({ colorScheme: scheme });

    test('every page has the header, the logo as the home page’s heading and a link home elsewhere', async ({ page }) => {
      await page.goto(`${LINE}/`);
      await expectHeader(page, scheme, null);

      await page.goto(`${LINE}/pair`);
      await expectHeader(page, scheme, 'This link is broken');

      await page.goto(`${LINE}/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc123`);
      await expectHeader(page, scheme, 'Pair this browser first');

      await page.goto(`${LINE}/nope`);
      await expectHeader(page, scheme, 'Not found');
      await page.getByRole('banner').getByRole('link', { name: 'S.H.I.T.' }).click();
      await expect(page).toHaveURL(new RegExp(`${LINE}/$`));
      await expectHeader(page, scheme, null);
    });

    test('a review and a linked doc fill the header with the doc’s path, state and actions', async ({ page, isMobile }) => {
      mkdirSync(path.join(work, 'docs'));
      writeFileSync(path.join(work, 'docs', 'spec.md'), '# The spec\n\n[a linked doc](other.md)\n');
      writeFileSync(path.join(work, 'docs', 'other.md'), '# Other doc\n');
      const review = await share(work, 'docs/spec.md');
      await loadBundle(page, code);
      const paired = await pair(await page.evaluate(() => window.appPairing.key()));
      await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
      await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
      const doc = page.frameLocator('iframe.doc-frame');
      await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();

      const header = page.getByRole('banner');
      await expectHeader(page, scheme, 'spec.md', !isMobile);
      await expect(header.locator('.doc-name')).toHaveText('spec.md');
      await expect(header.locator('.review-state')).toContainText('Agent busy');
      await expect(versionChip(page)).toBeVisible();
      await expectReviewRow(page, isMobile);
      await expect(await viewSwitch(page, isMobile)).toBeVisible();
      if (isMobile) await closeMore(page, isMobile);

      await doc.getByRole('link', { name: 'a linked doc' }).click();
      await expect(doc.getByRole('heading', { name: 'Other doc' })).toBeVisible();
      await expectHeader(page, scheme, 'other.md', !isMobile);
      await expect(header.locator('.review-state')).toHaveText('Read-only');
      await expectPill(header.getByRole('link', { name: 'Back to spec.md' }));
      // In the state's place on a desktop, as narrow as a linked doc's page is; in ⋯ on a phone.
      await expect(header.locator('.review-state')).toBeVisible({ visible: !isMobile });
      if (!isMobile) {
        await expect((await openMore(page, isMobile)).locator('.overflow-state')).toBeHidden();
        await closeMore(page, isMobile);
      }
      // The linked doc's own version, which joining the review after the shared doc's v1 made v2.
      await expect(versionChip(page)).toHaveText(/^v2\b/);
      await expectReviewRow(page, isMobile);
      await expect(await viewSwitch(page, isMobile)).toBeVisible();
    });

    test('every pick-one control is one pill switch, its chosen option in a stone grey, and ⋯, the version chip and the text size button are pills of its surface without its border', async ({
      page,
      isMobile,
    }) => {
      // The home page's text size panel: four As under its title, the steps' names spoken only.
      await page.goto(`${LINE}/`);
      const textSize = page.getByRole('button', { name: 'Text size' });
      await expectPill(textSize);
      await press(textSize, isMobile);
      const steps = page.getByRole('radiogroup', { name: 'Text size' });
      await expect(steps).toHaveText('AAAA');
      await expect(page.getByText('Text size', { exact: true })).toBeVisible();
      await expectSwitch(steps, 1);

      await openReview(page, '# The spec\n\nA first passage.\n\n```\nits code\n```\n');
      await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
      const header = page.getByRole('banner');
      await expectPill(header.getByRole('button', { name: 'More' }));
      await expectPill(versionChip(page));
      // A new version's mark is on the pill. Added by hand: the owner has seen this doc's only version.
      const marked = await versionChip(page).evaluate((chip) => {
        chip.classList.add('new');
        const probe = document.createElement('span');
        probe.style.background = 'var(--change)';
        document.body.append(probe);
        const same = getComputedStyle(chip).backgroundColor === getComputedStyle(probe).backgroundColor;
        probe.remove();
        chip.classList.remove('new');
        return same;
      });
      expect(marked).toBe(true);
      await expectSwitch(await viewSwitch(page, isMobile), 0);
      const panel = isMobile ? page.getByRole('dialog', { name: 'More' }) : await openMore(page, isMobile);
      await expectSwitch(panel.getByRole('radiogroup', { name: 'Text size' }), 1);
      if (!isMobile) return;

      await closeMore(page, isMobile);
      // A block that opens as its source, which has a preview.
      await editBlock(page, 'code', isMobile, 'code block');
      await expectSwitch(page.getByRole('group', { name: 'Show the draft' }), 0);
    });
  });
}

// The colour a background declaration comes to on the page.
const painted = (page: Page, background: string) =>
  page.evaluate((b) => {
    const probe = document.createElement('span');
    probe.style.background = b;
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  }, background);

const look = (l: Locator) =>
  l.evaluate((el) => {
    const s = getComputedStyle(el);
    return { background: s.backgroundColor, border: `${s.borderTopWidth} ${s.borderTopColor}`, radius: s.borderTopLeftRadius, color: s.color, weight: s.fontWeight, size: s.fontSize };
  });

// A pill of the bar's: surface, with a line border on the switch and none on the header's pills.
async function expectPill(l: Locator, bordered = false) {
  const page = l.page();
  const { border, ...rest } = await look(l);
  expect(rest).toMatchObject({ background: await painted(page, 'var(--surface)'), radius: '999px' });
  if (bordered) expect(border).toBe(`1px ${await painted(page, 'var(--line)')}`);
  else expect(border).toMatch(/^0px /);
}

// The switch: a pill of words in ink, the chosen one, the
// chosen'th, in an inner pill of stone.
async function expectSwitch(group: Locator, chosen: number) {
  const page = group.page();
  await expectPill(group, true);
  const [stone, ink] = [await painted(page, 'color-mix(in srgb, var(--line) 70%, var(--paper))'), await painted(page, 'var(--ink)')];
  const options = await group.locator('button, label').all();
  expect(options.length).toBeGreaterThan(chosen);
  for (const [i, option] of options.entries()) {
    // The pointer may rest on one after a press.
    expect(await look(option)).toMatchObject({ background: i === chosen ? stone : 'rgba(0, 0, 0, 0)', radius: '999px', color: ink, weight: '600', size: '14px' });
    const box = (await option.boundingBox())!;
    if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
}

test('the review bar stays at the top as the doc scrolls, the navigator in its line’s place on a desktop, and a change stepped to lands below it', async ({
  page,
  isMobile,
}) => {
  await openReview(page, `# The spec\n\n${filler}\n`);
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  const header = page.getByRole('banner');

  // A change taller than the window, at the doc's end: stepping to it puts its top where the window is
  // uncovered.
  const added = `The added ${'step '.repeat(1500)}end.`;
  writeFileSync(path.join(work, 'spec.md'), `# The spec\n\n${filler}\n\n${added}\n`);
  await expect(versionChip(page)).toHaveClass(/\bnew\b/);
  await fromChip(page, /since you last looked$/, isMobile);
  const changes = page.getByRole('region', { name: 'Changes' });
  await expect(changes).toContainText('1 of 1');
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);

  const bar = await box(header);
  expect(bar.y).toBe(0);
  expect(bar.height).toBe(48);
  if (!isMobile) {
    await expect(header.locator('.app-header-bar')).toBeHidden();
    const navigator = await box(changes);
    expect(navigator.y).toBe(0);
    expect(navigator.y + navigator.height).toBeLessThanOrEqual(bar.height);
  }
  // Its first line's text, which is what's scrolled to, sits a few pixels into the paragraph's line box.
  const below = async () => (await box(doc.getByText(/^The added/))).y - bar.height;
  await expect.poll(async () => (await below()) <= 0 && (await below()) >= -6).toBe(true);
});

// Going through versions, the navigator takes the place of the controls the owner isn't using then: the
// review bar's line with the threads column beside the doc, the bottom bar narrower, where the bar's chip
// says what's shown.
for (const medium of [false, true]) {
  test(`in every mode, the navigator through versions takes the review bar’s line’s place beside the threads column, and the bottom bar’s narrower, until closed${medium ? ', at a medium width' : ''}`, async ({
    page,
    isMobile,
  }) => {
    if (medium) await page.setViewportSize({ width: 900, height: 800 });
    const bottom = medium || isMobile;
    await openReview(page, `# The spec\n\n${filler}\n`);
    await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
    writeFileSync(path.join(work, 'spec.md'), `# The spec, revised\n\n${filler}\n`);
    const chip = versionChip(page);
    await expect(chip).toHaveClass(/\bnew\b/);
    const header = page.getByRole('banner');
    const line = header.locator('.app-header-bar');
    const threadsBar = page.getByRole('navigation', { name: 'Threads' });
    const changes = page.getByRole('region', { name: 'Changes' });
    const version = page.getByRole('region', { name: 'Version' });

    const expectPlaced = async (navigator: Locator, shows: string) => {
      await expect(navigator).toBeVisible();
      if (bottom) {
        await expect(line).toBeVisible();
        await expect(chip).toHaveText(`${shows} ▾`);
        await expect(chip).toHaveClass(/\bnew\b/);
        await expect(threadsBar).toHaveCount(0);
        const [b, n] = [await box(page.locator('.bottom-bar')), await box(navigator)];
        expect(Math.round(b.y + b.height)).toBe(page.viewportSize()!.height);
        expect(n.y).toBeGreaterThanOrEqual(b.y);
      } else {
        await expect(line).toBeHidden();
        const [h, n] = [await box(header), await box(navigator)];
        expect(n.y).toBe(h.y);
        expect(n.y + n.height).toBeLessThanOrEqual(h.y + h.height);
      }
      // Nothing sticks between the bar and the doc: scrolled, the doc shows right under the bar.
      await page.evaluate(() => window.scrollTo(0, 400));
      const h = await box(header);
      const under = [page.viewportSize()!.width / 3, h.y + h.height + 2];
      expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.matches('iframe.doc-frame'), under)).toBe(true);
    };
    const expectBack = async () => {
      await expect(page.locator('.changes-bar')).toHaveCount(0);
      await expect(line).toBeVisible();
      await expect(chip).toHaveText(/^v2 · /);
      await expect(bottom ? threadsBar : header.getByRole('button', { name: /^Threads \(/ })).toBeVisible();
    };

    await fromChip(page, /since you last looked$/, isMobile);
    await expectPlaced(changes, 'v1→v2');
    await press(changes.getByRole('button', { name: 'Done' }), isMobile);
    await expectBack();

    await fromChip(page, /^v1/, isMobile);
    await expectPlaced(version, 'v1');
    await press(version.getByRole('button', { name: 'Compare with latest' }), isMobile);
    await expectPlaced(changes, 'v1→v2');
    await press(changes.getByRole('button', { name: 'Close' }), isMobile);
    await expectBack();
  });
}

test('the thread list and the versions beside the doc stick under the review bar, as tall as the window leaves', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone opens them as sheets');
  await openReview(page, `# The spec\n\n${filler}\n`);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
  const expectUnderBar = async (panel: Locator) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
    const bar = (await box(page.getByRole('banner'))).height;
    expect((await box(panel)).y).toBeCloseTo(bar + 16, 0);
    const room = await panel.evaluate((el) => parseFloat(getComputedStyle(el).maxHeight));
    expect(room).toBeCloseTo(page.viewportSize()!.height - 32 - bar, 0);
    await page.evaluate(() => window.scrollTo(0, 0));
  };

  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await expectUnderBar(page.locator('.threads-column.listing .thread-list'));
  await fromChip(page, 'All versions', false);
  await expectUnderBar(page.getByRole('complementary', { name: 'Versions' }).locator('.versions'));
});

test('on a desktop, Threads (n) in the review bar shows the list in the column, pressed as the view switch’s pressed side, until pressed again or Escape', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s Threads is in its bottom bar, as before');
  const review = await openReview(page, '# The spec\n\nA first passage.\n\nA second passage.\n');
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
  await shit('comment', review, 'first', 'About the first.');
  await shit('comment', review, 'second', 'About the second.');
  const header = page.getByRole('banner');
  const threads = header.getByRole('button', { name: 'Threads (2)' });
  const list = page.getByRole('complementary', { name: 'All threads' });
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  const background = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
  const unpressed = await background(threads);
  const width = (await box(threads)).width;

  await threads.click();
  await page.mouse.move(0, 0);
  await expect(list.getByRole('tab')).toHaveText(['New (2)', 'Open (2)', 'Resolved (0)']);
  await expect(column).toBeHidden();
  await expect(threads).toHaveAttribute('aria-pressed', 'true');
  const rendered = header.getByRole('group', { name: 'Show the doc' }).getByRole('button', { name: 'Rendered' });
  await expect(rendered).toHaveAttribute('aria-pressed', 'true');
  expect(await background(threads)).toBe(await background(rendered));
  expect(await background(threads)).not.toBe(unpressed);
  expect((await box(threads)).width).toBe(width);

  await threads.click();
  await expect(list).toBeHidden();
  await expect(column).toBeVisible();
  await expect(threads).toHaveAttribute('aria-pressed', 'false');

  await threads.click();
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(threads).toHaveAttribute('aria-pressed', 'false');
  await expect(threads).toBeFocused();
});

test('the agent’s state is a dot in its colour: live while it listens, status while busy, muted while disconnected', async ({ page }) => {
  const agent = await McpSession.start(work);
  // The token each state's dot is drawn in.
  const dot = () =>
    page.locator('.review-header .review-state .state-dot').evaluate((el) => {
      const colour = (token: string) => {
        const probe = document.createElement('span');
        probe.style.background = `var(${token})`;
        document.body.append(probe);
        const c = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return c;
      };
      const drawn = getComputedStyle(el).backgroundColor;
      return ['--live', '--status', '--muted'].find((t) => colour(t) === drawn);
    });
  const state = page.locator('.review-header .review-state');
  let review: string;
  try {
    review = await openReview(page, '# The spec\n', (name) => agent.share(name));
    await expect(state).toContainText('Agent busy');
    expect(await dot()).toBe('--status');
    const listening = background('wait', review);
    await expect(state).toContainText('Agent listening');
    expect(await dot()).toBe('--live');
    await listening.stop().catch(() => {});
  } finally {
    await agent.close();
  }
  await expect(state).toContainText('Agent disconnected');
  expect(await dot()).toBe('--muted');

  // A wait, as a resumed session's, connects the review again.
  const listening = background('wait', review);
  try {
    await expect(state).toContainText('Agent listening');
    expect(await dot()).toBe('--live');
  } finally {
    await listening.stop().catch(() => {});
  }
});

test('the connection notice sticks with the review bar, under its line, and what sticks under the header clears it', async ({ page, isMobile }) => {
  let drop = false;
  const sockets: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/.*/, (ws) => {
    if (drop) return void ws.close();
    sockets.push(ws);
    ws.connectToServer();
  });
  await openReview(page, `# The spec\n\n${filler}\n`);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();

  drop = true;
  await Promise.all(sockets.map((s) => s.close()));
  const header = page.getByRole('banner');
  const notice = header.locator('.notice-line');
  await expect(notice).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  const bar = await box(header);
  const line = await box(page.locator('.app-header-bar'));
  expect(bar.y).toBe(0);
  expect((await box(notice)).y).toBeGreaterThanOrEqual(line.y + line.height);
  expect((await box(notice)).y + (await box(notice)).height).toBeLessThanOrEqual(bar.height);
  if (isMobile) return;
  // The thread list sticks under the header, notice and all.
  await page.getByRole('button', { name: /^Threads \(/ }).click();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
  expect((await box(page.locator('.threads-column.listing .thread-list'))).y).toBeCloseTo((await box(header)).height + 16, 0);
});

test('the header doesn’t move when the review takes its placeholder’s place', async ({ page, isMobile }) => {
  mkdirSync(path.join(work, 'docs'));
  writeFileSync(path.join(work, 'docs', 'spec.md'), '# The spec\n');
  const review = await share(work, 'docs/spec.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  // What the page sends waits until released, so it stays on the placeholder until then.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => void released.then(() => server.send(m)));
  });
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  await expect(page.getByRole('status').filter({ hasText: 'Opening the review…' })).toBeVisible();
  const bar = page.locator('.app-header-bar');
  const opening = await box(bar);
  const sketched = await box(page.locator('.placeholder-chip'));
  // A phone's bar has neither the switch nor its sketch.
  const sketchedSwitch = isMobile ? undefined : await box(page.locator('.placeholder-switch'));

  release();
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
  await expect(page.locator('.placeholder-header')).toHaveCount(0);
  expect(await box(bar)).toEqual(opening);
  // The chip's sketch has its size; where each stands follows the path before it, sketched or real.
  const chip = await box(page.locator('button.version-chip'));
  expect([chip.y, chip.height]).toEqual([sketched.y, sketched.height]);
  expect(Math.abs(chip.width - sketched.width)).toBeLessThanOrEqual(1);
  // On a phone the file name takes the line's room, so the chip stands by ⋯, sketched or real.
  if (isMobile) expect(Math.abs(chip.x - sketched.x)).toBeLessThanOrEqual(1);
  if (sketchedSwitch) {
    const drawn = await box(page.locator('.bar-switch .switch'));
    expect([drawn.y, drawn.height]).toEqual([sketchedSwitch.y, sketchedSwitch.height]);
    expect(Math.abs(drawn.width - sketchedSwitch.width)).toBeLessThanOrEqual(2);
  }
});

// The loopback daemon's server sends no notifications.
const NO_SENDER = "This server doesn't send notifications.";

test('⋯ opens a panel under it with Notify me, saying why it can’t be had, Text size and Home; Tab moves through it, and Escape or a press elsewhere closes it', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone opens it as a sheet, tested below');
  await openReview(page, '# The spec\n');
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
  const more = page.getByRole('banner').getByRole('button', { name: 'More' });
  await expect(more).toHaveAttribute('aria-expanded', 'false');

  await more.focus();
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(more).toBeFocused();
  const panel = page.locator(`[id="${await more.getAttribute('aria-controls')}"]`);
  const [button, opened] = [await box(more), await box(panel)];
  expect(opened.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(opened.x + opened.width).toBeCloseTo(button.x + button.width, 0);

  const notify = panel.getByRole('switch', { name: 'Notify me' });
  await expect(notify).toHaveAccessibleDescription(NO_SENDER);
  const why = await box(panel.getByText(NO_SENDER));
  expect(why.y).toBeGreaterThanOrEqual((await box(notify)).y + (await box(notify)).height);
  await page.keyboard.press('Tab');
  await expect(notify).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('switch', { name: 'Let the agent merge conflicts' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('radiogroup', { name: 'Text size' }).getByRole('radio', { name: 'Default' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('link', { name: 'Home' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(more).toBeFocused();
  await expect(more).toHaveAttribute('aria-expanded', 'false');

  await more.click();
  await expect(panel).toBeVisible();
  await page.locator('main').click({ position: { x: 4, y: 4 } });
  await expect(panel).toBeHidden();

  await more.click();
  await panel.getByRole('link', { name: 'Home' }).click();
  await expect(page).toHaveURL(new RegExp(`${LINE}/$`));
});

test('in a window shorter than ⋯’s panel, as a phone’s on its side, the panel scrolls to its end', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone opens it as a sheet, which scrolls');
  await page.setViewportSize({ width: 844, height: 320 });
  await openReview(page, '# The spec\n');
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
  const home = (await openMore(page, false)).getByRole('link', { name: 'Home' });
  await home.scrollIntoViewIfNeeded();
  await expect(home).toBeInViewport();
});

test('on a phone, ⋯ opens a sheet over the threads’ sheets with the full path, the agent’s state, Show as, Notify me, Text size and Home, and a tap on what it covers closes it', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'a desktop opens a panel, tested above');
  mkdirSync(path.join(work, 'docs'));
  writeFileSync(path.join(work, 'docs', 'spec.md'), '# The spec\n');
  await openReview(page, '', () => share(work, 'docs/spec.md'));
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();

  // Over a sheet of the threads' as well.
  await press(page.getByRole('button', { name: /^Threads/ }), isMobile);
  const list = page.getByRole('dialog', { name: 'All threads' });
  await expect(list).toBeVisible();
  const panel = await openMore(page, isMobile);
  const sheet = page.getByRole('dialog', { name: 'More' });
  await expect(sheet).toBeVisible();
  await expect(list).toBeVisible();
  const items = await panel
    .locator(':scope > .overflow-items > *, :scope > .overflow-item')
    .evaluateAll((es) => es.filter((e) => e.checkVisibility()).map((e) => e.textContent));
  expect(items).toEqual([
    'Share this reviewSend a link to someone who should read it›',
    'docs/spec.md',
    'Agent busy · comments wait until it checks again',
    'Show asRenderedSource',
    `Notify me${NO_SENDER}`,
    'Let the agent merge conflictsWhen your edit and the agent’s change touch the same words, the agent merges them, or asks you when it can’t tell.',
    'Text sizeAAAA',
    'Home',
  ]);
  // All of it, Home too, without a scroll.
  expect(await sheet.evaluate((s) => s.scrollHeight - s.clientHeight)).toBe(0);
  for (const covered of [await box(list), await box(sheet.getByRole('button', { name: 'Close' }))]) {
    const at = [covered.x + covered.width / 2, covered.y + covered.height / 2];
    expect(await sheet.evaluate((s, [x, y]) => s.contains(document.elementFromPoint(x, y)), at)).toBe(true);
  }

  // A control folded into it works there.
  await press(panel.getByRole('button', { name: 'Source' }), isMobile);
  await expect(doc.locator('.source-line').first()).toHaveText('# The spec');
  await expect(panel.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');

  await page.locator('.sheet-backdrop').tap({ position: { x: 20, y: (await box(sheet)).y - 10 } });
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('banner').getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'false');
});

// The bar is the window less its 2rem sides, up to 56rem without the threads column beside the doc (under
// 60rem) and 96rem with it. With Share in it the folder folds under an 86rem bar, the agent's words under 60rem,
// the version chip's age under 60rem with that column and 50rem without, the view switch under 42rem; each width is
// some way from a step, so a scrollbar doesn't move it across.
const FOLDS = [
  { window: 1500, folded: [] },
  { window: 1400, folded: ['folder'] },
  { window: 1280, folded: ['folder'] },
  { window: 1216, folded: ['folder'] },
  { window: 1128, folded: ['folder'] },
  { window: 1048, folded: ['folder'] },
  { window: 1000, folded: ['folder', 'words', 'age'] },
  { window: 900, folded: ['folder', 'words'] },
  { window: 840, folded: ['folder', 'words', 'age'] },
  { window: 760, folded: ['folder', 'words', 'age'] },
  { window: 712, folded: ['folder', 'words', 'age', 'view switch'] },
];

test('while Tell the agent shows, the agent’s dot keeps its whole width in a narrowing bar, beside a long file name and agent name', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  test.skip(isMobile, 'a phone has Tell the agent in its bottom bar');
  const name = 'a-file-name-much-too-long-for-the-bar-to-show-whole-beside-everything-else.md';
  writeFileSync(path.join(work, name), '# The spec\n\nA first passage.\n');
  const agent = await McpSession.start(work, undefined, ['--agent-name', 'x'.repeat(32)]);
  try {
    await openReview(page, '', () => agent.share(name));
    await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'The spec' })).toBeVisible();
    // What gets cut is the state around the dot, which would clip it.
    const state = page.locator('.review-header .review-state');
    const dot = (await box(state.locator('.state-dot'))).width;

    const field = await editParagraph(page, 'passage', false);
    await typeInField(field, 'A first passage, edited.');
    await saveEdit(page, false);
    const tell = page.getByRole('banner').getByRole('button', { name: /^Tell x+/ });

    // Above and under a 74rem bar, where Tell the agent shortens.
    for (const window of [1280, 1216, 1100, 1000, 960]) {
      await page.setViewportSize({ width: window, height: 720 });
      await expect(tell, `Tell at ${window}px`).toBeVisible();
      expect((await box(state)).width, `the agent’s state at ${window}px`).toBeGreaterThanOrEqual(dot);
      // The name is cut, and the count after it shows whole.
      expect(await tell.locator('.tell-name').evaluate((n) => n.scrollWidth > n.clientWidth), `the name cut at ${window}px`).toBe(true);
      await expect(tell.locator('.tell-count'), `count at ${window}px`).toHaveText('(1)');
      const [button, count] = [await box(tell), await box(tell.locator('.tell-count'))];
      expect(count.x + count.width, `the count inside Tell at ${window}px`).toBeLessThanOrEqual(button.x + button.width);
      expect(await page.locator('.app-header-bar').evaluate((b) => b.scrollWidth - b.clientWidth), `overflow at ${window}px`).toBe(0);
    }
  } finally {
    await agent.close();
  }
});

test('with Share in the bar, a long folder is cut before the agent’s words, and they before the file name', async ({ page, isMobile }) => {
  needsRelease('1.4.0');
  test.skip(isMobile, 'a phone’s bar has neither the folder nor the words');
  const dir = 'docs/superpowers/specs/payments/providers';
  mkdirSync(path.join(work, dir), { recursive: true });
  writeFileSync(path.join(work, dir, 'rate-limits.md'), '# Rate limits\n\nA first passage.\n\nA second passage.\n');
  const review = await openReview(page, '', () => share(work, `${dir}/rate-limits.md`));
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Rate limits' })).toBeVisible();
  // Two threads with unread replies, for the stepper to take its room.
  await shit('comment', review, 'first', 'About the first.');
  await shit('comment', review, 'second', 'About the second.');
  const header = page.getByRole('banner');
  await expect(header.getByRole('group', { name: 'Unread replies' })).toContainText('Unread 2');
  await expect(shareButton(page)).toBeVisible();
  const cut = (l: Locator) => l.evaluate((e) => e.scrollWidth > e.clientWidth);
  const [folder, words, name] = ['.doc-dir', '.review-header .review-state', '.doc-name'].map((c) => header.locator(c));

  await page.setViewportSize({ width: 1460, height: 720 });
  await expect(folder).toBeVisible();
  expect(await Promise.all([folder, words, name].map(cut)), 'the folder, the words and the name cut at 1460px').toEqual([true, false, false]);
  // The folder ends where the name starts, as one path.
  const [f, n] = [await box(folder), await box(name)];
  expect(Math.abs(f.x + f.width - n.x)).toBeLessThan(1);

  await page.setViewportSize({ width: 1260, height: 720 });
  await expect(folder).toBeHidden();
  expect(await Promise.all([words, name].map(cut)), 'the words and the name cut at 1260px').toEqual([true, false]);
  expect((await box(words)).width, 'the words at 1260px').toBeGreaterThan(100);
});

test('narrowing the bar folds the path’s folder, the agent’s words, the version chip’s age, then the view switch into ⋯, where they work as in the bar, never the chip, Threads and the Unread stepper', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.4.0');
  test.skip(isMobile, 'a phone has them all in ⋯, tested above');
  mkdirSync(path.join(work, 'docs'));
  writeFileSync(path.join(work, 'docs', 'spec.md'), '# The spec\n\nA first passage.\n\nA second passage.\n');
  const review = await openReview(page, '', () => share(work, 'docs/spec.md'));
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  // Two threads with replies the owner hasn't seen, for the stepper to show.
  await shit('comment', review, 'first', 'About the first.');
  await shit('comment', review, 'second', 'About the second.');
  const header = page.getByRole('banner');
  const inBar = {
    folder: header.locator('.doc-dir'),
    words: header.locator('.review-header .state-words'),
    age: versionChip(page).locator('.chip-age'),
    'view switch': header.locator('.bar-switch'),
  };
  const button = page.getByRole('button', { name: 'Threads (2)' });
  const stepper = page.getByRole('group', { name: 'Unread replies' });
  await expect(stepper).toContainText('Unread 2');

  for (const { window, folded } of FOLDS) {
    await page.setViewportSize({ width: window, height: 720 });
    for (const [item, l] of Object.entries(inBar)) await expect(l, `${item} at ${window}px`).toBeVisible({ visible: !folded.includes(item) });
    // In the bar with the threads column beside the doc, in the bottom bar without it.
    const beside = window >= 960;
    // The stepper is one button in the bottom bar.
    const threads = { button, stepper: beside ? stepper : page.getByRole('button', { name: 'Unread 2' }) };
    for (const [item, l] of Object.entries(threads)) {
      await expect(l, `${item} at ${window}px`).toBeVisible();
      await expect(header.locator('.header-actions').filter({ has: l }), `${item} in the bar at ${window}px`).toHaveCount(beside ? 1 : 0);
      await expect(page.getByRole('navigation', { name: 'Threads' }).filter({ has: l }), `${item} in the bottom bar at ${window}px`).toHaveCount(beside ? 0 : 1);
    }
    // The dot and the chip stay.
    expect((await box(header.locator('.review-header .review-state'))).width).toBeGreaterThan(0);
    await expect(versionChip(page), `chip at ${window}px`).toBeVisible();
    expect((await box(header)).height).toBe(48);
    expect(await page.locator('.app-header-bar').evaluate((b) => b.scrollWidth - b.clientWidth)).toBe(0);

    const panel = await openMore(page, false);
    const inPanel = {
      folder: panel.getByText('docs/spec.md', { exact: true }),
      words: panel.getByText('Agent busy · comments wait until it checks again'),
      age: panel.getByText(/^Updated /),
      'view switch': panel.getByRole('group', { name: 'Show the doc' }),
    };
    for (const [item, l] of Object.entries(inPanel)) await expect(l, `${item} in ⋯ at ${window}px`).toBeVisible({ visible: folded.includes(item) });
    await closeMore(page, false);
  }

  // At the last step, the view switch works from ⋯.
  const views = (await openMore(page, false)).getByRole('group', { name: 'Show the doc' });
  await views.getByRole('button', { name: 'Source' }).click();
  await expect(doc.locator('.source-line').first()).toHaveText('# The spec');
  await expect(views.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
});
