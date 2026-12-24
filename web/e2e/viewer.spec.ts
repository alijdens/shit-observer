import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { answerAccess, waitingRequest } from './access';
import { McpSession, shit } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { pair } from './dev';
import { diagramReported, watchDiagrams } from './diagrams';
import { LINE } from './line';
import { press, pressOverFrame } from './comments';
import { fromChip, openChip, showAs, versionChip, viewSwitch } from './reviewBar';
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

// Console errors include the browser's reports of content a security policy blocked, in the frame too.
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

// An 8×8 PNG.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4oaGBFTEMLQkAgl1GAWqNFmsAAAAASUVORK5CYII=', 'base64');

// Writes the files, shares the first one with shareDoc, pairs the app's browser and opens the review.
async function open(page: Page, files: Record<string, string | Uint8Array>, shareDoc: (name: string) => Promise<string> = (name) => share(work, name)) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    writeFileSync(path.join(work, name), content);
  }
  const review = await shareDoc(Object.keys(files)[0]);
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  return { review, doc: page.frameLocator('iframe.doc-frame') };
}

// The number of the doc version the page's cache holds as the one last shown on this browser. The
// cache saves it after the page shows it, and a reload before that drops the write.
function cachedShownVersion(page: Page, review: string): Promise<number | undefined> {
  return page.evaluate(async (review) => {
    const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('shit-review-cache-'))?.name;
    if (!name) return undefined;
    const result = <T>(req: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await result(indexedDB.open(name));
    try {
      const shown: { number: bigint } | undefined = await result(db.transaction('shown').objectStore('shown').get(review));
      return shown && Number(shown.number);
    } finally {
      db.close();
    }
  }, review);
}

const spec = [
  '# The spec',
  '',
  'Some **bold** text, [a linked doc](notes/other.md), [a missing one](missing.md) and [a site](https://example.com/page).',
  '',
  '```go',
  'func main() {}',
  '```',
  '',
  '```mermaid',
  'graph LR; A-->B',
  '```',
  '',
].join('\n');

test('a review renders its doc with its path, version and state, and follows its changes live', async ({ page, isMobile }) => {
  const errors = collectErrors(page);
  await watchDiagrams(page);
  const { doc } = await open(page, { 'spec.md': spec });
  await diagramReported(page, 'drawn');

  const header = page.locator('.review-header');
  const chip = versionChip(page);
  await expect(header.locator('.doc-name')).toHaveText('spec.md');
  await expect(chip.locator('.chip-version')).toHaveText('v1');
  // On a phone the chip's sheet says how long ago.
  await expect(chip.locator('.chip-age')).toHaveText(' · just now');
  await expect(chip.locator('.chip-age')).toBeVisible({ visible: !isMobile });
  await expect(header.locator('.review-state')).toContainText('Agent busy');
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await expect(doc.locator('strong')).toHaveText('bold');
  await expect(doc.locator('code.hljs .hljs-keyword')).toHaveText('func');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();

  await page.evaluate(() => ((window as { marker?: boolean }).marker = true));
  writeFileSync(path.join(work, 'spec.md'), spec.replace('# The spec', '# The revised spec'));
  await expect(doc.getByRole('heading', { name: 'The revised spec' })).toBeVisible();
  await expect(chip.locator('.chip-version')).toHaveText('v2');
  // Not reloaded.
  expect(await page.evaluate(() => (window as { marker?: boolean }).marker)).toBe(true);
  expect(errors).toEqual([]);
});

// A version keeps the owner's place, frame.spec.ts tests how.
test('a version the agent writes above what the owner reads leaves it where it is on screen', async ({ page }) => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
  const long = (ps: string[]) => `# Long\n\n${ps.join('\n\n')}\n`;
  const { doc } = await open(page, { 'long.md': long(paragraphs) });
  const read = doc.locator('p', { hasText: 'Paragraph 20:' });
  const onScreen = async () => (await page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top)) + (await read.evaluate((e) => e.getBoundingClientRect().top));
  await expect(read).toBeVisible();
  await page.evaluate((y) => window.scrollBy(0, y - 200), await onScreen());
  const before = await onScreen();

  const added = Array.from({ length: 3 }, (_, i) => `Added ${i + 1}: ${'a paragraph the agent added above '.repeat(5)}`);
  writeFileSync(path.join(work, 'long.md'), long([...added, ...paragraphs]));
  await expect(versionChip(page).locator('.chip-version')).toHaveText('v2');
  await expect(doc.getByText('Added 3:')).toBeAttached();
  await expect.poll(async () => Math.abs((await onScreen()) - before)).toBeLessThanOrEqual(2);
});

test('what the agent replaces in the view swaps in place, with no struck copy of the old text, and a word as long moves no line', async ({ page }) => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
  paragraphs[19] = 'Paragraph 20: the cat sat.';
  const long = (ps: string[]) => `# Long\n\n${ps.join('\n\n')}\n`;
  const { doc } = await open(page, { 'long.md': long(paragraphs) });
  await expect(doc.getByText('the cat sat.')).toBeVisible();
  const read = doc.locator('p', { hasText: 'Paragraph 20:' });
  const frameTop = () => page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
  await page.evaluate((y) => window.scrollBy(0, y - 200), (await frameTop()) + (await read.evaluate((e) => e.getBoundingClientRect().top)));
  // Where each paragraph from the one changed down is drawn in the window.
  const lines = async () => {
    const top = await frameTop();
    return (await doc.locator('body').evaluate(() => Array.from(document.querySelectorAll('#doc > p'), (p) => p.getBoundingClientRect().top).slice(19, 24))).map((y) => Math.round(top + y));
  };
  // Watched from before a version comes, as a struck copy leaves by itself.
  await doc.locator('body').evaluate((b) => {
    new MutationObserver(() => b.querySelector('.shit-removed') && b.setAttribute('data-struck', '')).observe(b, { childList: true, subtree: true });
  });
  const before = await lines();

  paragraphs[19] = 'Paragraph 20: the dog sat.';
  writeFileSync(path.join(work, 'long.md'), long(paragraphs));
  await expect(doc.getByText('the dog sat.')).toBeVisible();
  await expect.poll(lines).toEqual(before);

  paragraphs[19] = `Paragraph 20: ${'the agent wrote the whole of it again '.repeat(3)}`;
  writeFileSync(path.join(work, 'long.md'), long(paragraphs));
  await expect(read).toContainText('the whole of it again');
  await expect.poll(async () => (await lines())[0]).toBe(before[0]);
  await expect(doc.locator('body')).not.toHaveAttribute('data-struck');
});

// frame.spec.ts tests how.
test('words the agent removes from a paragraph show struck where they were, then what follows moves up to its new place', async ({ page }) => {
  const long = 'and a great deal more that the agent takes out '.repeat(8).trim();
  const written = (first: string) => `# Short\n\n${first}\n\nThe paragraph after it.\n`;
  const { doc } = await open(page, { 'short.md': written(`We ship on Friday ${long}.`) });
  const next = doc.locator('p', { hasText: 'The paragraph after it.' });
  const top = () => next.evaluate((e) => e.getBoundingClientRect().top);
  await expect(next).toBeVisible();
  const before = await top();

  // Recorded from before the version comes, as the struck words leave by themselves.
  await doc.locator('body').evaluate((b) => {
    new MutationObserver(() => {
      const run = b.querySelector('.shit-struck');
      if (!run) return;
      b.dataset.struck = run.textContent!;
      b.dataset.line = getComputedStyle(run).textDecorationLine;
    }).observe(b, { childList: true, subtree: true });
  });

  writeFileSync(path.join(work, 'short.md'), written('We ship on Friday.'));
  await expect(doc.locator('body')).toHaveAttribute('data-struck', ` ${long}`);
  await expect(doc.locator('body')).toHaveAttribute('data-line', 'line-through');
  // Gone, and its block done easing.
  await expect(doc.locator('.shit-struck, .shit-easing')).toHaveCount(0);
  const eased = await top();
  expect(eased).toBeLessThan(before - 20);
  // Where the new version puts it, as it draws it anew.
  await page.reload();
  await expect(next).toBeVisible();
  expect(Math.abs((await top()) - eased)).toBeLessThanOrEqual(1);
});

test('a version the agent writes below the view brings a toast saying so, which goes to the change and glows it', async ({ page }) => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`);
  const long = (ps: string[]) => `# Long\n\n${ps.join('\n\n')}\n`;
  const { doc } = await open(page, { 'long.md': long(paragraphs) });
  await expect(doc.getByText('Paragraph 1:')).toBeVisible();
  const changed = doc.locator('p', { hasText: 'the agent rewrote' });
  // Where the changed paragraph is drawn in the window, from its top.
  const onScreen = async () => {
    const frameTop = await page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
    const { top, bottom } = await changed.evaluate((e) => e.getBoundingClientRect());
    return { top: frameTop + top, bottom: frameTop + bottom };
  };
  const windowHeight = await page.evaluate(() => window.innerHeight);

  writeFileSync(path.join(work, 'long.md'), long([...paragraphs.slice(0, 39), 'Paragraph 40: the agent rewrote the last paragraph.']));
  await expect(changed).toBeAttached();
  const toast = page.getByRole('button', { name: 'The agent changed the doc below' });
  await expect(toast).toBeVisible();
  expect((await onScreen()).top).toBeGreaterThan(windowHeight);
  // Its glow as it arrived, out of view, played; the next one is recorded, as it lasts a moment.
  await expect(doc.locator('.marker.word-glow')).toHaveCount(0);
  await changed.evaluate(() => {
    const w = window as unknown as { glowed: boolean };
    w.glowed = false;
    new MutationObserver(() => (w.glowed ||= !!document.querySelector('.marker.word-glow'))).observe(document.body, { childList: true, subtree: true });
  });
  const glowed = () => changed.evaluate(() => (window as unknown as { glowed: boolean }).glowed);

  await toast.click();
  await expect(toast).toBeHidden();
  await expect.poll(async () => (await onScreen()).bottom).toBeLessThan(windowHeight);
  expect((await onScreen()).top).toBeGreaterThan(0);
  await expect.poll(glowed).toBe(true);
});

test('a link opens the review’s markdown doc read-only, and a link back shows the shared doc', async ({ page, isMobile }) => {
  const { doc } = await open(page, { 'spec.md': spec, 'notes/other.md': '# Other doc\n\n[Back](../spec.md)\n' });

  await doc.getByRole('link', { name: 'a linked doc' }).click();
  await expect(doc.getByRole('heading', { name: 'Other doc' })).toBeVisible();
  await expect(page.locator('.review-header')).toContainText('notes/other.md');
  await expect(page.locator('.review-header')).toContainText('Read-only');

  // A link back to the shared doc shows it as itself.
  await pressOverFrame(doc.getByRole('link', { name: 'Back' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await expect(page.locator('.review-header .review-state')).toContainText('Agent busy');

  // The source view, chosen on a linked doc, holds back on the shared doc.
  await pressOverFrame(doc.getByRole('link', { name: 'a linked doc' }), isMobile);
  await showAs(page, 'Source', isMobile);
  await expect(doc.locator('.source-line').first()).toHaveText('# Other doc');
  await page.getByRole('link', { name: /Back to/ }).click();
  await expect(doc.locator('.source-line').first()).toHaveText('# The spec');
  await expect((await viewSwitch(page, isMobile)).getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
});

test('a file a link opens slides in, its header names it with a way back, and Back and Forward slide between the files, each where it was scrolled', async ({
  page,
}) => {
  const filler = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`).join('\n\n');
  const { doc } = await open(page, {
    'docs/plan.md': `# The plan\n\n${filler}\n\n[The relay spec](specs/made-up.md)\n\n${filler}\n`,
    'docs/specs/made-up.md': `# Relay\n\n${filler}\n`,
  });
  // The moves the page made, by the animations they started (styles.css, "Moving between files"), and the
  // file drawn as each move started and as its change of file began: the one left both times, for the
  // move to draw it under the one coming.
  await page.evaluate(() => {
    const w = window as unknown as { moves: string[]; drawn: string[][] };
    w.moves = [];
    w.drawn = [];
    document.documentElement.addEventListener('animationstart', (e) => {
      if (e.animationName.startsWith('file-')) w.moves.push(e.animationName);
    });
    const shown = () => document.querySelector('.review-header .doc-path')?.getAttribute('title') ?? '';
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = ((update: () => void) => {
      const drawn = [shown()];
      w.drawn.push(drawn);
      return start(() => {
        drawn.push(shown());
        update();
      });
    }) as typeof document.startViewTransition;
  });
  const moves = () => page.evaluate(() => (window as unknown as { moves: string[] }).moves);
  const drawn = () => page.evaluate(() => (window as unknown as { drawn: string[][] }).drawn);
  const scrolled = () => page.evaluate(() => window.scrollY);
  // Until a move ends, the page takes no click, as the files are drawn moving over it.
  const moved = () => expect(page.locator('html')).not.toHaveAttribute('data-file-move');
  const path = page.locator('.review-header .doc-path');
  const back = page.locator('.review-header .back');

  const link = doc.getByRole('link', { name: 'The relay spec' });
  await link.scrollIntoViewIfNeeded();
  const planAt = await scrolled();
  expect(planAt).toBeGreaterThan(0);
  await link.click();
  await expect(path).toHaveAttribute('title', 'docs/specs/made-up.md');
  await expect(page.getByRole('link', { name: 'Back to plan.md' })).toHaveText('←plan.md');
  await expect.poll(moves).toEqual(['file-slide-in']);
  await moved();
  // At its top.
  await expect(doc.getByRole('heading', { name: 'Relay' })).toBeInViewport();
  await doc.getByText('Paragraph 30:').scrollIntoViewIfNeeded();
  const relayAt = await scrolled();
  expect(relayAt).toBeGreaterThan(0);

  // The header's way back goes Back, as the browser's does, and Forward comes again.
  await back.click();
  await expect(path).toHaveAttribute('title', 'docs/plan.md');
  await expect(back).toHaveCount(0);
  await expect.poll(scrolled).toBe(planAt);
  await page.goForward();
  await expect(path).toHaveAttribute('title', 'docs/specs/made-up.md');
  await expect.poll(scrolled).toBe(relayAt);
  await page.goBack();
  await expect(path).toHaveAttribute('title', 'docs/plan.md');
  await expect.poll(scrolled).toBe(planAt);
  expect(await moves()).toEqual(['file-slide-in', 'file-slide-out', 'file-slide-in', 'file-slide-out']);

  // With reduced motion, a short fade.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goForward();
  await expect(path).toHaveAttribute('title', 'docs/specs/made-up.md');
  await moved();
  await page.goBack();
  await expect(path).toHaveAttribute('title', 'docs/plan.md');
  await expect.poll(async () => (await moves()).slice(4)).toEqual(['file-fade-in', 'file-fade-out']);

  const plan = ['docs/plan.md', 'docs/plan.md'];
  const relay = ['docs/specs/made-up.md', 'docs/specs/made-up.md'];
  expect(await drawn()).toEqual([plan, relay, plan, relay, plan, relay]);
});

test('a link to a file, relative or absolute, opens it at the section it names, and again on a reload', async ({ page, isMobile }) => {
  const filler = Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`).join('\n\n');
  const { doc } = await open(page, {
    'docs/specs/spec.md': `# The spec\n\n- [The usage](../guide.md#usage)\n- [the guide by its path](${work}/docs/guide.md)\n`,
    'docs/guide.md': `# Guide\n\n${filler}\n\n## Usage\n\nRun it.\n`,
  });
  const path = page.locator('.review-header .doc-path');
  const usage = doc.getByRole('heading', { name: 'Usage' });

  await doc.getByRole('link', { name: 'The usage' }).click();
  await expect(usage).toBeInViewport();
  await expect(path).toHaveAttribute('title', 'docs/guide.md');
  await expect(page).toHaveURL(/#file=docs%2Fguide\.md$/);

  await page.reload();
  await expect(doc.getByRole('heading', { name: 'Guide' })).toBeVisible();
  await expect(path).toHaveAttribute('title', 'docs/guide.md');

  await page.getByRole('link', { name: 'Back to spec.md' }).click();
  await pressOverFrame(doc.getByRole('link', { name: 'the guide by its path' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'Guide' })).toBeVisible();
  await expect(path).toHaveAttribute('title', 'docs/guide.md');
});

test('the path of a file opened from a review is in no request, following links, in a new tab, on a reload and on Back', async ({ page, isMobile }) => {
  const { review, doc } = await open(page, { 'docs/spec.md': '# The spec\n\nSome **bold** text, and [the guide](secret/guide.md).\n', 'docs/secret/guide.md': '# Guide\n' });
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  // As the server gets them: without the fragment, which Playwright's URLs hold.
  const sent: string[] = [];
  page.context().on('request', (r) => sent.push(r.url().split('#')[0], r.headers()['referer'] ?? ''));
  const guide = doc.getByRole('heading', { name: 'Guide' });
  await pressOverFrame(doc.getByRole('link', { name: 'the guide' }), isMobile);
  await expect(guide).toBeVisible();
  await expect(page).toHaveURL(/\/r\/[^?#]+#file=docs%2Fsecret%2Fguide\.md$/);
  await page.reload();
  await expect(guide).toBeVisible();
  await page.goBack();
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await page.goForward();
  await expect(guide).toBeVisible();
  await page.goBack();

  // A phone has no middle click.
  if (!isMobile) {
    await shit('comment', review, 'bold', 'See [the file](docs/secret/guide.md).');
    const link = page.getByRole('article', { name: 'Thread on “bold”' }).getByRole('link', { name: 'the file' });
    const [tab] = await Promise.all([page.context().waitForEvent('page'), link.click({ button: 'middle' })]);
    await expect(tab.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Guide' })).toBeVisible();
    await expect(tab).toHaveURL(/\/r\/[^?#]+#file=docs%2Fsecret%2Fguide\.md$/);
    await tab.close();
  }

  expect(sent.length).toBeGreaterThan(0);
  expect(sent.filter((url) => /secret|spec\.md/.test(url))).toEqual([]);
});

test('an address with a file’s path in its query, from an older app, opens the file and moves the path to the fragment, as does Back to one', async ({ page }) => {
  const { doc } = await open(page, { 'docs/spec.md': '# The spec\n', 'docs/guide.md': '# Guide\n' });
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  const shared = page.url();
  const guide = doc.getByRole('heading', { name: 'Guide' });

  await page.goto(`${shared}?from=docs%2Fspec.md&link=guide.md`);
  await expect(guide).toBeVisible();
  await expect(page).toHaveURL(`${shared}#file=docs%2Fguide.md`);

  // Entries the older app left in the tab, before the page was reloaded into this one.
  await page.evaluate((shared) => {
    const state = window.history.state as { idx: number };
    window.history.pushState({ usr: null, key: 'older', idx: state.idx + 1 }, '', `${shared}?file=docs%2Fguide.md`);
    window.history.pushState({ usr: null, key: 'last', idx: state.idx + 2 }, '', shared);
  }, shared);
  await page.reload();
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await page.goBack();
  await expect(guide).toBeVisible();
  await expect(page).toHaveURL(`${shared}#file=docs%2Fguide.md`);
});

test('a file’s address typed over the review’s opens the file without loading the page again', async ({ page }) => {
  const long = 'A paragraph.\n\n'.repeat(150);
  const { doc } = await open(page, { 'docs/spec.md': `# The spec\n\n${long}`, 'docs/guide.md': `# Guide\n\n${long}` });
  const scrolledTo = (y: number) => expect.poll(() => page.evaluate((y) => (window.scrollTo(0, y), window.scrollY), y)).toBe(y);
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  const shared = page.url();
  await page.evaluate(() => ((window as unknown as { same: boolean }).same = true));
  await scrolledTo(600);
  await page.goto(`${shared}#file=docs%2Fguide.md`);
  await expect(doc.getByRole('heading', { name: 'Guide' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { same?: boolean }).same)).toBe(true);
  await scrolledTo(2000);
  await page.goBack();
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(600);
});

test('a link to a code file at a line opens it as plain text with line numbers, scrolled to that line and marking it', async ({ page, isMobile }) => {
  const code = Array.from({ length: 90 }, (_, i) => `// line ${i + 1}`);
  code[41] = 'func answer() int { return 42 } // <b>not bold</b>';
  code[59] = `var long = "${'a long string '.repeat(30)}"`;
  const errors = collectErrors(page);
  const { doc } = await open(page, {
    'docs/spec.md': '# The spec\n\n- [The answer](../cmd/main.go:42)\n- [by its fragment](../cmd/main.go#L42)\n- [past its end](../cmd/main.go:500)\n',
    'cmd/main.go': code.join('\n') + '\n',
  });
  const marked = doc.locator('.source-line[aria-current]');
  const header = page.locator('.review-header');
  const follow = (name: string) => pressOverFrame(doc.getByRole('link', { name }), isMobile);

  for (const name of ['The answer', 'by its fragment']) {
    await follow(name);
    await expect(marked).toHaveText(code[41]);
    await expect(marked).toBeInViewport();
    await expect(header.locator('.doc-path')).toHaveAttribute('title', 'cmd/main.go');
    await expect(header).toContainText('Read-only');
    await page.getByRole('link', { name: 'Back to spec.md' }).click();
  }

  // A line past the end opens the file and marks nothing.
  await follow('past its end');
  await expect(doc.locator('.source-line').first()).toHaveText(code[0]);
  await expect(marked).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to spec.md' }).click();

  await follow('The answer');
  await expect(marked).toBeInViewport();
  // A row per line, as text: no markup, no colouring, and its number in the gutter.
  await expect(doc.locator('.source-line')).toHaveCount(90);
  await expect(doc.locator('.source-line *')).toHaveCount(0);
  expect(await marked.evaluate((e) => getComputedStyle(e, '::before').content)).not.toBe('none');
  expect(await marked.evaluate((e) => getComputedStyle(e).fontFamily)).toContain('JetBrains Mono');
  expect(await marked.evaluate((e) => getComputedStyle(e).fontVariantLigatures)).toBe('none');

  // Its text selects as a doc's does.
  await marked.selectText();
  expect(await marked.evaluate(() => document.getSelection()?.toString())).toBe(code[41]);

  // A long line wraps rather than widening the page, on a phone too.
  const long = doc.locator('.source-line').nth(59);
  expect(await long.evaluate((e) => e.getBoundingClientRect().height > 2 * parseFloat(getComputedStyle(e).lineHeight))).toBe(true);
  const [pageWidth, viewport] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(pageWidth).toBe(viewport);
  expect(errors).toEqual([]);
});

test('a link in a comment opens the file it names, resolved from the file the comment is on, then the project’s root', async ({ page, isMobile }) => {
  const { review, doc } = await open(page, { 'docs/specs/spec.md': '# The spec\n\nSome **bold** text.\n', 'docs/foo.md': '# Foo\n' });
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  await shit('comment', review, 'bold', 'See [foo](docs/foo.md).');
  await press(page.getByRole('group', { name: 'Unread replies' }).getByRole('button', { name: 'Next unread' }), isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “bold”' });
  await press(thread.getByRole('link', { name: 'foo' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'Foo' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'docs/foo.md');
});

test('a web link in the doc or in a comment opens in a new tab, opened by the viewer, and the review stays where it was', async ({ page, isMobile }) => {
  // The tab gets a page of the test's own, so the test reaches no network.
  await page.context().route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Example</title>' }));
  const { review, doc } = await open(page, { 'spec.md': spec });
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
  const opens = async (link: Parameters<typeof press>[0], url: string) => {
    const at = page.url();
    const [tab] = await Promise.all([page.context().waitForEvent('page'), press(link, isMobile)]);
    await tab.waitForLoadState();
    expect(tab.url()).toBe(url);
    // noopener: the tab has no hold on the review page.
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    await tab.close();
    expect(page.url()).toBe(at);
    await expect(page.getByRole('status', { name: 'Link not opened' })).toBeHidden();
  };

  await opens(doc.getByRole('link', { name: 'a site' }), 'https://example.com/page');
  await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();

  await shit('comment', review, 'bold', 'See [the docs](https://example.com/docs?a=1) or [a script](javascript:alert(1)).');
  await press(page.getByRole('group', { name: 'Unread replies' }).getByRole('button', { name: 'Next unread' }), isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “bold”' });
  await opens(thread.getByRole('link', { name: 'the docs' }), 'https://example.com/docs?a=1');
  await expect(thread.getByRole('link', { name: 'the docs' })).toBeVisible();

  // Any other scheme is shown, not followed.
  await press(thread.locator('a', { hasText: 'a script' }), isMobile);
  await expect(page.getByRole('status', { name: 'Link not opened' })).toBeVisible();
  expect(page.context().pages()).toEqual([page]);
});

test('a section link and a footnote scroll the doc to their target, and back, keeping the address and history; one to nothing does nothing', async ({
  page,
}) => {
  const filler = Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1}: ${'words that fill a few lines of the doc '.repeat(4)}`).join('\n\n');
  const md = `# Top\n\nSee [the details](#the-details-v2), a claim[^why] and [nowhere](#missing).\n\n${filler}\n\n## The details (v2)\n\nHere.\n\n${filler}\n\n[^why]: Because it is so.\n`;
  const { doc } = await open(page, { 'anchors.md': md });
  const heading = doc.getByRole('heading', { name: 'The details (v2)' });
  const reference = doc.locator('a[data-footnote-ref]');
  const footnote = doc.locator('.footnotes li');
  await expect(heading).toBeAttached();
  // Whether all of it is in the window, below the review's header and above any bar at the bottom.
  const inView = async (target: typeof heading) => {
    const frameTop = await page.locator('iframe.doc-frame').evaluate((e) => e.getBoundingClientRect().top);
    const box = await target.evaluate((e) => ({ top: e.getBoundingClientRect().top, bottom: e.getBoundingClientRect().bottom }));
    return page.evaluate(
      ({ top, bottom }) => {
        let [from, to] = [0, window.innerHeight];
        for (const el of document.querySelectorAll('[data-covers]')) {
          const r = el.getBoundingClientRect();
          if (r.height === 0) continue;
          if (el.getAttribute('data-covers') === 'top') from = Math.max(from, r.bottom);
          else to = Math.min(to, r.top);
        }
        return top >= from - 1 && bottom <= to + 1;
      },
      { top: frameTop + box.top, bottom: frameTop + box.bottom },
    );
  };
  const url = page.url();
  const entries = await page.evaluate(() => history.length);
  // Each scroll of the page, to tell one to nothing from none: at the page's top, nothing else scrolls it.
  await page.evaluate(() => {
    const w = window as unknown as { scrolls: number };
    w.scrolls = 0;
    const scrollTo = window.scrollTo.bind(window);
    window.scrollTo = ((...args: Parameters<typeof window.scrollTo>) => {
      w.scrolls++;
      scrollTo(...args);
    }) as typeof window.scrollTo;
  });
  expect(await inView(heading)).toBe(false);

  // Answered in order: the link after it scrolling once, it didn't.
  await doc.getByRole('link', { name: 'nowhere' }).click();
  await doc.getByRole('link', { name: 'the details' }).click();
  await expect.poll(() => inView(heading)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { scrolls: number }).scrolls)).toBe(1);
  await expect(page.getByText(/doesn.t open here/)).toBeHidden();

  await page.evaluate(() => window.scrollTo(0, 0));
  expect(await inView(footnote)).toBe(false);
  await reference.click();
  await expect.poll(() => inView(footnote)).toBe(true);
  await doc.locator('a[data-footnote-backref]').click();
  await expect.poll(() => inView(reference)).toBe(true);
  expect(await inView(footnote)).toBe(false);

  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => history.length)).toBe(entries);
});

test('a link to a file under a dot folder waits for the owner, across a reload, and opens once approved where the agent runs; another is denied', async ({
  page,
  isMobile,
}) => {
  const { review, doc } = await open(page, {
    'docs/spec.md': '# The spec\n\n[The notes](../.private/notes.md) and [the keys](../.private/keys.md).\n',
    '.private/notes.md': '# Private notes\n',
    '.private/keys.md': '# Keys\n',
  });
  const approve = page.getByRole('link', { name: 'Approve it here' });

  await doc.getByRole('link', { name: 'The notes' }).click();
  await expect(page.getByRole('heading', { name: '.private/notes.md needs your approval' })).toBeVisible();
  await expect(page.getByText('Waiting for your approval where the agent runs')).toBeVisible();
  const notes = await waitingRequest(review, '.private/notes.md');
  await expect(approve).toHaveAttribute('href', notes.approval_url);
  await expect(approve).toHaveAttribute('target', '_blank');

  await page.reload();
  await expect(page.getByRole('heading', { name: '.private/notes.md needs your approval' })).toBeVisible();
  await answerAccess('approve', notes.id);
  await expect(doc.getByRole('heading', { name: 'Private notes' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', '.private/notes.md');

  await page.getByRole('link', { name: 'Back to spec.md' }).click();
  await pressOverFrame(doc.getByRole('link', { name: 'the keys' }), isMobile);
  await expect(page.getByRole('heading', { name: '.private/keys.md needs your approval' })).toBeVisible();
  await answerAccess('deny', (await waitingRequest(review, '.private/keys.md')).id);
  await expect(page.getByRole('alert')).toContainText('You denied opening it.');
  await expect(doc.getByRole('heading', { name: 'Keys' })).toBeHidden();
});

// A reload asks again, as the link would, and joins the request waiting.
test('a reload of a file in a dot folder the owner denied asks for it again, and a reload while that waits shows the same request', async ({ page }) => {
  const { review, doc } = await open(page, { 'docs/spec.md': '# The spec\n\n[The keys](../.private/keys.md)\n', '.private/keys.md': '# Keys\n' });
  const waiting = page.getByRole('heading', { name: '.private/keys.md needs your approval' });
  const approve = page.getByRole('link', { name: 'Approve it here' });

  await doc.getByRole('link', { name: 'The keys' }).click();
  await expect(waiting).toBeVisible();
  const denied = await waitingRequest(review, '.private/keys.md');
  await answerAccess('deny', denied.id);
  await expect(page.getByRole('alert')).toContainText('You denied opening it.');

  await page.reload();
  await expect(waiting).toBeVisible();
  const asked = await waitingRequest(review, '.private/keys.md');
  expect(asked.id).not.toBe(denied.id);
  await expect(approve).toHaveAttribute('href', asked.approval_url);
  await page.reload();
  await expect(waiting).toBeVisible();
  await expect(approve).toHaveAttribute('href', asked.approval_url);
  expect((await waitingRequest(review, '.private/keys.md')).id).toBe(asked.id);
});

test('the owner approves a file on the approval page the review links to, and the review opens it', async ({ page }) => {
  const { doc } = await open(page, { 'docs/spec.md': '# The spec\n\n[The notes](../.private/notes.md)\n', '.private/notes.md': '# Private notes\n' });
  await doc.getByRole('link', { name: 'The notes' }).click();
  await expect(page.getByRole('heading', { name: '.private/notes.md needs your approval' })).toBeVisible();

  const [approval] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Approve it here' }).click()]);
  await expect(approval.getByRole('heading', { name: '.private/notes.md' })).toBeVisible();
  await expect(approval.getByText('Matches .* in files.ask.')).toBeVisible();
  await expect(approval.getByRole('radio', { name: 'Just this time' })).toBeChecked();
  await expect(approval.getByRole('radio', { name: /Always allow this file/ })).toBeVisible();
  await expect(approval.getByRole('radio', { name: /Stop asking for \.\*/ })).toBeVisible();
  await approval.getByRole('button', { name: 'Approve' }).click();
  await expect(approval.getByRole('heading', { name: 'Approved' })).toBeVisible();

  await expect(doc.getByRole('heading', { name: 'Private notes' })).toBeVisible();
});

// The frame loads nothing itself: an image is drawn from the bytes the viewer got.
test('an image in the doc is drawn from its file, as is one a link opens, and a remote one is a link that loads nothing', async ({ page, isMobile }) => {
  const errors = collectErrors(page);
  const fetched: string[] = [];
  page.context().on('request', (r) => void (r.url().startsWith('https://example.com/') && fetched.push(r.url())));
  // The tab gets a page of the test's own, so the test reaches no network.
  await page.context().route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Example</title>' }));
  const { doc } = await open(page, {
    'docs/spec.md': '# Pictures\n\n![the diagram](diagram.png)\n\n![a remote cat](https://example.com/cat.png)\n\n[The diagram alone](diagram.png)\n',
    'docs/diagram.png': png,
  });
  const drawn = doc.getByRole('img', { name: 'the diagram' });
  await expect(drawn).toBeVisible();
  expect(await drawn.evaluate((i: HTMLImageElement) => [i.src.slice(0, 22), i.naturalWidth])).toEqual(['data:image/png;base64,', 8]);
  await expect(doc.getByRole('img', { name: 'a remote cat' })).toBeHidden();

  const [tab] = await Promise.all([page.context().waitForEvent('page'), press(doc.getByRole('link', { name: 'a remote cat' }), isMobile)]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe('https://example.com/cat.png');
  await tab.close();
  // The tab's alone.
  expect(fetched).toEqual(['https://example.com/cat.png']);

  // Just after the tab closes, a click on the doc may still go to the page.
  await pressOverFrame(doc.getByRole('link', { name: 'The diagram alone' }), isMobile);
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'docs/diagram.png');
  await expect(doc.getByRole('img', { name: 'diagram.png' })).toBeVisible();
  expect(await page.locator('img').count()).toBe(0);
  expect(errors).toEqual([]);
});

test('an image that asks shows its alt text and Show image, asks nothing until pressed, and is drawn once approved where the agent runs', async ({
  page,
  isMobile,
}) => {
  const { review, doc } = await open(page, {
    'docs/spec.md': '# Pictures\n\n![the chart](../.private/chart.png) beside ![the chart again](../.private/chart.png)\n\n![the plan](../.private/plan.png)\n\n![nothing here](gone.png)\n',
    '.private/chart.png': png,
    '.private/plan.png': png,
  });
  const show = doc.getByRole('button', { name: 'Show image' });
  await expect(show).toHaveCount(3);
  await expect(doc.getByText('the chart', { exact: true })).toBeVisible();
  await expect(doc.getByText('nothing here')).toBeVisible();
  const asked = (path: string) => waitingRequest(review, path).then(() => true, () => false);
  expect([await asked('.private/chart.png'), await asked('.private/plan.png')]).toEqual([false, false]);

  await press(show.first(), isMobile);
  // Both are the same image.
  await expect(doc.getByText('Waiting for your approval where the agent runs.')).toHaveCount(2);
  const chart = await waitingRequest(review, '.private/chart.png');
  await expect(doc.getByRole('link', { name: 'Approve it here' }).first()).toHaveAttribute('href', chart.approval_url);
  expect(await asked('.private/plan.png')).toBe(false);

  await answerAccess('approve', chart.id);
  const drawn = doc.getByRole('img', { name: 'the chart', exact: true });
  await expect(drawn).toBeVisible();
  await expect(doc.getByRole('img', { name: 'the chart again' })).toBeVisible();
  expect(await drawn.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(8);
  await expect(show).toHaveCount(1);
  await expect(doc.getByText('the plan')).toBeVisible();
});

test('on a review whose agent disconnected a link to another doc opens it, and one to the shared doc shows it', async ({ page, isMobile }) => {
  const agent = await McpSession.start(work);
  try {
    const { doc } = await open(page, { 'spec.md': `${spec}\n[This doc](./spec.md#top)\n`, 'notes/other.md': '# Other doc\n' }, (name) => agent.share(name));
    await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
    await agent.close();
    await expect(page.locator('.review-header')).toContainText('Agent disconnected');
    const sharedDoc = page.url();
    const historyIndex = () => page.evaluate(() => (history.state as { idx: number }).idx);

    await doc.getByRole('link', { name: 'a linked doc' }).click();
    await expect(doc.getByRole('heading', { name: 'Other doc' })).toBeVisible();
    await expect(page.locator('.review-header')).toContainText('Read-only');
    await page.getByRole('link', { name: /Back to/ }).click();

    await expect(page).toHaveURL(sharedDoc);
    const at = await historyIndex();
    await pressOverFrame(doc.getByRole('link', { name: 'This doc' }), isMobile);
    // The page looks the same before and after: only the history says the link was followed.
    await expect.poll(historyIndex).toBe(at + 1);
    await expect(page).toHaveURL(sharedDoc);
    await expect(page.locator('.review-header')).toContainText('Agent disconnected');
    await expect(doc.getByRole('heading', { name: 'The spec' })).toBeVisible();
    await expect(page.getByRole('alert')).toBeHidden();
  } finally {
    await agent.close();
  }
});

test('on a phone the doc reads without horizontal page scrolling, and the header keeps the file name and state', async ({
  page,
  isMobile,
}) => {
  const wide = 'x'.repeat(400);
  const table = ['| ' + Array.from({ length: 12 }, (_, i) => `column ${i}`).join(' | ') + ' |', '|' + '---|'.repeat(12), '| ' + Array(12).fill('cell value').join(' | ') + ' |'];
  const mermaid = ['```mermaid', 'graph LR; ' + Array.from({ length: 12 }, (_, i) => `N${i}[A long node label ${i}]`).join('-->'), '```'];
  await watchDiagrams(page);
  const { doc } = await open(page, {
    'docs/specs/wide.md': ['# Wide', '', `A long paragraph ${'word '.repeat(200)}`, '', '```', wide, '```', '', ...table, '', ...mermaid, ''].join('\n'),
  });
  await diagramReported(page, 'drawn');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  await expect(doc.locator('table')).toBeVisible();

  const [pageWidth, viewport] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(pageWidth).toBe(viewport);
  // Wide blocks scroll within themselves.
  for (const selector of ['#doc > pre', '.table-view', '.diagram-view']) {
    expect(await doc.locator(selector).evaluate((e) => e.scrollWidth > e.clientWidth), selector).toBe(true);
  }
  const frameOverflow = await doc.locator('body').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(frameOverflow).toBe(0);
  // The frame takes the doc's full height: the page scrolls, the frame doesn't.
  const [frameHeight, docHeight] = await doc.locator('body').evaluate((b) => [window.innerHeight, Math.ceil(b.getBoundingClientRect().height)]);
  expect(frameHeight).toBe(docHeight);

  const header = page.locator('.review-header');
  await expect(header.locator('.doc-name')).toHaveText('wide.md');
  await expect(header.locator('.review-state')).toBeVisible();
  if (isMobile) {
    await expect(header.locator('.doc-dir')).toBeHidden();
    await expect(header.locator('.state-detail')).toBeHidden();
  } else {
    await expect(header.locator('.doc-dir')).toHaveText('docs/specs/');
    await expect(header.locator('.state-detail')).toBeVisible();
  }
  // The version chip keeps to the bar's line.
  const middle = async (l: ReturnType<Page['locator']>) => {
    const b = (await l.boundingBox())!;
    return b.y + b.height / 2;
  };
  expect(Math.abs((await middle(versionChip(page))) - (await middle(header.locator('.doc-name'))))).toBeLessThan(4);
});

// Each control is at least 44 px either way, for a finger.
async function expectTouchTargets(controls: ReturnType<Page['getByRole']>) {
  for (const c of await controls.all()) {
    const box = (await c.boundingBox())!;
    expect(Math.min(box.width, box.height), (await c.textContent()) ?? '').toBeGreaterThanOrEqual(44);
  }
}

test('the owner sees what the agent changed since the version this browser last showed, and its other versions', async ({
  page,
  isMobile,
}) => {
  const errors = collectErrors(page);
  const v1 = '# Plan\n\nThe first step.\n\nThe second step.\n';
  const v2 = '# Plan\n\nThe first step, revised.\n\nThe second step.\n\nA third step.\n';
  const { review, doc } = await open(page, { 'plan.md': v1 });
  await expect(doc.getByText('The first step.')).toBeVisible();
  // Nothing to compare with on a browser that never showed the doc.
  const chip = versionChip(page);
  await expect(chip).toHaveText(/^v1 · /);
  await expect(chip).not.toHaveClass(/\bnew\b/);
  await expect(doc.locator('.shit-removed')).toHaveCount(0);

  // A new version marks the chip in `change` blue, says so to a screen reader, and opens nothing.
  writeFileSync(path.join(work, 'plan.md'), v2);
  await expect(chip).toHaveText('v2 · 1 new ▾');
  await expect(chip).toHaveCSS('background-color', 'rgb(214, 228, 255)');
  await expect(page.getByRole('status').filter({ hasText: 'changed the doc' })).toHaveText('The agent changed the doc: v1 → v2, 2 passages changed.');
  await expect(doc.getByText('The first step, revised.')).toBeVisible();
  await expect(doc.locator('.shit-removed')).toHaveCount(0);
  const bar = page.getByRole('region', { name: 'Changes' });
  await expect(bar).toHaveCount(0);

  // Its menu says who updated the doc and when, then the ways into its changes and versions.
  const menu = await openChip(page, isMobile);
  await expect(page.getByText(/updated the doc/)).toHaveText('The agent updated the doc just now');
  await expect(menu.getByRole('menuitem')).toHaveText(['Show the 2 changes since you last looked', /^v2/, /^v1/, 'All versions']);
  if (isMobile) {
    await expect(page.getByRole('dialog', { name: 'Version' })).toBeVisible();
    await expectTouchTargets(menu.getByRole('menuitem'));
    await press(menu.getByRole('menuitem', { name: 'Show the 2 changes since you last looked' }), isMobile);
  } else {
    // A menu by keyboard: the arrows go through it, Escape gives the focus back, Enter picks.
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem').nth(1)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(menu.getByRole('menuitem', { name: 'All versions' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Enter');
    // The navigator takes the chip's focus, with no ring: it isn't a control.
    await expect(bar).toBeFocused();
    await expect(bar).toHaveCSS('outline-style', 'none');
  }
  await expect(bar).toContainText('Changes since v1, the version you last saw on this device, up to v2');
  await expect(bar).toContainText('1 of 2');
  await expect(doc.locator('.shit-removed')).toHaveText('The first step.');
  await expect(doc.locator('.shit-removed')).toHaveCSS('text-decoration-line', 'line-through');
  await expect.poll(() => doc.locator('body').evaluate(() => CSS.highlights.get('shit-added')?.size)).toBe(2);
  await expect(doc.locator('#marks .shit-mark')).toHaveCount(3);

  if (isMobile) {
    await expectTouchTargets(bar.getByRole('button'));
    // The changes read without scrolling sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
    expect(await doc.locator('body').evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  }
  await bar.getByRole('button', { name: 'Next change' }).click();
  await expect(bar).toContainText('2 of 2');
  await bar.getByRole('button', { name: 'Hide highlights' }).click();
  await expect(doc.locator('.shit-removed')).toHaveCount(0);
  await expect(doc.locator('#marks .shit-mark')).toHaveCount(0);
  await bar.getByRole('button', { name: 'Show highlights' }).click();
  await expect(doc.locator('.shit-removed')).toHaveCount(1);

  await bar.getByRole('button', { name: 'Done' }).click();
  await expect(bar).toHaveCount(0);
  await expect(doc.locator('.shit-removed')).toHaveCount(0);
  await expect(chip).not.toHaveClass(/\bnew\b/);
  // Kept on this browser.
  await expect.poll(() => cachedShownVersion(page, review)).toBe(2);
  await page.reload();
  await expect(doc.getByText('The first step, revised.')).toBeVisible();
  await expect(chip).toHaveText(/^v2 · /);
  await expect(chip).not.toHaveClass(/\bnew\b/);

  await fromChip(page, 'All versions', isMobile);
  const list = page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'Versions' });
  const threadsColumn = page.getByRole('complementary', { name: 'Threads beside the doc' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list.getByRole('listitem').first()).toContainText(/v2.*Showing.*Last seen on this device/);
  if (isMobile) {
    // A sheet from the bottom of the screen.
    const sheet = (await list.boundingBox())!;
    expect(Math.round(sheet.y + sheet.height)).toBe(page.viewportSize()!.height);
    await expect(list).toHaveCSS('border-radius', '16px 16px 0px 0px');
    await expectTouchTargets(list.getByRole('button'));
  } else {
    // Beside the doc in the threads column's place, with nothing over the doc.
    const area = (await page.locator('.doc-area').boundingBox())!;
    const side = (await list.boundingBox())!;
    expect(side.x).toBeGreaterThanOrEqual(area.x + area.width);
    expect(Math.abs(side.y - area.y)).toBeLessThan(2);
    await expect(threadsColumn).toBeHidden();
    await expect(page.locator('.sheet-backdrop')).toHaveCount(0);
  }
  await list.getByRole('button', { name: /^v1/ }).click();
  const version = page.getByRole('region', { name: 'Version' });
  await expect(version).toContainText(/v1, recorded .*, read-only/);
  await expect(page.getByRole('navigation', { name: 'Threads' })).toBeHidden();
  await expect(doc.getByText('The first step.')).toBeVisible();
  // On a desktop it stays open to go through the versions; on a phone opening one closes it.
  await expect(list).toHaveCount(isMobile ? 0 : 1);
  if (!isMobile) await expect(list.getByRole('listitem').last()).toContainText(/v1.*Showing/);

  await version.getByRole('button', { name: 'Compare with latest' }).click();
  await expect(bar).toContainText('Changes from v1 to v2');
  await expect(bar).toContainText('1 of 2');
  await expect(doc.locator('.shit-removed')).toHaveText('The first step.');
  await bar.getByRole('button', { name: 'Close' }).click();
  await expect(bar).toHaveCount(0);
  await expect(doc.locator('.shit-removed')).toHaveCount(0);

  // One between two older versions hides them.
  writeFileSync(path.join(work, 'plan.md'), `${v2}\nA fourth step.\n`);
  await expect(doc.getByText('A fourth step.')).toBeVisible();
  if (isMobile) await fromChip(page, 'All versions', isMobile);
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await list.getByRole('combobox').first().selectOption('1');
  await list.getByRole('combobox').last().selectOption('2');
  await list.getByRole('button', { name: 'Compare', exact: true }).click();
  await expect(bar).toContainText('Changes from v1 to v2');
  await bar.getByRole('button', { name: 'Close' }).click();
  await expect(bar).toHaveCount(0);
  if (!isMobile) {
    // With the focus in the doc, which keeps its keys from the page.
    await doc.getByText('The first step, revised.').click();
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(threadsColumn).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('on a phone, the version chip’s sheet is as tall as its menu, up to the bar, without a scroll', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop opens a menu under the chip');
  const { doc } = await open(page, { 'plan.md': '# Plan\n\nStep 1.\n' });
  await expect(doc.getByText('Step 1.')).toBeVisible();
  for (let n = 2; n <= 6; n++) {
    writeFileSync(path.join(work, 'plan.md'), `# Plan\n\nStep ${n}.\n`);
    await expect(versionChip(page)).toHaveText(new RegExp(`^v${n}\\b`));
  }
  // Shorter than a phone held upright, so the menu is taller than the threads' sheets' 55%.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 });
  const menu = await openChip(page, isMobile);
  await expect(menu.getByRole('menuitem')).toHaveCount(7);
  const sheet = page.getByRole('dialog', { name: 'Version' });
  expect(await sheet.evaluate((s) => s.scrollHeight - s.clientHeight)).toBe(0);
});

test('stepping to a change in rows hidden under a table’s height limit scrolls the table and the page to it', async ({ page, isMobile }) => {
  const errors = collectErrors(page);
  const table = (note: string) =>
    ['| Name | Note |', '|---|---|', ...Array.from({ length: 20 }, (_, i) => `| row ${i + 1} | ${i === 19 ? note : `note ${i + 1}`} |`)].join('\n');
  const filler = 'Filler text. '.repeat(300);
  const doc = (note: string) => `# Plan\n\nThe intro.\n\n${filler}\n\n${table(note)}\n\n${filler}\n`;
  const { doc: frame } = await open(page, { 'plan.md': doc('old note') });
  await expect(frame.getByText('old note')).toBeAttached();

  writeFileSync(path.join(work, 'plan.md'), doc('new note').replace('The intro.', 'The intro, revised.'));
  await expect(versionChip(page)).toHaveClass(/\bnew\b/);
  await fromChip(page, /since you last looked$/, isMobile);
  const bar = page.getByRole('region', { name: 'Changes' });
  await expect(bar).toContainText('1 of 2');
  await bar.getByRole('button', { name: 'Next change' }).click();
  await expect(bar).toContainText('2 of 2');

  // Within the table's box, and a third of the way down the part of the screen the review bar and the
  // navigator leave (in the bar's line's place on a desktop, the bottom bar's on a phone), as any change
  // the page scrolls to. The box scrolled to its end may still hide under a pixel of the last row, as its
  // scroll height is rounded to whole pixels.
  const cell = frame.locator('td', { hasText: 'new note' });
  const view = frame.locator('.table-view');
  const height = page.viewportSize()!.height;
  const reviewBar = (await page.getByRole('banner').boundingBox())!;
  await expect
    .poll(async () => {
      const [c, v] = [(await cell.boundingBox())!, (await view.boundingBox())!];
      const [top, bottom] = [reviewBar.y + reviewBar.height, isMobile ? (await page.locator('.bottom-bar').boundingBox())!.y : height];
      return c.y >= v.y && c.y + c.height <= v.y + v.height + 1 && Math.abs(c.y - (top + (bottom - top) / 3)) < 20;
    })
    .toBe(true);
  expect(errors).toEqual([]);
});
