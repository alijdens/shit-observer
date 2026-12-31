import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { background, McpSession, shit } from './agent';
import type {} from './app-pairing';
import { bundle, loadBundle } from './bundle';
import { comment, nextUnread, openThread, press, pressOverFrame, select, sheetActions, unreadStepper, wordAt, wordIn } from './comments';
import { pair } from './dev';
import { diagramReported, watchDiagrams } from './diagrams';
import { LINE } from './line';
import { forgetPoint } from './passages';
import { needsRelease } from './release';
import { closeMore, fromChip, openChip, openMore, showAs, versionChip, viewSwitch } from './reviewBar';
import { agentReply, share } from './share';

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

const filler = Array.from({ length: 30 }, (_, i) => `Filler paragraph ${i}.\n`);
// Room above a passage, to scroll it down the window.
const earlier = Array.from({ length: 12 }, (_, i) => `Earlier paragraph ${i}.\n`);
const spec = ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler, 'The cache expires after an hour.', '', ...filler].join('\n');

async function open(page: Page, shareDoc: (name: string) => Promise<string> = (name) => share(work, name), doc = spec) {
  writeFileSync(path.join(work, 'plan.md'), doc);
  const review = await shareDoc('plan.md');
  await loadBundle(page, code);
  const paired = await pair(await page.evaluate(() => window.appPairing.key()));
  await page.evaluate((k) => window.appPairing.pin(k), paired['instance key']);
  await page.goto(`${LINE}/i/${paired['instance id']}/r/${review}`);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();
  return review;
}

// Expects the thread's card beside the doc level with word's passage, once the column has moved it
// there as the frame reported where the passage is.
async function expectLevel(page: Page, card: Locator, word: string) {
  await expect(card).toBeVisible();
  await expect
    .poll(async () => {
      const [passage, box] = [await wordAt(page, word), await card.boundingBox()];
      return box ? Math.abs(box.y - passage.top) : Infinity;
    })
    .toBeLessThan(24);
}

// Scrolls word's line to about where the owner is taken to look, whichever way they scroll: the threads on it are then
// about as near to that, a read one as an unread one.
async function lookAt(page: Page, word: string) {
  const { top } = await wordAt(page, word);
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), top - page.viewportSize()!.height / 2);
  await expect.poll(async () => Math.round((await wordAt(page, word)).top)).toBe(page.viewportSize()!.height / 2);
}

// Expects the thread's item in the list to say the instance has its comment. A thread opened before
// then closes when the instance's thread takes its place.
async function expectTaken(item: Locator) {
  await expect(item).toBeVisible();
  await expect(item).not.toContainText('Sending…');
}

// The same on a phone, where a thread is opened from its marker: only the list says it.
async function expectTakenOnPhone(page: Page, quote: string) {
  await press(page.getByRole('button', { name: /^Threads/ }), true);
  const list = page.getByRole('dialog', { name: 'All threads' });
  await expectTaken(list.getByRole('button', { name: quote }));
  await press(list.getByRole('button', { name: 'Close' }), true);
}

// Waits for the smooth scroll to an opened thread's passage to end: a click on the doc while it scrolls can
// miss what it aims at.
async function scrolledTo(page: Page, card: Locator) {
  await expect(card).toBeInViewport();
  const still = () =>
    page.evaluate(() => {
      const y = window.scrollY;
      return new Promise<boolean>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(window.scrollY === y))));
    });
  await expect.poll(still).toBe(true);
}

async function expectTouchTarget(locator: Locator) {
  const box = (await locator.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
}

test('the owner comments on a selection, sees the agent pick it up and reply, and resolves the thread', async ({ page, isMobile }) => {
  const review = await open(page);

  await select(page, 'Redis', isMobile);
  if (isMobile) await expectTouchTarget(page.getByRole('button', { name: 'Comment', exact: true }));
  await comment(page, 'Redis', 'Why not <b>Postgres</b>?', isMobile);

  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  if (isMobile) {
    // A marker beside the passage opens the thread as a sheet, the passage still visible above it.
    await expectTakenOnPhone(page, 'Redis');
    const marker = page.getByRole('button', { name: /^Thread,/ });
    await expectTouchTarget(marker);
    const closed = (await marker.boundingBox())!.x;
    await press(marker, isMobile);
    await expect(thread).toBeVisible();
    // The open thread's marker sits closer to the text, and a tap on the sheet doesn't tint it whole.
    await expect.poll(async () => closed - (await marker.boundingBox())!.x).toBeCloseTo(12, 0);
    expect(await thread.evaluate((e) => getComputedStyle(e).getPropertyValue('-webkit-tap-highlight-color'))).toBe('rgba(0, 0, 0, 0)');
    await expect(thread).toHaveCSS('border-radius', '16px 16px 0px 0px');
    const sheet = (await thread.boundingBox())!;
    const passage = await wordAt(page, 'Redis');
    expect(passage.top).toBeGreaterThanOrEqual(0);
    expect(passage.y).toBeLessThan(sheet.y);
    for (const name of ['Next', 'Full screen', 'Close']) await expectTouchTarget(thread.getByRole('button', { name, exact: true }));
  } else {
    // Beside the doc, level with its passage.
    await expectLevel(page, thread, 'Redis');
  }
  await expect(thread.getByText('Why not <b>Postgres</b>?')).toBeVisible();
  await expect(thread.getByText('Not picked up yet')).toBeVisible();

  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await expect(thread.getByText('The agent is working on this')).toBeVisible();

  await shit('reply', review, id, 'Redis is <script>window.pwned = 1</script> faster.');
  await expect(thread.getByText('Redis is <script>window.pwned = 1</script> faster.')).toBeVisible();
  await expect(thread.getByText('New')).toBeVisible();
  await expect(thread.getByText('The agent is working on this')).toBeHidden();

  if (!isMobile) await thread.click();
  const actions = sheetActions(page, thread, isMobile);
  const send = actions.getByRole('button', { name: 'Reply' });
  // The Comment button's yellow, faded and flat until there's text.
  await expect(send).toHaveCSS('background-color', 'rgb(255, 228, 92)');
  await expect(send).toHaveCSS('box-shadow', 'none');
  await expect(send).toBeDisabled();
  await thread.getByRole('textbox', { name: 'Reply' }).fill('OK, thanks.');
  await expect(send).not.toHaveCSS('box-shadow', 'none');
  await press(send, isMobile);
  await expect(thread.getByText('OK, thanks.')).toBeVisible();
  const resolve = actions.getByRole('button', { name: 'Resolve' });
  if (isMobile) await expectTouchTarget(resolve);
  await press(resolve, isMobile);

  if (isMobile) {
    await press(page.getByRole('button', { name: /^Threads/ }), isMobile);
    const list = page.getByRole('dialog', { name: 'All threads' });
    await press(list.getByRole('tab', { name: 'Resolved (1)' }), isMobile);
    await press(list.getByRole('button', { name: /Redis/ }), isMobile);
  } else {
    // It leaves the column for the list.
    await expect(thread).toBeHidden();
    await page.getByRole('button', { name: 'Threads (0)' }).click();
    const list = page.getByRole('complementary', { name: 'All threads' });
    await list.getByRole('tab', { name: 'Resolved (1)' }).click();
    await list.getByRole('button', { name: /Redis/ }).click();
  }
  await expect(thread.getByText('Resolved by you')).toBeVisible();
  await press(actions.getByRole('button', { name: 'Reopen' }), isMobile);
  await expect(thread.getByText('Resolved by you')).toBeHidden();
});

test('the owner comments on a value of the frontmatter, goes to the thread from the list, which opens the closed properties, and another file’s start closed', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  const frontmatter = '---\ntitle: Sessions\nareas: [api, reliability]\n---\n\n';
  writeFileSync(path.join(work, 'notes.md'), `${frontmatter}# Notes\n`);
  const review = await open(page, undefined, `${frontmatter}See [the notes](notes.md).\n\n${spec}`);
  const doc = page.frameLocator('iframe.doc-frame');
  const properties = doc.getByRole('button', { name: /^Properties/ });
  const chip = doc.getByText('reliability', { exact: true });
  await press(properties, isMobile);
  await select(page, 'reliability', isMobile);
  await comment(page, 'reliability', 'By when?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('By when?');
  expect(await shit('threads', review)).toContain('reliability');

  await press(properties, isMobile);
  await expect(chip).toBeHidden();
  const line = doc.locator('.frontmatter-line');
  await expect(line).toHaveAttribute('data-highlight', /./);
  await press(page.getByRole('button', { name: /^Threads/ }), isMobile);
  const list = page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'All threads' });
  await press(list.getByRole('button', { name: /By when\?/ }), isMobile);
  await expect(chip).toBeInViewport();
  await expect(line).toBeHidden();
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “reliability”' });
  await expect(thread.getByText('By when?')).toBeVisible();

  await press(thread.getByRole('button', { name: 'Close', exact: true }), isMobile);
  await press(doc.getByRole('link', { name: 'the notes' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect(line).toBeVisible();
  await expect(chip).toBeHidden();
});

test('the owner comments on a tag under the title, which marks the tag and not the closed properties, and going to the thread leaves them closed', async ({
  page,
  isMobile,
}) => {
  needsRelease('1.2.0');
  const review = await open(page, undefined, `---\nauthor: Dana\ntags: [api, reliability]\n---\n\n${spec}`);
  const doc = page.frameLocator('iframe.doc-frame');
  await select(page, 'reliability', isMobile);
  await comment(page, 'reliability', 'By when?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('By when?');
  expect(await shit('threads', review)).toContain('reliability');

  const line = doc.locator('.frontmatter-line');
  await expect(doc.locator('.strokes .marker.thread').first()).toBeAttached();
  await expect(line).not.toHaveAttribute('data-highlight', /./);
  await press(page.getByRole('button', { name: /^Threads/ }), isMobile);
  const list = page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'All threads' });
  await openThread(page, () => press(list.getByRole('button', { name: /By when\?/ }), isMobile));
  await expect(doc.locator('.frontmatter > .frontmatter-chips').getByText('reliability')).toBeInViewport();
  await expect(line).toBeVisible();
});

test('a selection past the instance’s quote bound offers no Comment, saying it’s too long, and the comment shortcut opens no composer on it', async ({
  page,
  isMobile,
}) => {
  const long = `Long paragraph ${Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ')}.`;
  expect(long.length).toBeGreaterThan(4000);
  await open(page, undefined, spec.replace('The cache expires after an hour.', long));

  if (isMobile) {
    await select(page, long, isMobile);
  } else {
    const { top } = await wordAt(page, 'Long paragraph');
    await page.evaluate((y) => window.scrollBy(0, y - 100), top);
    await page.frameLocator('iframe.doc-frame').getByText('Long paragraph').click({ clickCount: 3 });
  }
  const note = page.getByRole('alert').filter({ hasText: 'Too long to comment on: select at most 4,000 characters' });
  await expect(note).toBeVisible();
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeHidden();

  if (!isMobile) {
    // The keys go to the frame, which holds the selection.
    await page.keyboard.press('Control+Alt+KeyM');
    await expect(note).toHaveClass(/refused/);
    await expect(page.getByRole('form', { name: 'New comment' })).toBeHidden();
  }

  // A word is short enough again.
  await select(page, 'Redis', isMobile);
  await expect(note).toBeHidden();
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
});

test('the composer counts down the characters left under the instance’s comment bound, and keeps a comment past it unsent', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  const field = composer.getByRole('textbox', { name: 'Comment' });
  const send = sheetActions(page, composer, isMobile).getByRole('button', { name: 'Comment', exact: true });

  await field.fill('a'.repeat(19_600));
  await expect(composer.getByText('400 characters left')).toBeVisible();
  await expect(field).toHaveAccessibleDescription('400 characters left');

  await field.fill('a'.repeat(20_001));
  await expect(composer.getByText('1 character too many')).toBeVisible();
  await expect(send).toBeDisabled();
  // Not sent: the composer, which sending closes at once, stays for the next fill.
  await field.press('Control+Enter');

  await field.fill('a'.repeat(20_000));
  await expect(composer.getByText('0 characters left')).toBeVisible();
  await press(send, isMobile);
  await expect(composer).toBeHidden();
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(1);
});

test('the agent’s replies and activity show under the name its harness integration gives, such as Claude', async ({ page, isMobile }) => {
  const agent = await McpSession.start(work, undefined, ['--agent-name', 'Claude']);
  try {
    const review = await open(page, (name) => agent.share(name));
    await expect(page.locator('.review-header')).toContainText('Claude busy');
    await select(page, 'Redis', isMobile);
    await comment(page, 'Redis', 'Why Redis?', isMobile);
    const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
    if (isMobile) {
      await expectTakenOnPhone(page, 'Redis');
      await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
    }
    await expect(thread.getByText('Not picked up yet')).toBeVisible();

    const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
    await expect(thread.getByText('Claude is working on this')).toBeVisible();
    await shit('reply', review, id, 'It is already deployed.');
    const reply = thread.locator('li.comment', { hasText: 'It is already deployed.' });
    await expect(reply.locator('.comment-author')).toHaveText('Claude');
  } finally {
    await agent.close();
  }
});

test('threads the agent opens with shit comment show at their passages under its name, unseen: a toast says it commented, the Unread stepper goes through them, and a reply in one reaches the agent', async ({
  page,
  isMobile,
}) => {
  const agent = await McpSession.start(work, undefined, ['--agent-name', 'Claude']);
  try {
    const review = await open(page, (name) => agent.share(name));
    expect(await shit('comment', review, 'Redis', 'Postgres instead? It is already deployed.')).toMatch(/^Thread \d+ on line 3$/m);
    await expect(page.locator('.toast').getByRole('button', { name: 'Claude commented on a passage' })).toBeVisible();
    await shit('comment', review, 'expires', 'Should it be a day?');

    const stepper = unreadStepper(page, isMobile);
    const next = nextUnread(page, isMobile);
    await expect(stepper).toContainText('Unread 2');
    const sheet = page.getByRole('dialog', { name: 'Thread' });
    const thread = (quote: string) => (isMobile ? sheet : page.getByRole('article', { name: `Thread on “${quote}”` }));
    if (isMobile) {
      // A marker beside each passage, which says its one message is a new comment, not a reply.
      const markers = page.getByRole('button', { name: 'Thread, 1 message, new comment' });
      await expect(markers).toHaveCount(2);
      await expect.poll(async () => Math.abs((await markers.first().boundingBox())!.y - (await wordAt(page, 'Redis')).top)).toBeLessThan(24);
    } else {
      await expectLevel(page, thread('Redis'), 'Redis');
      await expect(thread('Redis').getByRole('img', { name: '1 new comment' })).toBeVisible();
      await expectLevel(page, thread('expires'), 'expires');
    }

    await press(next, isMobile);
    const asked = thread('Redis').locator('li.comment', { hasText: 'Postgres instead? It is already deployed.' });
    await expect(asked.locator('.comment-author')).toHaveText('Claude');
    await expect(stepper).toContainText('Unread 1');
    await press(next, isMobile);
    await expect(stepper).toBeHidden();
    await expect(thread('expires').locator('li.comment', { hasText: 'Should it be a day?' }).locator('.comment-author')).toHaveText('Claude');

    await thread('expires').getByRole('textbox', { name: 'Reply' }).fill('A day is fine.');
    await press(sheetActions(page, thread('expires'), isMobile).getByRole('button', { name: 'Reply' }), isMobile);
    await expect.poll(() => shit('threads', review)).toMatch(/You opened this thread with comment \d+:[^]*A day is fine\./);
    await expect(thread('expires').getByText('Claude is working on this')).toBeVisible();
  } finally {
    await agent.close();
  }
});

test('a thread on the end of a paragraph and the footnote defined after it marks both, and none of the paragraphs rendered between them', async ({ page }) => {
  const doc = [
    '# Plan',
    '',
    'Sessions live in Redis, which is fast.[^why]',
    '',
    '[^why]: Measured last spring.',
    '',
    'The next paragraph.',
    '',
    'The last paragraph.',
    '',
  ].join('\n');
  const review = await open(page, undefined, doc);
  await shit('comment', review, 'which is fast.[^why]\n\n[^why]: Measured last spring.', 'How fast?');
  const frame = page.frames().find((f) => f.url().endsWith('/frame.html'))!;
  // The paragraphs under each stroke of the thread, from the top.
  const marked = () =>
    frame.evaluate(() => {
      const ps = [...document.querySelectorAll('#doc p')];
      return [...document.querySelectorAll('.strokes svg.marker.thread, .strokes svg.marker.open')].map((s) => {
        const b = s.getBoundingClientRect();
        const y = b.top + b.height / 2;
        const p = ps.find((p) => p.getBoundingClientRect().top <= y && y <= p.getBoundingClientRect().bottom);
        return p?.textContent!.split(' ').slice(0, 2).join(' ');
      });
    });
  await expect.poll(async () => [...new Set(await marked())]).toEqual(['Sessions live', 'Measured last']);
});

// A thread just commented on, once the instance has it: its card beside the doc, or on a phone its sheet
// opened from its marker.
async function commented(page: Page, quote: string, isMobile: boolean): Promise<Locator> {
  if (!isMobile) return page.getByRole('article', { name: `Thread on “${quote}”` });
  await expectTakenOnPhone(page, quote);
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  return page.getByRole('dialog', { name: 'Thread' });
}

// The text of the doc's passages highlighted as threads.
const threadPassages = (page: Page) =>
  page
    .frameLocator('iframe.doc-frame')
    .locator('body')
    .evaluate(() => ['shit-thread', 'shit-open'].flatMap((k) => [...(CSS.highlights.get(k) ?? [])].map((r) => r.toString())));

// The id of the open thread the agent reads in file, once it reads one there.
async function threadIn(review: string, file: string) {
  const pattern = new RegExp(`Thread (\\d+) \\(open\\), in ${file.replace('.', '\\.')}, `);
  await expect.poll(() => shit('threads', review)).toMatch(pattern);
  return (await shit('threads', review)).match(pattern)![1];
}

test('the owner comments on a markdown file the doc links to, the agent replies there, and its edit of the file moves the thread with its passage', async ({
  page,
  isMobile,
}) => {
  const notes = '# Notes\n\nWe cache sessions in Memcached for now.\n';
  writeFileSync(path.join(work, 'notes.md'), notes);
  const review = await open(page, undefined, '# Plan\n\nSee [the notes](notes.md).\n');
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'the notes' }).click();
  await expect(doc.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'notes.md');

  await select(page, 'Memcached', isMobile);
  await comment(page, 'Memcached', 'Why Memcached?', isMobile);
  const thread = await commented(page, 'Memcached', isMobile);
  await expect(thread.getByText('Why Memcached?')).toBeVisible();
  const id = await threadIn(review, 'notes.md');
  await shit('reply', review, id, 'It was there already.');
  await expect(thread.getByText('It was there already.')).toBeVisible();

  writeFileSync(path.join(work, 'notes.md'), notes.replace('# Notes\n\n', '# Notes\n\nA paragraph the agent added first.\n\n'));
  await expect(doc.getByText('A paragraph the agent added first.')).toBeVisible();
  await expect.poll(() => threadPassages(page)).toEqual(['Memcached']);
  // Read-only: no block of it opens for editing.
  await expect(page.locator('.edit-pencil')).toHaveCount(0);
});

// The number of the version of the review's file at path that the page's cache holds as the one last shown
// on this browser. The cache saves it after the page shows it, and a reload before that drops the write.
function cachedFileShown(page: Page, review: string, path: string): Promise<number | undefined> {
  return page.evaluate(
    async ([review, path]) => {
      const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('shit-review-cache-'))?.name;
      if (!name) return undefined;
      const result = <T>(req: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await result(indexedDB.open(name));
      try {
        const shown: { number: bigint } | undefined = await result(db.transaction('shown-files').objectStore('shown-files').get([review, path]));
        return shown && Number(shown.number);
      } finally {
        db.close();
      }
    },
    [review, path],
  );
}

test('the agent’s edit of a file the doc links to shows in the file’s Show changes, kept seen after a reload, and its versions open from its chip', async ({
  page,
  isMobile,
}) => {
  const notes = '# Notes\n\nWe cache sessions in Memcached for now.\n';
  writeFileSync(path.join(work, 'notes.md'), notes);
  const review = await open(page, undefined, '# Plan\n\nSee [the notes](notes.md).\n');
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'the notes' }).click();
  await expect(doc.getByRole('heading', { name: 'Notes' })).toBeVisible();
  // The first version this browser shows of the file is where its changes start.
  const chip = versionChip(page);
  await expect(chip).toHaveText(/^v\d+ · /);
  await expect(chip).not.toHaveClass(/\bnew\b/);
  const first = (await chip.textContent())!.match(/^v(\d+)/)![1];

  // The shared doc's next version takes the number after the file's.
  await press(page.getByRole('link', { name: 'Back to plan.md' }), isMobile);
  writeFileSync(path.join(work, 'plan.md'), '# Plan\n\nSee [the notes](notes.md), revised.\n');
  await expect(doc.getByText(', revised.')).toBeVisible();
  await pressOverFrame(doc.getByRole('link', { name: 'the notes' }), isMobile);
  await expect(doc.getByRole('heading', { name: 'Notes' })).toBeVisible();

  writeFileSync(path.join(work, 'notes.md'), notes.replace('Memcached', 'Redis'));
  await expect(doc.getByText('We cache sessions in Redis for now.')).toBeVisible();
  // The file's versions alone count.
  await expect(chip).toHaveText(`v${Number(first) + 2} · 1 new ▾`);
  await fromChip(page, 'Show the 1 change since you last looked', isMobile);
  const bar = page.getByRole('region', { name: 'Changes' });
  await expect(bar).toContainText(`Changes since v${first}, the version you last saw on this device`);
  await expect(doc.locator('.shit-removed', { hasText: 'Memcached' })).toHaveCount(1);
  await press(bar.getByRole('button', { name: 'Done' }), isMobile);
  await expect(bar).toHaveCount(0);
  await expect(chip).not.toHaveClass(/\bnew\b/);

  await expect.poll(() => cachedFileShown(page, review, 'notes.md')).toBe(Number(first) + 2);
  await page.reload();
  await expect(doc.getByText('We cache sessions in Redis for now.')).toBeVisible();
  await expect(chip).toHaveText(/^v\d+ · /);
  await expect(chip).not.toHaveClass(/\bnew\b/);

  await fromChip(page, 'All versions', isMobile);
  const list = page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'Versions' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await press(list.getByRole('button', { name: new RegExp(`^v${first}\\b`) }), isMobile);
  await expect(doc.getByText('We cache sessions in Memcached for now.')).toBeVisible();
  const version = page.getByRole('region', { name: 'Version' });
  await expect(version).toContainText(`v${first}, recorded`);
  await press(version.getByRole('button', { name: 'Back to latest' }), isMobile);
  await expect(doc.getByText('We cache sessions in Redis for now.')).toBeVisible();
});

test('the shared doc’s chip counts its own versions alone when the agent edits a linked file between two of them, and the news names the agent', async ({ page, isMobile }) => {
  needsRelease('1.2.0');
  const notes = '# Notes\n\nWe cache sessions in Memcached for now.\n';
  writeFileSync(path.join(work, 'notes.md'), notes);
  await open(page, undefined, '# Plan\n\nSee [the notes](notes.md).\n');
  const doc = page.frameLocator('iframe.doc-frame');
  const chip = versionChip(page);
  await expect(chip).toHaveText(/^v1 · /);
  await doc.getByRole('link', { name: 'the notes' }).click();
  await expect(chip).toHaveText(/^v2 · /);
  writeFileSync(path.join(work, 'notes.md'), notes.replace('Memcached', 'Redis'));
  await expect(chip).toHaveText('v3 · 1 new ▾');

  await press(page.getByRole('link', { name: 'Back to plan.md' }), isMobile);
  await expect(chip).toHaveText(/^v1 · /);
  writeFileSync(path.join(work, 'plan.md'), '# Plan\n\nSee [the notes](notes.md), revised.\n');
  await expect(chip).toHaveText('v4 · 1 new ▾');
  await expect(page.getByRole('status').filter({ hasText: 'changed the doc' })).toHaveText('The agent changed the doc: v1 → v4, 1 passage changed.');
});

test('the agent’s edit of the frontmatter glows as it arrives, and Show changes steps through it, opening the properties for a key removed; one only written another way is no change', async ({
  page,
  isMobile,
}) => {
  const frontmatter = '---\nauthor: Dana\ntitle: Sessions\nstage: beta\nkind: plan\n---\n\n';
  await open(page, undefined, frontmatter + spec);
  const doc = page.frameLocator('iframe.doc-frame');
  const chip = versionChip(page);
  await expect(chip).toHaveText(/^v\d+ · /);
  const file = path.join(work, 'plan.md');

  const requoted = frontmatter.replace('Sessions', '"Sessions"');
  writeFileSync(file, requoted + spec);
  await expect(chip).toHaveText(/^v2 · /);
  await expect(chip).not.toHaveClass(/\bnew\b/);

  writeFileSync(file, requoted.replace('Dana', 'Sam').replace('stage: beta\n', '') + spec);
  await expect(doc.locator('.strokes .word-glow')).not.toHaveCount(0);
  await expect(doc.locator('.frontmatter-byline')).toHaveText('Sam');
  await fromChip(page, 'Show the 2 changes since you last looked', isMobile);
  const bar = page.getByRole('region', { name: 'Changes' });
  await expect(bar).toContainText('1 of 2');
  await expect(doc.locator('.frontmatter-line')).toHaveAttribute('data-change', 'removed');
  await press(bar.getByRole('button', { name: 'Next change' }), isMobile);
  await expect(doc.locator('.shit-removed')).toHaveText(['Dana', 'stagebeta']);
  await expect(doc.locator('.shit-removed').last()).toBeInViewport();
});

test('the owner comments on a line of a code file the doc links to, and the agent’s reply arrives there', async ({ page, isMobile }) => {
  writeFileSync(path.join(work, 'main.go'), 'package main\n\nfunc main() {\n\tserve(8080)\n}\n');
  const review = await open(page, undefined, '# Plan\n\nThe server starts in [main.go](main.go:4).\n');
  const doc = page.frameLocator('iframe.doc-frame');
  await doc.getByRole('link', { name: 'main.go' }).click();
  await expect(doc.locator('.source-line[aria-current]')).toHaveText('\tserve(8080)');

  await select(page, 'serve', isMobile);
  await comment(page, 'serve', 'Why port 8080?', isMobile);
  const thread = await commented(page, 'serve', isMobile);
  const id = await threadIn(review, 'main.go');
  expect(await shit('threads', review)).toContain(`Thread ${id} (open), in main.go, on line 4 of the passage`);
  await shit('reply', review, id, 'It’s the default.');
  await expect(thread.getByText('It’s the default.')).toBeVisible();
  await expect.poll(() => threadPassages(page)).toEqual(['serve']);
});

test('the thread list holds a thread on another file of the review, naming the file, and opening it moves there and opens it at its passage', async ({ page, isMobile }) => {
  writeFileSync(path.join(work, 'notes.md'), '# Notes\n\nWe cache sessions in Memcached for now.\n');
  const review = await open(page, undefined, '# Plan\n\nSee [the notes](notes.md).\n');
  await shit('comment', '--file', 'notes.md', review, 'Memcached', 'Why not Redis?');
  const threads = page.getByRole('button', { name: /^Threads/ });
  await expect(threads).toHaveAccessibleName('Threads (1)');

  await press(threads, isMobile);
  const list = page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'All threads' });
  const item = list.getByRole('button', { name: /Why not Redis\?/ });
  await expect(item.locator('.list-file')).toHaveText('notes.md');
  await press(item, isMobile);

  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.getByRole('heading', { name: 'Notes' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'notes.md');
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Memcached”' });
  await expect(thread.getByText('Why not Redis?')).toBeVisible();
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();

  // Back returns to the shared doc, where the owner was.
  await page.goBack();
  await expect(doc.getByRole('heading', { name: 'Plan' })).toBeVisible();
  await expect(page.locator('.review-header .doc-path')).toHaveAttribute('title', 'plan.md');
});

test('the owner comments on the text of a checklist item, and the thread anchors to exactly that text', async ({ page, isMobile }) => {
  const review = await open(page, undefined, ['# Plan', '', '- [ ] Keep sessions in Redis for speed.', '  - [x] Expire them after an hour.'].join('\n'));
  const doc = page.frameLocator('iframe.doc-frame');

  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');
  await expect
    .poll(() => doc.locator('body').evaluate(() => ['shit-thread', 'shit-open'].flatMap((k) => [...(CSS.highlights.get(k) ?? [])].map((r) => r.toString()))))
    .toEqual(['Redis']);
});

test('on a desktop, the active card steps about 10px toward the doc, with no transition under reduced motion', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone moves the marker instead');
  await open(page);
  await select(page, 'Redis', false);
  await comment(page, 'Redis', 'Why?', false);

  const card = page.getByRole('article', { name: 'Thread on “Redis”' });
  // The card is drawn anew as the instance takes the comment, and again as it reaches its passage, and a
  // style read of one it replaced is empty: both waits come before the reads.
  await expectTaken(card);
  await expectLevel(page, card, 'Redis');
  const left = async () => (await card.boundingBox())!.x;
  const style = () => card.evaluate((e) => ({ duration: getComputedStyle(e).transitionDuration, translate: getComputedStyle(e).translate }));

  // A thread just posted isn't active, and the card steps over about 200 ms once it is.
  await expect(card).not.toHaveClass(/active/);
  const resting = await left();
  expect(await style()).toMatchObject({ duration: '0.2s', translate: 'none' });
  await card.click();
  await expect(card).toHaveClass(/active/);
  await expect.poll(async () => resting - (await left())).toBeCloseTo(10, 0);

  // With reduced motion there is no transition: it is in its place at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await style()).toMatchObject({ duration: '0s', translate: '-10px' });
});

test('on a desktop, a crowded paragraph’s cards collapse into round circles of a phone marker’s size, in the column clear of the cards', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone shows every thread as a marker');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, undefined, ['# Plan', '', 'We weigh Alpha, Beta, Gamma, Delta and Epsilon for the cache.', '', ...filler].join('\n'));
  for (const word of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']) {
    await select(page, word, false);
    await comment(page, word, `About ${word}`, false);
  }

  // Each circle as it lies: its size, how far it is from the cards' left edge, and whether it is clear of
  // them. Measured at once: the cards fold while the column settles.
  const circles = () =>
    page.getByRole('complementary', { name: 'Threads beside the doc' }).evaluate((column) => {
      const boxes = (s: string) => [...column.querySelectorAll(s)].map((e) => e.getBoundingClientRect());
      const [rounds, cards] = [boxes('.marker'), boxes('.column-box:not(.folded)')];
      const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const seen = rounds.map((c) => JSON.stringify({ width: Math.round(c.width), height: Math.round(c.height), left: Math.round(c.left - cards[0].left), clear: cards.every((s) => !overlap(c, s)) }));
      return [...new Set(seen)];
    });
  await expect.poll(circles).toEqual([JSON.stringify({ width: 44, height: 44, left: 0, clear: true })]);
});

test('on a desktop, hovering or focusing a collapsed circle lists its threads beside it, each opening its thread', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone has no hover');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta'];
  const agent = await McpSession.start(work);
  try {
    // Filler above too, so the window can scroll the circle down to its bottom.
    await open(page, (name) => agent.share(name), ['# Plan', '', ...filler, `We weigh ${words.join(', ')} for the cache.`, '', ...filler].join('\n'));
    for (const word of words) {
      await select(page, word, false);
      await comment(page, word, `About <i>${word}</i>`, false);
    }
    const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
    const circle = column.locator('.marker').first();
    await expect(circle).toBeVisible();
    const panel = column.getByRole('group', { name: /^Its/ });
    const entries = panel.getByRole('button');
    // Backs off the circle and Tabs onto it, then onto its first entry when asked.
    const tabTo = async (entry: boolean) => {
      // The pencil outlives the mouse leaving the doc by a moment, a button between the frame and the column
      // that Shift+Tab would land on as it goes.
      await expect(page.locator('.edit-pencil')).toHaveCount(0);
      await circle.focus();
      await page.keyboard.press('Shift+Tab');
      // Shift+Tab goes back into the doc's frame, to its last gap's Add here. The frame runs in a process of
      // its own, so a Tab sent before the focus got there is lost.
      await expect(page.frameLocator('iframe.doc-frame').getByRole('button', { name: 'Add here' }).last()).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(circle).toBeFocused();
      await expect(panel).toBeVisible();
      if (!entry) return;
      await page.keyboard.press('Tab');
      await expect(entries.first()).toBeFocused();
    };

    // From the keyboard: Tab onto the circle, then Escape.
    await tabTo(false);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();

    // With the pointer: the panel lies in the column, clear of the doc and inside the window.
    await page.mouse.move(0, 0);
    await circle.hover();
    await expect(panel).toBeVisible();
    const [box, area] = [(await panel.boundingBox())!, (await column.boundingBox())!];
    expect(box.x).toBeGreaterThanOrEqual(area.x);
    expect(box.x + box.width).toBeLessThanOrEqual(area.x + area.width + 1);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    const names = await entries.allTextContents();
    expect(names.length).toBeGreaterThan(1);
    // As text, in the doc's order.
    for (const name of names) expect(name).toMatch(/^About <i>\w+<\/i>/);
    expect(names.map((n) => n.match(/<i>(\w+)</)![1])).toEqual(words.filter((w) => names.some((n) => n.includes(`<i>${w}<`))));

    // Escape in the doc, whose frame keeps its keys from the page.
    await page.mouse.move(0, 0);
    await expect(panel).toBeHidden();
    await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 29.', { exact: true }).first().click();
    await expect(page.locator('iframe.doc-frame')).toBeFocused();
    await circle.hover();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();

    // Near the window's bottom, it opens upward, its bottom level with the circle's.
    await page.mouse.move(0, 0);
    const height = page.viewportSize()!.height;
    const low = (await circle.boundingBox())!;
    await page.evaluate((y) => window.scrollBy(0, y), low.y + low.height - (height - 30));
    await circle.hover();
    await expect(panel).toBeVisible();
    await expect(panel.locator('..')).toHaveClass(/\bup\b/);
    const [up, at] = [(await panel.boundingBox())!, (await circle.boundingBox())!];
    expect(Math.abs(up.y + up.height - (at.y + at.height))).toBeLessThanOrEqual(1);
    expect(up.y).toBeGreaterThanOrEqual(0);
    expect(up.y + up.height).toBeLessThanOrEqual(height);

    const picked = names.at(-1)!.match(/<i>(\w+)</)![1];
    await entries.last().click();
    await expect(panel).toBeHidden();
    await expect(column.getByRole('article', { name: `Thread on “${picked}”` })).toHaveClass(/active/);

    // An entry Enter opens takes the focus to its thread's reply box.
    await tabTo(true);
    const chosen = (await entries.first().textContent())!.match(/<i>(\w+)</)![1];
    await page.keyboard.press('Enter');
    await expect(panel).toBeHidden();
    await expect(column.getByRole('article', { name: `Thread on “${chosen}”` }).getByRole('textbox', { name: 'Reply' })).toBeFocused();
  } finally {
    await agent.close();
  }
});

test('on a desktop, a click or Enter on a circle of several threads explodes it into their cards, the most pressing on top and none open, which Tab takes in that order and Enter opens, and a circle of one opens its thread', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone’s marker opens its most pressing thread');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
  // Zeta, on a line of its own under the others, collapses into a circle of its own.
  const review = await open(page, undefined, ['# Plan', '', ...earlier, 'We weigh Alpha, Beta, Gamma, Delta and Epsilon for the cache.', '', 'Zeta comes later.', '', ...filler].join('\n'));
  for (const word of words) {
    await select(page, word, false);
    await comment(page, word, `About ${word}`, false);
  }
  // Once the instance has them all, the column stays as it is.
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(words.length);
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  await expect(column.locator('.column-box', { hasText: 'Sending…' })).toHaveCount(0);
  const card = (word: string) => column.getByRole('article', { name: `Thread on “${word}”` });
  const closeThread = () => page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 3.', { exact: true }).click();
  await lookAt(page, 'Alpha');

  // A circle of one thread opens it.
  const single = column.getByRole('button', { name: /^Thread,/ });
  await expect(single).toHaveCount(1);
  const alone = (await column.locator(`article[data-thread="${await single.getAttribute('data-thread')}"]`).getAttribute('aria-label'))!;
  await single.click();
  await expect(column.getByRole('article', { name: alone })).toHaveClass(/active/);
  await closeThread();
  await expect(column.locator('article.active')).toHaveCount(0);

  // The circle's threads in the doc's order, as its panel lists them.
  const circle = column.getByRole('button', { name: /^\d+ threads/ });
  const panel = column.getByRole('group', { name: /^Its \d+ threads/ });
  const entries = async () => (await panel.locator('.entry-text').allTextContents()).map((n) => n.replace('About ', ''));
  const listed = async () => {
    // Again while the column, stacking its cards anew, moves the circle from under the pointer.
    await expect(async () => {
      await circle.hover();
      await expect(panel).toBeVisible({ timeout: 1000 });
    }).toPass();
    const names = await entries();
    await page.mouse.move(0, 0);
    await expect(panel).toBeHidden();
    return names;
  };
  await expect(circle).toHaveCount(1);
  const before = await listed();
  expect(before.length).toBeGreaterThan(1);

  // The agent's reply makes the last of them the most pressing.
  const pressing = before.at(-1)!;
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  await shit('reply', review, blocks.find((b) => b.includes(`About ${pressing}`))!.match(/^Thread (\d+)/)![1], 'Because.');
  await expect(column.getByRole('button', { name: /^\d+ threads; the first has a new reply/ })).toBeVisible();
  const group = await listed();
  expect(group.length).toBeGreaterThan(1);
  expect(group).toContain(pressing);
  const order = [pressing, ...group.filter((w) => w !== pressing)].map((w) => `Thread on “${w}”`);

  // The cards out of the circle, from the top one down, each clear of the one above.
  const out = column.locator('.column-box.out:not(.folded) article');
  const shown = () =>
    out.evaluateAll((cards) => {
      const boxes = cards.map((c) => ({ label: c.getAttribute('aria-label'), box: c.getBoundingClientRect() })).sort((a, b) => a.box.top - b.box.top);
      return boxes.map(({ label, box }, i) => (i === 0 || box.top >= boxes[i - 1].box.bottom ? label : `${label} overlaps`));
    });
  await circle.click();
  await expect.poll(shown).toEqual(order);
  await expect(column.locator('article.active')).toHaveCount(0);
  await expect(panel).toBeHidden();

  // Opening one keeps the others out, and closing it lets them collapse again.
  const second = group.find((w) => w !== pressing)!;
  await card(second).click();
  await expect(card(second)).toHaveClass(/active/);
  await expect(out).toHaveCount(group.length);
  await closeThread();
  await expect(column.locator('article.active')).toHaveCount(0);
  await expect(column.locator('.column-box.out')).toHaveCount(0);

  // Enter on the circle, focused from the keyboard, explodes it too, and the top card takes the focus.
  // Again while the column, stacking its cards anew, draws another circle in its place.
  await expect(async () => {
    await circle.focus({ timeout: 1000 });
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(circle).toBeFocused({ timeout: 1000 });
    await expect(panel).toBeVisible({ timeout: 1000 });
    expect(await entries()).toEqual(group);
  }).toPass();
  await page.keyboard.press('Enter');
  await expect.poll(shown).toEqual(order);
  await expect(card(pressing)).toBeFocused();
  await expect(column.locator('article.active')).toHaveCount(0);

  // Tab from the top card reaches the others in the order they're stacked in, not the doc's, and Shift+Tab
  // goes back up to it.
  const focusedCard = () => page.evaluate(() => document.activeElement?.closest('article')?.getAttribute('aria-label'));
  const reached = [order[0]];
  for (let i = 0; i < 20 && reached.length < order.length; i++) {
    await page.keyboard.press('Tab');
    const at = (await focusedCard()) ?? 'outside the cards';
    if (at !== reached.at(-1)) reached.push(at);
  }
  expect(reached).toEqual(order);
  for (let i = 0; i < 20 && !(await card(pressing).evaluate((c) => c === document.activeElement)); i++) await page.keyboard.press('Shift+Tab');
  await expect(card(pressing)).toBeFocused();

  // Enter on the focused card opens its thread, with the caret in its reply box.
  await page.keyboard.press('Enter');
  await expect(card(pressing)).toHaveClass(/active/);
  await expect(card(pressing).getByRole('textbox', { name: 'Reply' })).toBeFocused();
});

test('on a desktop, Tab from the last of an exploded circle’s cards in stacked order leaves the column when nothing comes after them', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone’s marker opens its most pressing thread');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
  const review = await open(page, undefined, ['# Plan', '', ...earlier, 'We weigh Alpha, Beta, Gamma, Delta and Epsilon for the cache.', '', ...filler].join('\n'));
  for (const word of words) {
    await select(page, word, false);
    await comment(page, word, `About ${word}`, false);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(words.length);
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  await expect(column.locator('.column-box', { hasText: 'Sending…' })).toHaveCount(0);
  await lookAt(page, 'Alpha');

  // The agent's reply puts Epsilon, the last in the doc and so drawn last, on top of the circle's stack.
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  await shit('reply', review, blocks.find((b) => b.includes('About Epsilon'))!.match(/^Thread (\d+)/)![1], 'Because.');
  const circle = column.getByRole('button', { name: /^\d+ threads; the first has a new reply/ });
  await expect(circle).toBeVisible();
  await circle.click();
  const out = column.locator('.column-box.out:not(.folded) article');
  const stacked = () =>
    out.evaluateAll((cards) => cards.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((c) => c.getAttribute('aria-label')));
  await expect.poll(async () => (await stacked())[0]).toBe('Thread on “Epsilon”');
  const order = await stacked();
  expect(order.length).toBeGreaterThan(1);
  await column.getByRole('article', { name: order[0]! }).focus();

  const focusedCard = () => page.evaluate(() => document.activeElement?.closest('article')?.getAttribute('aria-label'));
  const reached = [order[0]];
  for (let i = 0; i < 20 && reached.length < order.length; i++) {
    await page.keyboard.press('Tab');
    const at = (await focusedCard()) ?? 'outside the cards';
    if (at !== reached.at(-1)) reached.push(at);
  }
  expect(reached).toEqual(order);
  for (let i = 0; i < 20 && (await focusedCard()) === order.at(-1); i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('aside.threads-column'))).toBe(false);
});

test('on a phone, a thread’s marker shows it waits on the agent, then its messages and that a reply is new', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no markers');
  const review = await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);

  const waiting = page.getByRole('button', { name: 'Thread, waiting for the agent' });
  await expect(waiting.locator('svg.hourglass')).toBeVisible();
  await expectTouchTarget(waiting);

  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await expect(page.getByRole('button', { name: 'Thread, the agent is on it' }).locator('svg.pen')).toBeVisible();

  await shit('reply', review, id, 'Speed.');
  const answered = page.getByRole('button', { name: 'Thread, 2 messages, new reply' });
  await expect(answered).toHaveText('2');
  await expect(answered.locator('.new-dot')).toBeVisible();

  await press(answered, true);
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  await press(sheet.getByRole('button', { name: 'Close' }), true);
  await expect(page.getByRole('button', { name: 'Thread, 2 messages' }).locator('.new-dot')).toHaveCount(0);
});

test('on a desktop, twelve open detached threads, all seen, stay beside the doc, collapsing to leave the opened one level with its passage', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone has no column');
  // Thirteen comments made in the page, each some fifteen steps through the browser, take one to two seconds
  // each in a full run on a loaded machine, and more now and then. They are the owner's, made in the page,
  // so seen: threads `shit comment` makes are the agent's, unseen. A step that stalls still fails where it
  // stalls: no step took over 1.1 s under load.
  test.setTimeout(90_000);
  const words = ['Ant', 'Bee', 'Cat', 'Doe', 'Elk', 'Fox', 'Gnu', 'Hen', 'Ibis', 'Jay', 'Kiwi', 'Lynx'];
  const lost = words.map((w) => `The ${w} paragraph goes.\n`);
  const kept = ['We keep sessions in Redis for speed.', '', ...filler.slice(0, 5), 'The cache expires after an hour.', '', ...filler];
  const review = await open(page, undefined, ['# Plan', '', ...lost, ...kept].join('\n'));
  page.setDefaultTimeout(10_000);
  for (const w of [...words, 'expires']) {
    await select(page, w, false);
    await comment(page, w, `About ${w}`, false);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(13);

  writeFileSync(path.join(work, 'plan.md'), ['# Plan', '', ...kept].join('\n'));
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  await expect(page.frameLocator('iframe.doc-frame').getByText('The Ant paragraph goes.')).toHaveCount(0);
  const expires = column.getByRole('article', { name: 'Thread on “expires”' });
  await expires.click();
  await expectLevel(page, expires, 'expires');
  // Opening a thread chose again what's beside the doc: the detached ones are there, some as circles.
  await expect(column.locator('article')).toHaveCount(13);
  await expect(column.locator('.marker').first()).toBeVisible();
  await page.getByRole('button', { name: 'Threads (13)' }).click();
  const list = page.getByRole('complementary', { name: 'All threads' });
  await list.getByRole('tab', { name: 'Detached (12)' }).click();
  await expect(list.getByRole('button', { name: /Detached · / })).toHaveCount(12);
});

test('a thread whose paragraph was removed stays at the line of what followed it, read or not, until it’s resolved', async ({
  page,
  isMobile,
}) => {
  const kept = ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler.slice(0, 5)];
  const rest = ['What followed stays put.', '', ...filler.slice(5)];
  const review = await open(page, undefined, [...kept, 'The Lost paragraph goes away.', '', ...rest].join('\n'));
  await select(page, 'Lost', isMobile);
  await comment(page, 'Lost', 'Why keep this?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why keep this?');
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];

  writeFileSync(path.join(work, 'plan.md'), [...kept, ...rest].join('\n'));
  await expect(page.frameLocator('iframe.doc-frame').getByText('Lost')).toHaveCount(0);
  await shit('reply', review, id, 'It went.');

  const thread = isMobile ? page.getByRole('button', { name: 'Detached thread, 2 messages, new reply' }) : page.getByRole('article', { name: 'Thread on “Lost”' });
  await expectLevel(page, thread, 'followed');
  if (isMobile) {
    await expect(thread.locator('.detached-badge svg.broken-link')).toBeVisible();
    await press(thread, true);
    const sheet = page.getByRole('dialog', { name: 'Thread' });
    await expect(sheet.getByText('It went.')).toBeVisible();
    await press(sheet.getByRole('button', { name: 'Close' }), true);
  } else {
    await expect(thread).toContainText('Text removed since your comment');
    await thread.click();
    await expect(thread).toHaveClass(/active/);
    // Closed by a click on the doc, away from the point.
    await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 9.').first().click();
    await expect(thread).not.toHaveClass(/\bactive\b/);
  }

  // Read, and still where it was.
  const read = isMobile ? page.getByRole('button', { name: 'Detached thread, 2 messages' }) : thread;
  await expectLevel(page, read, 'followed');
  await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
  const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
  await press(list.getByRole('tab', { name: 'Detached (1)' }), isMobile);
  await expect(list.getByRole('button', { name: /Detached · / })).toHaveCount(1);
  if (isMobile) await press(list.getByRole('button', { name: 'Close' }), true);
  else await page.keyboard.press('Escape');

  await press(read, isMobile);
  const opened = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : thread;
  await press(sheetActions(page, opened, isMobile).getByRole('button', { name: 'Resolve' }), isMobile);
  await expect(isMobile ? page.locator('.markers .marker') : page.locator('aside.threads-column article')).toHaveCount(0);
});

test('a detached thread with no point stays at the top, read, until it’s resolved', async ({ page, isMobile }) => {
  const kept = ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler.slice(0, 5)];
  const review = await open(page, undefined, [...kept, 'The Lost paragraph goes away.', ''].join('\n'));
  await select(page, 'Lost', isMobile);
  await comment(page, 'Lost', 'Why keep this?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why keep this?');
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  writeFileSync(path.join(work, 'plan.md'), kept.join('\n'));
  await expect(page.frameLocator('iframe.doc-frame').getByText('Lost')).toHaveCount(0);
  forgetPoint(id);
  writeFileSync(path.join(work, 'plan.md'), [...kept, 'Added later.', ''].join('\n'));
  await expect(page.frameLocator('iframe.doc-frame').getByText('Added later.')).toBeVisible();
  await shit('reply', review, id, 'It went.');

  const thread = isMobile ? page.getByRole('button', { name: 'Detached thread, 2 messages, new reply' }) : page.getByRole('article', { name: 'Thread on “Lost”' });
  await press(thread, isMobile);
  const opened = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : thread;
  await expect(opened.getByText('It went.')).toBeVisible();
  if (isMobile) await press(opened.getByRole('button', { name: 'Close' }), true);
  else await page.keyboard.press('Escape');

  const read = isMobile ? page.getByRole('button', { name: 'Detached thread, 2 messages' }) : thread;
  if (isMobile) await expectLevel(page, read, 'Plan');
  else await expect(page.locator('.column-box').filter({ has: read })).toHaveCSS('top', '0px');

  await press(read, isMobile);
  await press(sheetActions(page, opened, isMobile).getByRole('button', { name: 'Resolve' }), isMobile);
  await expect(isMobile ? page.locator('.markers .marker') : page.locator('aside.threads-column article')).toHaveCount(0);
});

// Selects a sentence of the doc, scrolled into view first. Frame-side on both profiles, as a double click
// takes one word; a phone's touch around it.
async function selectSentence(page: Page, sentence: string, isMobile: boolean) {
  const { top } = await wordAt(page, sentence);
  await page.evaluate((y) => window.scrollBy(0, y - 100), top);
  const holder = page.frameLocator('iframe.doc-frame').getByText(sentence);
  const touch = { pointerType: 'touch', isPrimary: true, bubbles: true };
  if (isMobile) await holder.dispatchEvent('pointerdown', touch);
  await holder.evaluate((p, s) => {
    const n = p.firstChild!;
    const i = n.textContent!.indexOf(s);
    document.getSelection()!.setBaseAndExtent(n, i, n, i + s.length);
  }, sentence);
  if (isMobile) await holder.dispatchEvent('pointerup', touch);
}

test('a thread whose sentence the agent rewrites says so in one line, and Compare shows the words gone and the new ones', async ({ page, isMobile }) => {
  const review = await open(page);
  const sentence = 'We keep sessions in Redis for speed.';
  await selectSentence(page, sentence, isMobile);
  await comment(page, sentence, 'Why Redis?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');

  writeFileSync(path.join(work, 'plan.md'), spec.replace(sentence, 'We keep sessions in Valkey, which is faster.'));
  await expect(page.frameLocator('iframe.doc-frame').getByText('Valkey')).toBeVisible();

  let thread: Locator;
  if (isMobile) {
    await press(page.getByRole('button', { name: /^Thread,/ }), true);
    thread = page.getByRole('dialog', { name: 'Thread' });
  } else {
    thread = page.getByRole('article', { name: `Thread on “${sentence}”` });
  }
  await expect(thread.locator('.passage-flag')).toHaveText(/^Changed since your comment\s*Compare$/);
  await expect(thread.locator('.passage-flag svg.not-equal')).toBeVisible();
  await expect(thread.locator('.quote')).toHaveCount(0);

  const toggle = thread.getByRole('button', { name: 'Compare' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // On a desktop the toggle of a preview opens the thread with the panel open.
  await press(toggle, isMobile);
  if (!isMobile) await expect(thread).toHaveClass(/active/);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const panel = thread.locator('.passage-compare');
  await expect(panel.locator('.compare-label')).toHaveText(['Then · v1', 'Now · v2']);
  await expect(panel.locator('.compare-text.then')).toHaveText(sentence);
  await expect(panel.locator('.compare-text.then del')).toHaveText(['Redis for speed']);
  await expect(panel.locator('.compare-text.now')).toHaveText('We keep sessions in Valkey, which is faster.');
  await expect(panel.locator('.compare-text.now ins')).toHaveText(['Valkey, which is faster']);
  // Struck on `removed`, tinted on `change`, as "Show changes" marks them.
  const look = (l: Locator, token: string) =>
    l.evaluate((e, t) => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.background = `var(${t})`;
      const tint = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return [getComputedStyle(e).backgroundColor === tint, getComputedStyle(e).textDecorationLine];
    }, token);
  expect(await look(panel.locator('del'), '--removed')).toEqual([true, 'line-through']);
  expect(await look(panel.locator('ins'), '--change')).toEqual([true, 'none']);

  await press(toggle, isMobile);
  await expect(panel).toBeHidden();
});

test('Show in doc compares the version commented on with the latest, at the rewritten sentence among the agent’s other edits', async ({ page, isMobile }) => {
  const review = await open(page);
  const sentence = 'The cache expires after an hour.';
  await selectSentence(page, sentence, isMobile);
  await comment(page, sentence, 'Why an hour?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why an hour?');

  // Three changes, the sentence's in the middle, a screen and more from the others.
  const rewritten = 'The cache expires after a day, which is enough.';
  writeFileSync(path.join(work, 'plan.md'), `${spec.replace('Redis', 'Valkey').replace(sentence, rewritten)}\nA new last paragraph.\n`);
  await expect(page.frameLocator('iframe.doc-frame').getByText(rewritten)).toBeVisible();

  let thread: Locator;
  if (isMobile) {
    await press(page.getByRole('button', { name: /^Thread,/ }), true);
    thread = page.getByRole('dialog', { name: 'Thread' });
  } else {
    thread = page.getByRole('article', { name: `Thread on “${sentence}”` });
  }
  await press(thread.getByRole('button', { name: 'Compare' }), isMobile);
  const show = thread.getByRole('button', { name: 'Show in doc' });
  await expect(show.locator('svg.not-equal')).toBeVisible();
  if (isMobile) await expectTouchTarget(show);
  await press(show, isMobile);

  const bar = page.getByRole('region', { name: 'Changes' });
  await expect(bar).toContainText('Changes from v1 to v2');
  await expect(bar).toContainText('2 of 3');
  const bottomBar = page.locator('.bottom-bar');
  if (isMobile) {
    // The sheet is minimized over the navigator, which stands in the threads' bar's place.
    await expect(thread).toHaveClass(/minimized/);
    await expect(page.getByRole('navigation', { name: 'Threads' })).toHaveCount(0);
    await expect
      .poll(async () => {
        const [sheet, b] = [(await thread.boundingBox())!, (await bottomBar.boundingBox())!];
        return b.y - sheet.y > 0 && Math.round(b.y + b.height) === page.viewportSize()!.height;
      })
      .toBe(true);
    // Drawn over the room the sheet keeps for it under its header.
    const nav = (await bar.boundingBox())!;
    expect(await bar.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [nav.x + nav.width / 2, nav.y + nav.height / 2])).toBe(true);
  } else {
    await expect(thread).toHaveClass(/active/);
    await expect(thread).toBeVisible();
  }
  // The rewritten sentence is in what the review bar and, on a phone, the navigator leave of the window, with
  // what it replaced struck above it.
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.locator('.shit-removed', { hasText: sentence })).toBeVisible();
  const inView = async () => {
    const [at, header] = [await wordAt(page, 'after a day'), (await page.getByRole('banner').boundingBox())!];
    const end = isMobile ? (await bottomBar.boundingBox())!.y : page.viewportSize()!.height;
    return at.top >= header.y + header.height && at.y <= end;
  };
  await expect.poll(inView).toBe(true);

  await press(bar.getByRole('button', { name: 'Next change' }), isMobile);
  await expect(bar).toContainText('3 of 3');
  await expect.poll(inView).toBe(false);
  await press(bar.getByRole('button', { name: 'Previous change' }), isMobile);
  await expect(bar).toContainText('2 of 3');
  await expect.poll(inView).toBe(true);

  await press(bar.getByRole('button', { name: 'Close' }), isMobile);
  await expect(bar).toHaveCount(0);
  await expect(thread).toBeVisible();
});

test('a thread the agent replies in and resolves stays at its passage until the reply is read', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await shit('reply', review, id, 'Speed. Settled.');
  await shit('resolve', review, id);

  if (isMobile) {
    const marker = page.getByRole('button', { name: 'Resolved thread, 2 messages, new reply' });
    await expect(marker.locator('.resolved-badge svg.check')).toBeVisible();
    await press(marker, true);
    const sheet = page.getByRole('dialog', { name: 'Thread' });
    await expect(sheet.getByText('Speed. Settled.')).toBeVisible();
    await press(sheet.getByRole('button', { name: 'Close' }), true);
    await expect(page.locator('.markers .marker')).toHaveCount(0);
    return;
  }
  const card = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(card).toContainText('Resolved by the agent');
  await expect(card.getByText('Speed. Settled.')).toBeVisible();
  await expect(card.getByText('New')).toBeVisible();
  await expectLevel(page, card, 'Redis');
  await card.click();
  await expect(card).toHaveClass(/active/);
  // Closed by a click on the doc, away from the passage.
  await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 3.').first().click();
  await expect(card).toBeHidden();
});

test('the Unread stepper steps through the agent’s new replies in the doc’s order, one resolved, counting them, and hides after the last', async ({ page, isMobile }) => {
  const words = ['Redis', 'expires', 'weekly'];
  const review = await open(page, undefined, [spec, 'Logs rotate weekly.', ''].join('\n'));
  for (const w of words) {
    await select(page, w, isMobile);
    await comment(page, w, `About ${w}?`, isMobile);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(3);
  // Each thread's id by the word its comment is about.
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  const ids = Object.fromEntries(words.map((w) => [w, blocks.find((b) => b.includes(`About ${w}?`))!.match(/^Thread (\d+)/)![1]]));
  for (const w of words) await shit('reply', review, ids[w], `On ${w}.`);
  await shit('resolve', review, ids.expires);

  const stepper = unreadStepper(page, isMobile);
  const next = nextUnread(page, isMobile);
  const previous = stepper.getByRole('button', { name: 'Previous unread' });
  const opened = (w: string) =>
    isMobile ? expect(page.getByRole('dialog', { name: 'Thread' })).toContainText(`On ${w}.`) : expect(page.getByRole('article', { name: `Thread on “${w}”` })).toHaveClass(/active/);
  await expect(stepper).toContainText('Unread 3');
  await expect(page.getByRole('button', { name: /^New \(/ })).toHaveCount(0);

  if (!isMobile) {
    // The toast sits at the window's bottom over the doc, clear of the stepper.
    const toast = await restingToast(page);
    const [t, s, doc] = [(await toast.boundingBox())!, (await stepper.boundingBox())!, (await page.locator('.doc-area').boundingBox())!];
    expect(t.x + t.width <= s.x || s.y + s.height <= t.y || t.y + t.height <= s.y).toBe(true);
    expect(Math.abs(t.x + t.width / 2 - (doc.x + doc.width / 2))).toBeLessThan(2);
    // In the review bar's line, after Threads and before ⋯, there as the doc scrolls.
    const header = page.getByRole('banner');
    await expect(header.getByRole('group', { name: 'Unread replies' })).toBeVisible();
    const line = (await page.locator('.app-header-bar').boundingBox())!;
    const inBar = async () => {
      const [threads, s, more] = [(await header.getByRole('button', { name: /^Threads \(/ }).boundingBox())!, (await stepper.boundingBox())!, (await header.getByRole('button', { name: 'More' }).boundingBox())!];
      return threads.x + threads.width <= s.x && s.x + s.width <= more.x && s.y >= line.y && s.y + s.height <= line.y + line.height;
    };
    expect(await inBar()).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 600));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(600);
    expect(await inBar()).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    // Nothing above the column kept for it, nor a toolbar over the doc and the column: both start at the
    // top of the threads' part of the page, the first card level with its passage.
    const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
    await expect(column.locator('.unread-stepper')).toHaveCount(0);
    const top = (await page.locator('.review-body').boundingBox())!.y;
    expect((await page.locator('.doc-area').boundingBox())!.y).toBeCloseTo(top, 0);
    expect((await column.boundingBox())!.y).toBeCloseTo(top, 0);
    await expectLevel(page, column.getByRole('article', { name: 'Thread on “Redis”' }), 'Redis');
  }

  await press(next, isMobile);
  await opened('Redis');
  await expect(stepper).toContainText('Unread 2');
  await press(next, isMobile);
  await opened('expires');
  await expect(stepper).toContainText('Unread 1');

  // A new reply where the owner already read makes it unseen again.
  await shit('reply', review, ids.Redis, 'On Redis, again.');
  await expect(stepper).toContainText('Unread 2');
  // ‹ goes back to it, then from the first round to the last. A phone's one button goes on to the last, then round to it.
  const [then, last] = isMobile ? ['weekly', 'Redis'] : ['Redis', 'weekly'];
  const round = isMobile ? next : previous;
  await press(round, isMobile);
  await opened(then);
  await expect(stepper).toContainText('Unread 1');
  await press(round, isMobile);
  await opened(last);
  await expect(stepper).toBeHidden();
});

test('on a desktop, n and Shift+n step through the agent’s new replies as the Unread stepper does, from the page and with the focus in the doc', async ({ page, isMobile }) => {
  test.skip(isMobile, 'keys and their hints are a desktop’s');
  const words = ['Redis', 'expires', 'weekly'];
  const review = await open(page, undefined, [spec, 'Logs rotate weekly.', ''].join('\n'));
  for (const w of words) {
    await select(page, w, false);
    if (w === words[0]) {
      // The Comment button's shortcut shows only while the button is hovered.
      const button = page.getByRole('button', { name: 'Comment', exact: true });
      const hint = button.locator('.key-hint');
      await expect(button).toBeVisible();
      await expect(hint).toHaveText(/M$/);
      await expect(hint).toBeHidden();
      await button.hover();
      await expect(hint).toBeVisible();
    }
    await comment(page, w, `About ${w}?`, false);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(3);
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  const ids = Object.fromEntries(words.map((w) => [w, blocks.find((b) => b.includes(`About ${w}?`))!.match(/^Thread (\d+)/)![1]]));
  for (const w of words) await shit('reply', review, ids[w], `On ${w}.`);

  const stepper = page.getByRole('group', { name: 'Unread replies' });
  const opened = (w: string) => expect(page.getByRole('article', { name: `Thread on “${w}”` })).toHaveClass(/active/);
  await expect(stepper).toContainText('Unread 3');

  // An arrow's key shows only while the arrow is hovered.
  const [previous, next] = [stepper.getByRole('button', { name: 'Previous unread' }), stepper.getByRole('button', { name: 'Next unread' })];
  const [shiftHint, nHint] = [previous.locator('.key-hint'), next.locator('.key-hint')];
  await expect(shiftHint).toBeHidden();
  await expect(nHint).toBeHidden();
  await previous.hover();
  await expect(shiftHint).toHaveText('⇧N');
  await expect(shiftHint).toBeVisible();
  await expect(nHint).toBeHidden();
  await next.hover();
  await expect(nHint).toHaveText('N');
  await expect(nHint).toBeVisible();
  await expect(shiftHint).toBeHidden();
  await page.mouse.move(0, 0);
  await expect(nHint).toBeHidden();
  // And while the arrow has the keyboard's focus.
  await previous.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(previous).toBeFocused();
  await expect(shiftHint).toBeVisible();
  await expect(nHint).toBeHidden();
  await previous.blur();
  await expect(shiftHint).toBeHidden();

  // From the page.
  await page.keyboard.press('n');
  await opened('Redis');
  await page.keyboard.press('n');
  await opened('expires');
  await expect(stepper).toContainText('Unread 1');
  // A new reply where the owner already read makes it unseen again, and Shift+n goes back to it.
  await shit('reply', review, ids.Redis, 'On Redis, again.');
  await expect(stepper).toContainText('Unread 2');
  await page.keyboard.press('Shift+N');
  await opened('Redis');

  // With the focus in the doc, where a click closes the thread.
  await scrolledTo(page, page.getByRole('article', { name: 'Thread on “Redis”' }));
  await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 3.').first().click();
  await expect(page.locator('article.thread.active')).toHaveCount(0);
  await page.keyboard.press('n');
  await opened('weekly');
  await shit('reply', review, ids.expires, 'On expires, again.');
  await expect(stepper).toContainText('Unread 1');
  await page.keyboard.press('Shift+N');
  await opened('expires');
});

test('a comment and a reply sent in a row show at once as Sending… while the connection holds back the instance’s answers', async ({
  page,
  isMobile,
}) => {
  // While holding, what the instance sends the page waits: its acknowledgements and the review's events.
  let holding = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => (holding ? void released.then(() => ws.send(m)) : ws.send(m)));
  });
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const redis = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  const waiting = page.getByRole('button', { name: 'Thread, waiting for the agent' });
  if (isMobile) await expect(waiting).toBeVisible();
  else await expect(redis.getByText('Not picked up yet')).toBeVisible();

  holding = true;
  await select(page, 'cache', isMobile);
  await comment(page, 'cache', 'An hour is long.', isMobile);
  const drawn = () =>
    page
      .frameLocator('iframe.doc-frame')
      .locator('body')
      .evaluate(() => [...(CSS.highlights.get('shit-thread') ?? [])].map((r) => r.toString()).sort());
  await expect.poll(drawn).toEqual(['Redis', 'cache']);
  const cache = page.getByRole('article', { name: 'Thread on “cache”' });
  if (isMobile) await expect(page.getByRole('button', { name: 'Thread, sending' })).toBeVisible();
  else {
    await expectLevel(page, cache, 'cache');
    await expect(cache.getByText('An hour is long.')).toBeVisible();
    await expect(cache.getByText('Sending…')).toBeVisible();
  }

  await press(isMobile ? waiting : redis, isMobile);
  await redis.getByRole('textbox', { name: 'Reply' }).fill('Speed, then?');
  await press(sheetActions(page, redis, isMobile).getByRole('button', { name: 'Reply' }), isMobile);
  await expect(redis.getByText('Speed, then?')).toBeVisible();
  await expect(redis.getByText('Sending…')).toBeVisible();

  holding = false;
  release();
  await expect(redis.getByText('Sending…')).toBeHidden();
  await expect(redis.getByText('Not picked up yet')).toHaveCount(2);
  if (isMobile) await expect(waiting).toHaveCount(2);
  else await expect(cache.getByText('Not picked up yet')).toBeVisible();
});

test('on a phone, the open thread’s marker is drawn over the marker it overlaps, and the doc’s order is back once another opens', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no markers');
  await open(page, undefined, ['# Plan', '', '- Alpha line', '- Beta line', '', ...filler].join('\n'));
  for (const word of ['Alpha', 'Beta']) {
    await select(page, word, true);
    await comment(page, word, `About ${word}`, true);
  }
  const markers = page.getByRole('button', { name: /^Thread,/ });
  await expect(markers).toHaveCount(2);
  const [alpha, beta] = [markers.first(), markers.last()];

  // The point both markers cover: at the open one's middle, between where the other starts and the open one ends.
  const topAtOverlap = async (open: Locator, other: Locator) => {
    const [o, t] = [(await open.boundingBox())!, (await other.boundingBox())!];
    expect(Math.abs(o.y - t.y)).toBeLessThan(o.height);
    const y = (Math.max(o.y, t.y) + Math.min(o.y + o.height, t.y + t.height)) / 2;
    return open.evaluate((el, [px, py]) => el.contains(document.elementFromPoint(px, py)), [o.x + o.width / 2, y]);
  };

  // The earlier marker is under the later one until it opens.
  expect(await topAtOverlap(alpha, beta)).toBe(false);
  await press(alpha, true);
  await expect(alpha).toHaveClass(/open/);
  await expect.poll(() => topAtOverlap(alpha, beta)).toBe(true);

  // Another opening puts the doc's order back, and the new one on top.
  await press(page.getByRole('dialog', { name: 'Thread' }).getByRole('button', { name: 'Close' }), true);
  await press(beta, true);
  await expect(beta).toHaveClass(/open/);
  await expect(alpha).not.toHaveClass(/open/);
  await expect.poll(() => topAtOverlap(beta, alpha)).toBe(true);
  expect(await topAtOverlap(alpha, beta)).toBe(false);
});

test('on a tablet going through changes, the open thread’s marker scrolls under the review bar', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no markers');
  // Narrow enough for markers and the navigator in the bottom bar's place, as wide as a tablet.
  await page.setViewportSize({ width: 800, height: 1000 });
  await open(page);
  await select(page, 'expires', true);
  await comment(page, 'expires', 'How long?', true);
  writeFileSync(path.join(work, 'plan.md'), spec.replace('for speed', 'for speed and simplicity'));
  await expect(versionChip(page)).toHaveClass(/\bnew\b/);
  await fromChip(page, /since you last looked$/, true);
  await expect(page.getByRole('region', { name: 'Changes' })).toBeVisible();
  const bar = page.getByRole('banner');
  // The page scrolls up from the comment to the first change, at the doc's top, before the marker is pressed.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  await press(marker, true);
  await expect(marker).toHaveClass(/open/);

  const [m, b] = [(await marker.boundingBox())!, (await bar.boundingBox())!];
  await page.evaluate((dy) => window.scrollBy(0, dy), m.y - b.y);
  await expect.poll(async () => (await marker.boundingBox())!.y - (await bar.boundingBox())!.y).toBeCloseTo(0, 0);
  const under = (await marker.boundingBox())!;
  const [x, y] = [under.x + under.width / 2, under.y + under.height / 2];
  expect(await bar.evaluate((el, [px, py]) => el.contains(document.elementFromPoint(px, py)), [x, y])).toBe(true);
});

// Whether the page's cache holds thread both among the review's threads and as one this browser's report
// opened or was added to, which is what shows its block as sent after a reload. The page writes both
// after it shows the thread, and a reload before then drops the writes.
function cachedReport(page: Page, review: string, thread: string): Promise<boolean> {
  return page.evaluate(
    async ([review, thread]) => {
      const name = (await indexedDB.databases()).find((d) => d.name?.startsWith('shit-review-cache-'))?.name;
      if (!name) return false;
      const result = <T>(req: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await result(indexedDB.open(name));
      try {
        const tx = db.transaction(['reviews', 'reported']);
        const entry: { threads: { id: bigint }[] } | undefined = await result(tx.objectStore('reviews').get(review));
        const reported: Record<string, unknown> | undefined = await result(tx.objectStore('reported').get(review));
        return !!entry?.threads.some((t) => t.id.toString() === thread) && !!reported && thread in reported;
      } finally {
        db.close();
      }
    },
    [review, thread],
  );
}

test('a diagram that fails to draw goes to the agent with one tap, and a fixed version that draws resolves it', async ({ page, isMobile }) => {
  // Mermaid can't parse an arrow to nothing; a device-only failure can't be made on purpose.
  const withDiagram = (diagram: string) => ['# Plan', '', 'We keep sessions in Redis for speed.', '', '```mermaid', 'graph TD', diagram, '```', ''].join('\n');
  await watchDiagrams(page);
  const review = await open(page, undefined, withDiagram('  A-->'));
  await diagramReported(page, 'failed');
  const doc = page.frameLocator('iframe.doc-frame');
  await expect(doc.getByText("This diagram couldn't be drawn:")).toBeVisible();
  const send = doc.getByRole('button', { name: 'Send to agent' });
  if (isMobile) await expectTouchTarget(send);
  await press(send, isMobile);
  await expect(doc.getByText('Sent to the agent')).toBeVisible();
  await expect(send).toBeHidden();

  await expect.poll(() => shit('threads', review)).toMatch(/Thread \d+ \(open\), a render problem on the block/);
  const threads = await shit('threads', review);
  expect(threads).toContain("Mermaid couldn't draw this diagram");
  const id = threads.match(/Thread (\d+) \(open\), a render problem/)![1];

  // The report reads as this browser's, not the owner's.
  const card = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: /^Render problem on/ });
  if (isMobile) await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  await expect(card.getByText('Device report')).toBeVisible();
  await expect(card.getByText('You', { exact: true })).toBeHidden();
  if (isMobile) await press(card.getByRole('button', { name: 'Close' }), isMobile);

  // Still sent after a reload, from what this browser kept.
  await expect.poll(() => cachedReport(page, review, id)).toBe(true);
  await page.reload();
  await diagramReported(page, 'failed');
  await expect(doc.getByText('Sent to the agent')).toBeVisible();
  await expect(send).toBeHidden();

  writeFileSync(path.join(work, 'plan.md'), withDiagram('  A-->B'));
  // The first diagram this load draws, cold too: one that fails to parse stops before Mermaid loads its
  // layout code.
  await diagramReported(page, 'drawn');
  await expect(doc.locator('.mermaid-diagram svg')).toBeVisible();
  await expect.poll(() => shit('threads', review)).toContain(`Thread ${id} (resolved by the device that reported it`);
});

test('a reply’s long quote shows whole, not clamped like the passage quote', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  // Opened, as the column cuts the comments of the others.
  await press(isMobile ? page.getByRole('button', { name: /^Thread,/ }) : thread, isMobile);
  await expect(thread.getByText('Not picked up yet')).toBeVisible();
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await shit('reply', review, id, `${['one', 'two', 'three', 'four', 'five', 'six'].map((l) => `> ${l}`).join('\n')}\n\nSee above.`);
  const quote = thread.locator('blockquote', { hasText: 'six' });
  await expect(quote).toBeVisible();
  const [box, last] = [(await quote.boundingBox())!, (await quote.getByText('six').boundingBox())!];
  expect(last.y + last.height).toBeLessThanOrEqual(box.y + box.height);
});

// Whether a comment shown in a preview is marked as going on past its cut: the fade at the bottom of its
// cut, about three lines down, and "…more" over the end of its 3rd line, outside the fade. Measures the
// comment's final node: an owner's comment is drawn anew once the instance has it (expectTaken), and a
// measure that finds the one it replaced reads it detached, without styles or a height.
async function expectGoesOn(comment: Locator, more: boolean) {
  const text = comment.locator('.comment-text');
  const label = comment.getByText('…more');
  if (!more) {
    await expect(label).toBeHidden();
    await expect(text).not.toHaveAttribute('data-more');
    expect(await text.evaluate((e) => getComputedStyle(e).maskImage)).toBe('none');
    return;
  }
  await expect(label).toBeVisible();
  await expect(text).toHaveAttribute('data-more');
  const cut = await text.evaluate((e) => {
    const style = getComputedStyle(e);
    return { lines: e.clientHeight / parseFloat(style.lineHeight), mask: style.maskImage };
  });
  expect(cut.lines).toBeGreaterThan(3);
  expect(cut.lines).toBeLessThan(4);
  expect(cut.mask).toContain('linear-gradient');
  const [box, mark, line] = [(await text.boundingBox())!, (await label.boundingBox())!, await text.evaluate((e) => parseFloat(getComputedStyle(e).lineHeight))];
  expect(mark.y).toBeGreaterThanOrEqual(box.y + 2 * line - 1);
  expect(mark.y + mark.height).toBeLessThanOrEqual(box.y + 3 * line + 1);
  expect(Math.abs(mark.x + mark.width - (box.x + box.width))).toBeLessThan(1);
}

test('on a desktop, a preview marks a comment cut short as going on, whatever markdown is at the cut, and a comment that fits as it is', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s sheet shows every comment whole');
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  // The cut falls on the gap after the first paragraph, which the fade alone covered blank.
  await comment(page, 'Redis', 'One\nTwo\nThree\n\nFour, after the cut.', isMobile);
  const thread = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(thread).toHaveClass(/\bpreview\b/);
  const [first, last] = [thread.locator('li.comment').first(), thread.locator('li.comment').last()];
  await expectTaken(thread);
  await expectGoesOn(first, true);

  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  // What each reply holds, a word of it, and whether it goes on past the cut.
  const replies: [string, string, string, boolean][] = [
    ['a long paragraph', `${'Redis keeps the sessions close. '.repeat(12)}End.`, 'End.', true],
    ['a list ending at the cut', '- one\n- two\n- three\n\nAfter the list.', 'After the list.', true],
    ['a heading', '# Why\n\nOne\nTwo\nThree', 'Three', true],
    ['a code block', '```\nalpha\nbeta\ngamma\ndelta\nepsilon\n```', 'epsilon', true],
    ['a short reply', 'Speed, and the sessions expire on their own.', 'expire', false],
  ];
  for (const [what, text, word, more] of replies) {
    await shit('reply', review, id, text);
    await expect(last, what).toContainText(word);
    await test.step(what, () => expectGoesOn(last, more));  }

  // A re-wrap that takes the comment past its cut marks it.
  await thread.evaluate((e) => (e.style.width = '8rem'));
  await expectGoesOn(last, true);
  await thread.evaluate((e) => (e.style.width = ''));
  await expectGoesOn(last, false);

  // Clicking the mark opens the thread, which shows its comments whole; a preview again, it's marked again.
  await first.getByText('…more').click();
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();
  await expect(thread.getByText('Four, after the cut.')).toBeVisible();
  await expectGoesOn(first, false);
  await select(page, 'cache', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  await expect(thread).toHaveClass(/\bpreview\b/);
  await expectGoesOn(first, true);
});

// The id of the review's thread, once the instance has it.
async function threadId(review: string) {
  await expect.poll(() => shit('threads', review)).toMatch(/Thread \d+ \(/);
  return (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
}

const longText = (what: string) => Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of ${what}.`).join('\n\n');

// Comments "Why Redis?" on Redis, and has the agent answer twice and then with a long reply once the owner
// has opened the thread and closed it again, so only the long one is new. Returns the thread's id.
async function longThread(page: Page, review: string, isMobile: boolean) {
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const id = await threadId(review);
  await shit('reply', review, id, 'Speed.');
  await shit('reply', review, id, 'And it expires sessions.');
  if (isMobile) {
    await press(page.getByRole('button', { name: 'Thread, 3 messages, new reply' }), true);
    await press(page.getByRole('dialog', { name: 'Thread' }).getByRole('button', { name: 'Close' }), true);
  } else {
    const thread = page.getByRole('article', { name: 'Thread on “Redis”' });
    await expect(thread).toContainText('And it expires sessions.');
    await thread.click();
    await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 0.', { exact: true }).first().click();
    await expect(thread).toHaveClass(/\bpreview\b/);
  }
  await shit('reply', review, id, longText('the long answer'));
  return id;
}

test('on a desktop, an opened thread folds its earlier replies, and a long comment scrolls inside itself, marked until its end', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone’s sheet shows every comment whole');
  const review = await open(page);
  await longThread(page, review, false);
  const thread = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(thread.locator('li.comment').last()).toContainText('Line 1 of the long answer.');
  await thread.click();

  // The first comment, the divider for the first seen since, the reply before the new one, and the new one, with the
  // reply box in the window.
  const earlier = thread.getByRole('button', { name: '1 other reply' });
  await expect(earlier).toBeVisible();
  // A rule across the card, not a pill, seen with the pointer away from it.
  await page.mouse.move(0, 0);
  const divider = await earlier.evaluate((b) => {
    const style = getComputedStyle(b);
    const rule = getComputedStyle(b, '::before');
    return {
      width: b.getBoundingClientRect().width,
      across: b.closest('ol')!.getBoundingClientRect().width,
      background: style.backgroundColor,
      border: style.borderTopWidth,
      // A pseudo-element that isn't drawn has no width, its border aside.
      rule: parseFloat(rule.width) > 0 ? rule.borderTopWidth : 'none',
    };
  });
  expect(divider).toEqual({ width: divider.across, across: divider.across, background: 'rgba(0, 0, 0, 0)', border: '0px', rule: '1px' });
  await expect(thread.getByText('Speed.')).toHaveCount(0);
  await expect(thread.getByText('And it expires sessions.')).toBeVisible();
  await expect(thread.getByText('Why Redis?')).toBeVisible();
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeInViewport();

  // About a third of the window, scrolled by the wheel, marked until its end.
  const long = thread.locator('li.comment').last();
  const text = long.locator('.comment-text');
  const size = await text.evaluate((e) => ({ shown: e.clientHeight, whole: e.scrollHeight, window: window.innerHeight }));
  expect(Math.abs(size.shown - size.window / 3)).toBeLessThan(size.window * 0.02);
  expect(size.whole).toBeGreaterThan(size.shown * 2);
  await expect(text).toHaveAttribute('data-more');
  await expect(long.getByText('…more')).toBeVisible();
  await text.hover();
  await page.mouse.wheel(0, 100);
  await expect.poll(() => text.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);

  // The Quote button follows a selection as its comment scrolls.
  await long.getByText('Line 3 of the long answer.').dblclick();
  const quote = thread.getByRole('button', { name: 'Quote' });
  await expect(quote).toBeVisible();
  const before = (await quote.boundingBox())!.y;
  await text.evaluate((e) => (e.scrollTop += 40));
  await expect.poll(async () => before - (await quote.boundingBox())!.y).toBeCloseTo(40, 0);

  await text.evaluate((e) => (e.scrollTop = e.scrollHeight));
  await expect(text).not.toHaveAttribute('data-more');
  await expect(long.getByText('…more')).toHaveCount(0);

  await earlier.click();
  await expect(thread.getByText('Speed.')).toBeVisible();
  await expect(thread.getByText('And it expires sessions.')).toBeVisible();
  await expect(earlier).toHaveCount(0);
});

test('on a phone, a thread’s sheet shows every comment, unfolded and without scrolling inside them', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'the desktop column folds them');
  const review = await open(page);
  await longThread(page, review, true);
  await press(page.getByRole('button', { name: 'Thread, 4 messages, new reply' }), true);
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  await expect(sheet.getByText('Line 40 of the long answer.')).toBeAttached();
  await expect(sheet.getByRole('button', { name: /other repl/ })).toHaveCount(0);
  await expect(sheet.getByText('Speed.')).toBeAttached();
  const text = sheet.locator('li.comment').last().locator('.comment-text');
  expect(await text.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(1);
  await expect(text).not.toHaveAttribute('data-more');
});

test('a toast about a reply in a long thread opens it with the reply and the reply box in view, beside the passage and in a phone’s sheet', async ({
  page,
  isMobile,
}) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', longText('the question'), isMobile);
  const id = await threadId(review);
  // The list takes the column's place on a desktop, so the thread's card isn't in the window; on a phone it never is.
  if (!isMobile) await page.getByRole('button', { name: /^Threads \(/ }).click();
  // Two, which with the question take more than the window, each scrolling inside itself on a desktop.
  await shit('reply', review, id, longText('the answer'));
  await shit('reply', review, id, longText('the second answer'));
  await expect(isMobile ? page.getByRole('button', { name: 'Thread, 3 messages, new reply' }) : page.getByRole('button', { name: /the second answer/ })).toBeVisible();
  const toast = page.locator('.toast');
  await press(toast.getByRole('button', { name: 'The agent answered a thread' }), isMobile);

  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  const reply = thread.locator('li.comment').nth(1);
  await expect(reply).toContainText('Line 1 of the answer.');
  if (isMobile) {
    // Taller than the sheet, below the question: the sheet shows the reply's top under its header.
    const topInSheet = async () => {
      const [header, sheet, r] = await Promise.all([thread.locator('.sheet-header').boundingBox(), thread.boundingBox(), reply.boundingBox()]);
      return r!.y >= header!.y + header!.height - 1 && r!.y < sheet!.y + sheet!.height / 2;
    };
    await expect.poll(topInSheet).toBe(true);
  } else {
    await expect(reply).toBeInViewport();
    await expect(thread.locator('li.comment').nth(2)).toBeInViewport();
    await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeInViewport();
  }
});

test('on a phone, a thread opened with unseen replies opens its sheet at the first of them, and one with none at its top', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s open card never folds a new reply');
  const review = await open(page);
  // Questions taller than the sheet, so a reply under one is below its fold.
  for (const [word, what] of [
    ['Redis', 'Redis'],
    ['expires', 'expiry'],
  ]) {
    await select(page, word, true);
    await comment(page, word, longText(`the ${what} question`), true);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(2);
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  const id = (what: string) => blocks.find((b) => b.includes(`Line 1 of the ${what} question.`))!.match(/^Thread (\d+)/)![1];
  await shit('reply', review, id('Redis'), 'On Redis.');
  await shit('reply', review, id('expiry'), 'On expiry.');

  const sheet = page.getByRole('dialog', { name: 'Thread' });
  // The reply's top shows in the sheet, under its header.
  const shows = (reply: string) =>
    expect
      .poll(async () => {
        const [header, box, r] = await Promise.all([sheet.locator('.sheet-header').boundingBox(), sheet.boundingBox(), sheet.locator('li.comment', { hasText: reply }).boundingBox()]);
        return !!(header && box && r) && r.y >= header.y + header.height - 1 && r.y < box.y + box.height;
      })
      .toBe(true);
  const unread = nextUnread(page, true);
  await expect(unread).toBeVisible();

  await press(unread, true);
  await shows('On Redis.');
  // Stepped to from a minimized sheet too, which comes up.
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await press(unread, true);
  await expect(sheet).toContainText('Line 1 of the expiry question.');
  await expect(sheet).not.toHaveClass(/minimized/);
  await shows('On expiry.');

  // A marker's tap, from a sheet scrolled to its top.
  await shit('reply', review, id('Redis'), 'On Redis, again.');
  const marker = page.getByRole('button', { name: 'Thread, 3 messages, new reply' });
  await expect(marker).toBeAttached();
  await sheet.evaluate((el) => el.scrollTo(0, 0));
  await page.evaluate(() => window.scrollTo(0, 0));
  await press(marker, true);
  await shows('On Redis, again.');

  // A tap on the open thread's own marker leaves the sheet where it is.
  const still = () =>
    sheet.evaluate((el) => {
      const y = el.scrollTop;
      return new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(el.scrollTop === y ? y : -1))));
    });
  let at = -1;
  await expect.poll(async () => (at = await still())).toBeGreaterThan(0);
  await press(page.getByRole('button', { name: /^Thread, 3 messages/ }), true);
  await expect.poll(still).toBe(at);

  // Next from there to a thread with nothing unseen: its top, not where the last one was scrolled.
  await press(sheet.getByRole('button', { name: 'Next', exact: true }), true);
  await expect(sheet).toContainText('Line 1 of the expiry question.');
  await expect.poll(() => sheet.evaluate((el) => el.scrollTop)).toBe(0);
});

test('on a phone, a scroll on a sheet never scrolls the doc behind it, past either of its ends or where its content fits', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop has no sheets');
  const review = await open(page);
  const cdp = await page.context().newCDPSession(page);
  // A finger dragged from the middle of what of on is in the window, down by distance, up when it's
  // negative. CDP's touch events, as Input.synthesizeScrollGesture scrolls nothing in headless Chrome.
  const swipe = async (on: Locator, distance: number) => {
    const box = (await on.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = (Math.max(box.y, 0) + Math.min(box.y + box.height, page.viewportSize()!.height)) / 2;
    // Stamped a tenth of a second apart and held before lifting, so it doesn't fling.
    let timestamp = Date.now() / 1000;
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at === undefined ? [] : [{ x, y: at }], timestamp: (timestamp += 0.1) });
    await touch('touchStart', y);
    for (let i = 1; i <= 10; i++) await touch('touchMove', y + (distance * i) / 10);
    timestamp += 0.5;
    await touch('touchEnd');
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  const docAt = () => page.evaluate(() => window.scrollY);
  // A swipe on on, from the middle of the doc's scroll so that a chained one would move it.
  const keeps = async (on: Locator, distance: number) => {
    await page.evaluate(() => window.scrollTo(0, 400));
    await swipe(on, distance);
    expect(await docAt()).toBe(400);
  };
  const stays = async (on: Locator) => {
    await keeps(on, 200);
    await keeps(on, -200);
  };

  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  // The same gesture does scroll the doc from the doc.
  await page.evaluate(() => window.scrollTo(0, 400));
  await swipe(page.locator('iframe.doc-frame'), -200);
  await expect.poll(docAt).toBeGreaterThan(400);
  await page.evaluate(() => window.scrollTo(0, 0));

  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  // Its content fits.
  expect(await sheet.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  await stays(sheet.getByText('Why Redis?'));

  const top = () => sheet.evaluate((el) => el.scrollTo(0, 0));
  const bottom = () => sheet.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  // A reply box scrolling inside itself, at its own ends and the sheet's.
  const reply = sheet.getByRole('textbox', { name: 'Reply' });
  await reply.fill(Array.from({ length: 30 }, (_, i) => `Draft line ${i + 1}`).join('\n'));
  expect(await reply.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
  await top();
  await reply.evaluate((el) => el.scrollTo(0, 0));
  await keeps(reply, 150);
  await bottom();
  await reply.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await keeps(reply, -150);
  await reply.press('ControlOrMeta+a');
  await reply.press('Backspace');
  await expect(reply).toHaveText('');

  const id = await threadId(review);
  await shit('reply', review, id, longText('the long answer'));
  await expect(sheet.getByText('Line 40 of the long answer.')).toBeAttached();
  await top();
  await keeps(sheet, 200);
  await bottom();
  await keeps(sheet, -200);
  // The sheet itself does scroll under the finger.
  await top();
  await swipe(sheet, -200);
  await expect.poll(() => sheet.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await press(sheet.getByRole('button', { name: 'Close' }), true);

  await press(page.getByRole('button', { name: 'Threads (1)' }), true);
  const list = page.getByRole('dialog', { name: 'All threads' });
  await stays(list);
  await press(list.getByRole('button', { name: 'Close' }), true);

  await page.evaluate(() => window.scrollTo(0, 0));
  await select(page, 'sessions', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const draft = page.getByRole('dialog', { name: 'New comment' });
  await stays(draft);
  await press(draft.getByRole('button', { name: 'Close' }), true);

  await openChip(page, true);
  const chip = page.getByRole('dialog', { name: 'Version' });
  await stays(chip);
  await press(page.getByRole('menuitem', { name: 'All versions' }), true);
  await stays(page.getByRole('dialog', { name: 'Versions' }));
});

test('on a phone, a thread’s sheet shows the start of its passage, and all of it on a tap', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s card sits beside its passage');
  const passage = 'We keep sessions in Redis for speed, as every instance sees the same count and it expires them for us, and we can drop it for Postgres later on if it turns out we never needed it.';
  await open(page, undefined, ['# Plan', '', passage, '', ...filler].join('\n'));
  await select(page, passage, true);
  await comment(page, passage, 'Why Redis?', true);
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  const quote = page.getByRole('dialog', { name: 'Thread' }).getByRole('button', { name: passage });
  // The lines of its text not cut off by its box, and how many of them have a marker stroke around them, with
  // no stroke anywhere else.
  const lines = () =>
    quote.evaluate((el) => {
      const text = el.querySelector('.passage-text')!;
      const range = document.createRange();
      range.selectNodeContents(text);
      const bottom = text.getBoundingClientRect().bottom;
      // A line's first rect: the space it wraps at has one of its own, after it.
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.bottom <= bottom + 1);
      const shown = rects.filter((r, i) => rects.findIndex((o) => Math.abs(o.top - r.top) < 1) === i);
      // Where each stroke is placed, which reaches 4px past its line's text on the sides and 2px above.
      const origin = el.getBoundingClientRect();
      const strokes = Array.from(el.querySelectorAll('.passage-strokes > svg'), (s) => ({ left: origin.left + Number(s.getAttribute('x')), top: origin.top + Number(s.getAttribute('y')) }));
      const marked = shown.filter((r) => strokes.some((s) => Math.abs(s.left - (r.left - 4)) < 1 && Math.abs(s.top - (r.top - 2)) < 1));
      return { lines: shown.length, marked: marked.length, strokes: strokes.length };
    });
  // Each line that shows has its stroke, and there are count of them.
  const marked = async () => {
    const { lines: count, marked, strokes } = await lines();
    return marked === count && strokes === count ? count : -1;
  };
  await expect.poll(marked).toBe(2);
  await press(quote, true);
  await expect.poll(marked).toBeGreaterThan(2);
  const upright = await marked();
  // They follow the lines as those wrap differently: with the phone on its side, and at a larger text size.
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: height, height: width });
  await expect.poll(async () => (await marked()) > 0 && (await marked()) < upright).toBe(true);
  await page.setViewportSize({ width, height });
  await expect.poll(marked).toBe(upright);
  await page.evaluate(() => (document.documentElement.style.fontSize = '150%'));
  await expect.poll(async () => (await marked()) > upright).toBe(true);
});

test('on a phone, a new selection in the doc minimizes the thread’s sheet, leaving Comment by the selection and the bottom bar to tap', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  const thread = page.getByRole('dialog', { name: 'Thread' });
  await expect(thread.getByText('Why Redis?')).toBeVisible();

  // Once it slid down, its bottom on the bar's top, as open.
  const settled = async () => {
    const bar = (await page.getByRole('navigation', { name: 'Threads' }).boundingBox())!;
    await expect.poll(async () => thread.evaluate((el) => Math.round(el.getBoundingClientRect().bottom))).toBe(Math.round(bar.y));
  };
  await select(page, 'sessions', true);
  await expect(thread).toHaveClass(/minimized/);
  await settled();
  // Its header above the bar.
  const [sheet, bar] = [(await thread.boundingBox())!, (await page.getByRole('navigation', { name: 'Threads' }).boundingBox())!];
  expect(sheet.y).toBeLessThan(bar.y - 40);
  // A tap fails on a button something else covers.
  await comment(page, 'sessions', 'And these?', true);
  await expect(page.getByRole('button', { name: 'Threads (2)' })).toBeVisible();

  await press(page.getByRole('button', { name: /^2 threads;/ }), true);
  await press(thread.getByRole('button', { name: 'Minimize' }), true);
  await expect(thread).toHaveClass(/minimized/);
  await settled();
  await press(page.getByRole('button', { name: 'Threads (2)' }), true);
  await expect(page.getByRole('dialog', { name: 'All threads' })).toBeVisible();
});

test('on a phone, a new selection minimizes a new comment’s sheet, open or at full screen, and a tap on its highlight expands it as it was, ahead of a thread’s on the same text', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s composer is beside the doc');
  await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  await select(page, 'Redis', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const sheet = page.getByRole('dialog', { name: 'New comment' });
  const field = sheet.getByRole('textbox', { name: 'Comment' });
  await field.fill('Since when?');
  const tap = async (word: string) => {
    const { holder, position } = await wordIn(page, word);
    await holder.tap({ position });
  };
  const commentButton = page.getByRole('button', { name: 'Comment', exact: true });

  await select(page, 'sessions', true);
  await expect(sheet).toHaveClass(/minimized/);
  await expect(commentButton).toBeVisible();

  // A tap elsewhere on the doc only lets go of the selection: the sheet stays.
  await tap('speed');
  await expect(commentButton).toBeHidden();
  await expect(sheet).toHaveClass(/minimized/);

  await tap('Redis');
  await expect(sheet).not.toHaveClass(/minimized|full/);
  await expect(field).toHaveText('Since when?');
  await expect(page.getByRole('dialog', { name: 'Thread' })).toBeHidden();

  await press(sheet.getByRole('button', { name: 'Full screen' }), true);
  await expect(sheet).toHaveClass(/full/);
  await select(page, 'sessions', true);
  await expect(sheet).toHaveClass(/minimized/);
  await tap('Redis');
  await expect(sheet).toHaveClass(/full/);
  await expect(field).toHaveText('Since when?');
});

test('on a phone, a tap on the doc closes a minimized new comment’s sheet, not an open one, its text staying a draft and an empty one dropped', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s composer is beside the doc');
  await open(page);
  const sheet = page.getByRole('dialog', { name: 'New comment' });
  const field = sheet.getByRole('textbox', { name: 'Comment' });
  const marker = page.getByRole('button', { name: /^New comment, not sent/ });
  const tap = async (word: string) => {
    const { holder, position } = await wordIn(page, word);
    await holder.tap({ position });
  };
  const newComment = async () => {
    await select(page, 'Redis', true);
    await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
    await expect(field).toBeFocused();
  };

  await newComment();
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await tap('speed');
  await expect(sheet).toBeHidden();
  await expect(marker).toBeHidden();

  await newComment();
  await field.fill('Since when?');
  await tap('speed');
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await expect(sheet).toHaveClass(/minimized/);

  await tap('cache');
  await expect(sheet).toBeHidden();
  expect(await page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => document.getSelection()!.toString())).toBe('');
  await press(marker, true);
  await expect(field).toHaveText('Since when?');
});

test('on a phone, Comment on a selection under a minimized new comment opens another, its passage clear of the sheet, the first staying a draft', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s composer is beside the doc');
  await open(page, undefined, ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler, 'Last words here.', ''].join('\n'));
  await select(page, 'Redis', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const sheet = page.getByRole('dialog', { name: 'New comment' });
  await sheet.getByRole('textbox', { name: 'Comment' }).fill('Why Redis?');
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);

  // At the doc's end, where the sheet covers it once open again.
  await select(page, 'Last', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  await expect(sheet).not.toHaveClass(/minimized/);
  await expect(sheet.locator('.quote')).toHaveText('Last');
  await expect(sheet.getByRole('textbox', { name: 'Comment' })).toHaveText('');
  // Mid-slide, the sheet is still below where it covers the passage.
  await sheet.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await expect.poll(async () => (await wordAt(page, 'Last')).y - (await sheet.boundingBox())!.y).toBeLessThan(0);

  await press(page.getByRole('button', { name: /^Threads/ }), true);
  const list = page.getByRole('dialog', { name: 'All threads' });
  await press(list.getByRole('button', { name: 'Redis' }), true);
  await expect(sheet.getByRole('textbox', { name: 'Comment' })).toHaveText('Why Redis?');
});

test('on a phone, a thread’s sheet sits on the bottom bar at every height, full screen by its expand button and back, Next keeping its height, Unread in the bar at each and opening a minimized one, and the agent’s toast above the bar over it', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  const words = ['Redis', 'expires', 'weekly'];
  const review = await open(page, undefined, [spec, 'Logs rotate weekly.', ''].join('\n'));
  for (const w of words) {
    await select(page, w, true);
    await comment(page, w, `About ${w}?`, true);
  }
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(3);
  const blocks = (await shit('threads', review)).split(/(?=Thread \d+ \()/);
  const ids = Object.fromEntries(words.map((w) => [w, blocks.find((b) => b.includes(`About ${w}?`))!.match(/^Thread (\d+)/)![1]]));
  for (const w of ['expires', 'weekly']) await shit('reply', review, ids[w], `On ${w}.`);
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const bar = page.getByRole('navigation', { name: 'Threads' });
  const unread = nextUnread(page, true);
  const height = page.viewportSize()!.height;
  // Where it is once it slid there: its top, and whether its bottom is on the bar's top, the bar at the
  // window's bottom.
  const settled = () =>
    page.evaluate(() => {
      const [s, b] = [document.querySelector('.sheet')!.getBoundingClientRect(), document.querySelector('.bottom-bar')!.getBoundingClientRect()];
      return { top: Math.round(s.top), onBar: Math.round(s.bottom) === Math.round(b.top) && Math.round(b.bottom) === window.innerHeight };
    });
  const atOpen = () => settled().then(({ top, onBar }) => onBar && top > height * 0.4);
  const fullScreen = { top: 0, onBar: true };
  // The bar shows, and its Threads and stepper take a tap (press fails on a button something covers).
  const barShows = async () => {
    const b = (await bar.boundingBox())!;
    expect(await bar.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [b.x + b.width / 2, b.y + b.height / 2])).toBe(true);
  };

  await press(page.getByRole('button', { name: /^Thread,/ }).first(), true);
  await expect(sheet).toContainText('About Redis?');
  await expect.poll(atOpen).toBe(true);
  await barShows();

  // Unread is beside the open sheet's actions, and opens a minimized one.
  await expect(unread).toBeVisible();
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await expect(sheet).toHaveClass(/minimized/);
  await press(unread, true);
  await expect(sheet).toContainText('On expires.');
  await expect(sheet).not.toHaveClass(/minimized/);
  await expect.poll(atOpen).toBe(true);

  await press(sheet.getByRole('button', { name: 'Full screen' }), true);
  await expect.poll(settled).toEqual(fullScreen);
  await expect(unread).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Exit full screen' })).toHaveAttribute('aria-expanded', 'true');
  const header = (await sheet.locator('.sheet-header').boundingBox())!;
  expect(Math.round(header.y)).toBe(0);
  await barShows();

  // Next and Previous keep it at full screen.
  await press(sheet.getByRole('button', { name: 'Next', exact: true }), true);
  await expect(sheet).toContainText('On weekly.');
  await expect.poll(settled).toEqual(fullScreen);
  await press(sheet.getByRole('button', { name: 'Previous', exact: true }), true);
  await expect(sheet).toContainText('About expires?');
  await expect.poll(settled).toEqual(fullScreen);

  // The toast about the thread not open, above the bar, over the sheet's content.
  await shit('reply', review, ids.Redis, 'Speed.');
  const toast = await restingToast(page);
  const [t, b] = [(await toast.boundingBox())!, (await bar.boundingBox())!];
  expect(t.y + t.height).toBeLessThanOrEqual(b.y);
  expect(b.y - (t.y + t.height)).toBeLessThan(24);
  expect(t.y).toBeGreaterThan(header.y + header.height);

  await press(sheet.getByRole('button', { name: 'Exit full screen' }), true);
  await expect.poll(atOpen).toBe(true);
  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await expect(sheet).toHaveClass(/minimized/);
  await expect.poll(async () => (await settled()).onBar).toBe(true);

  // Threads in the bar, from full screen as from a minimized sheet, opens the list in the thread's place.
  await press(sheet.getByRole('button', { name: 'Expand' }), true);
  await press(sheet.getByRole('button', { name: 'Full screen' }), true);
  await expect.poll(settled).toEqual(fullScreen);
  await press(bar.getByRole('button', { name: 'Threads (3)' }), true);
  await expect(page.getByRole('dialog', { name: 'All threads' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Thread', exact: true })).toBeHidden();
});

// Shares a doc and has the agent comment on n of its points, each a thread to read.
async function pointsToRead(page: Page, n: number) {
  const points = Array.from({ length: n }, (_, i) => `point-${i + 1}-here`);
  const review = await open(page, undefined, ['# Plan', '', ...points.flatMap((p) => [`About ${p}.`, ''])].join('\n'));
  for (const p of points) await shit('comment', review, p, `Is ${p} settled?`);
  await expect(nextUnread(page, true)).toHaveAccessibleName(`Unread ${n}`);
  return review;
}

test('on a phone, Threads and Unread keep their place in the bar as threads open, by a step from a minimized sheet too, the sheet’s actions beside them at 360px and on a line above where they don’t fit', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s are in the review bar');
  await page.setViewportSize({ width: 360, height: 740 });
  // Two-digit counts, the widest the bar is made for.
  await pointsToRead(page, 14);
  const bar = page.getByRole('navigation', { name: 'Threads' });
  const [threads, unread, resolve, reply] = [bar.getByRole('button', { name: 'Threads (14)' }), nextUnread(page, true), bar.getByRole('button', { name: 'Resolve' }), bar.getByRole('button', { name: 'Reply' })];
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const box = async (l: Locator) => (await l.boundingBox())!;
  const places = async () => {
    const [t, u] = [await box(threads), await box(unread)];
    return { threads: t, unread: { x: u.x, y: u.y, width: u.width } };
  };
  // The bar's buttons in the window and over none of the others, the sheet's on the line of the two or above it.
  const holds = async (line: 'one line' | 'a line above') => {
    const { width } = page.viewportSize()!;
    const [t, u, a, b] = [await box(threads), await box(unread), await box(resolve), await box(reply)];
    expect(t.x).toBeGreaterThanOrEqual(0);
    expect(t.x + t.width).toBeLessThanOrEqual(u.x);
    expect(a.x + a.width).toBeLessThanOrEqual(b.x);
    expect(b.x + b.width).toBeLessThanOrEqual(width);
    expect(u.y).toBeCloseTo(t.y, 0);
    if (line === 'one line') {
      expect(a.y).toBeCloseTo(u.y, 0);
      expect(u.x + u.width).toBeLessThanOrEqual(a.x);
    } else expect(a.y + a.height).toBeLessThanOrEqual(u.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  };

  const stays = async (line: 'one line' | 'a line above') => {
    const before = await places();
    await press(unread, true);
    await expect(sheet).toBeVisible();
    expect(await places()).toEqual(before);
    await holds(line);
    await press(sheet.getByRole('button', { name: 'Minimize' }), true);
    await expect(sheet).toHaveClass(/minimized/);
    expect(await places()).toEqual(before);
    await press(unread, true);
    await expect(sheet).not.toHaveClass(/minimized/);
    expect(await places()).toEqual(before);
    await press(sheet.getByRole('button', { name: 'Close' }), true);
    await expect(sheet).toBeHidden();
    expect(await places()).toEqual(before);
  };
  await expectTouchTarget(threads);
  expect((await box(threads)).width).toBe(44);
  await stays('one line');
  // A new comment's actions fit beside Unread's empty place too.
  await expect(unread).toHaveAccessibleName('Unread 12');
  await select(page, 'Plan', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  expect((await box(bar.getByRole('button', { name: 'Discard' }))).y).toBeCloseTo((await box(threads)).y, 0);
  await press(page.getByRole('dialog', { name: 'New comment' }).getByRole('button', { name: 'Close' }), true);
  await page.setViewportSize({ width: 320, height: 740 });
  await stays('a line above');
  await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate(() => localStorage.setItem('shit.text-size', 'largest'));
  await page.reload();
  await expect(unread).toHaveAccessibleName('Unread 10');
  await press(unread, true);
  await holds('a line above');
});

test('on a phone, nothing comes to where Unread was once it opened the last thread to read, so a second tap there does nothing', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s stepper is in the review bar');
  await page.setViewportSize({ width: 360, height: 740 });
  const review = await pointsToRead(page, 1);
  const unread = nextUnread(page, true);
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  // At 320px the sheet's actions alone would fit beside Threads, where Unread was.
  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 740 });
    if (width === 320) await shit('comment', review, 'Plan', 'Is this the title?');
    const asks = width === 320 ? 'Is this the title?' : 'Is point-1-here settled?';
    await expect(unread).toBeVisible();
    const was = (await unread.boundingBox())!;
    await press(unread, true);
    await expect(sheet).toContainText(asks);
    await expect(unread).toBeHidden();
    // Anywhere along it, no button takes the tap.
    for (const part of [0.05, 0.5, 0.95]) {
      const at = [was.x + was.width * part, was.y + was.height / 2] as const;
      expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)!.closest('button')?.textContent, at)).toBeUndefined();
    }
    await page.touchscreen.tap(was.x + was.width / 2, was.y + was.height / 2);
    await expect(sheet).not.toHaveClass(/minimized/);
    await expect(sheet).toContainText(asks);
  }
});

test('on a phone, the bottom bar rides on the keyboard with the sheet’s actions alone, the field above it, and holds Threads again once it closes', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  const thread = page.getByRole('dialog', { name: 'Thread' });
  const reply = thread.getByRole('textbox', { name: 'Reply' });
  const bar = page.getByRole('navigation', { name: 'Threads' });
  const threads = bar.getByRole('button', { name: /^Threads/ });
  // The bar at the window's bottom, the sheet on it and the field being typed in above it.
  const rides = async (height: number, field: Locator) => {
    await expect.poll(async () => Math.round((await bar.boundingBox())!.y + (await bar.boundingBox())!.height)).toBe(height);
    await expect.poll(async () => Math.round((await field.boundingBox())!.y + (await field.boundingBox())!.height)).toBeLessThanOrEqual(Math.round((await bar.boundingBox())!.y));
    await expect(threads).toBeHidden();
  };
  // Chrome on Android shrinks the window under its keyboard (index.html, interactive-widget), and gives it
  // back once the reply box lets go of the focus.
  const full = page.viewportSize()!;
  await page.exposeFunction('keyboardClosed', () => page.setViewportSize(full));
  await page.evaluate(() => document.addEventListener('focusout', () => (window as unknown as { keyboardClosed: () => void }).keyboardClosed()));
  const bottom = () => thread.evaluate((el) => Math.round(el.getBoundingClientRect().bottom));

  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  await expect(threads).toBeVisible();
  await reply.fill('Half a reply');
  await page.setViewportSize({ width: full.width, height: full.height - 330 });
  await rides(full.height - 330, reply);
  await expect(bar.getByRole('button')).toHaveText(['Resolve', 'Reply']);
  await expect.poll(bottom).toBe(Math.round((await bar.boundingBox())!.y));
  // At full screen too, a tap on its button having closed the keyboard.
  await press(thread.getByRole('button', { name: 'Full screen' }), true);
  await expect(threads).toBeVisible();
  await pasteOver(reply, Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join('\n'));
  await page.setViewportSize({ width: full.width, height: full.height - 330 });
  await rides(full.height - 330, reply);

  await reply.blur();
  await expect(threads).toBeVisible();
  const b = (await bar.boundingBox())!;
  expect(Math.round(b.y + b.height)).toBe(full.height);
  await expect.poll(bottom).toBe(Math.round(b.y));
});

test('on a phone, a tap on Comment or Reply in the bar with the keyboard open sends it, the reply box keeping the focus', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  const review = await open(page);
  const thread = page.getByRole('dialog', { name: 'Thread' });
  const bar = page.getByRole('navigation', { name: 'Threads' });
  const full = page.viewportSize()!;
  // Chrome on Android shrinks the window above its keyboard, and gives it back once no field has the focus.
  await page.exposeFunction('keyboardClosed', () => page.setViewportSize(full));
  await page.evaluate(() => document.addEventListener('focusout', () => (window as unknown as { keyboardClosed: () => void }).keyboardClosed()));
  const keyboardOpens = () => page.setViewportSize({ width: full.width, height: full.height - 330 });

  await select(page, 'Redis', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const composer = page.getByRole('dialog', { name: 'New comment' });
  await composer.getByRole('textbox', { name: 'Comment' }).fill('Why Redis?');
  await keyboardOpens();
  await expect(bar.getByRole('button')).toHaveText(['Discard', 'Comment']);
  await bar.getByRole('button', { name: 'Comment' }).tap();
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');
  await expect(composer).toBeHidden();

  await page.setViewportSize(full);
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  const reply = thread.getByRole('textbox', { name: 'Reply' });
  await reply.fill('Speed.');
  await keyboardOpens();
  await expect(bar.getByRole('button')).toHaveText(['Resolve', 'Reply']);
  await bar.getByRole('button', { name: 'Reply' }).tap();
  await expect.poll(() => shit('threads', review)).toContain('Speed.');
  await expect(reply).toBeFocused();
});

test('on a phone, a new comment’s sheet is a thread’s: full screen and back, minimized by its grabber, its actions in the bar while it’s open', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  const review = await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  const id = await threadId(review);
  await shit('reply', review, id, 'Speed.');
  const bar = page.getByRole('navigation', { name: 'Threads' });
  const unread = nextUnread(page, true);
  await expect(unread).toBeVisible();

  await select(page, 'expires', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const sheet = page.getByRole('dialog', { name: 'New comment' });
  await expect(sheet.getByRole('button', { name: 'Previous' })).toBeVisible();
  await expect(unread).toBeHidden();
  // Threads by its count.
  await expect(bar.getByRole('button')).toHaveText(['1', 'Discard', 'Comment']);
  await expect(sheet.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);
  await expect(bar.getByRole('button', { name: 'Comment' })).toBeDisabled();
  await expectTouchTarget(bar.getByRole('button', { name: 'Discard' }));
  await sheet.getByRole('textbox', { name: 'Comment' }).fill('Exactly when?');

  const top = () => sheet.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const onBar = async () => expect.poll(() => sheet.evaluate((el) => Math.round(el.getBoundingClientRect().bottom))).toBe(Math.round((await bar.boundingBox())!.y));
  await onBar();
  await press(sheet.getByRole('button', { name: 'Full screen' }), true);
  await expect.poll(top).toBe(0);
  await onBar();
  await press(sheet.getByRole('button', { name: 'Exit full screen' }), true);
  await expect.poll(top).toBeGreaterThan(page.viewportSize()!.height * 0.4);
  await onBar();

  await press(sheet.getByRole('button', { name: 'Minimize' }), true);
  await expect(sheet).toHaveClass(/minimized/);
  await expect(bar.getByRole('button', { name: 'Threads (1)' })).toBeVisible();
  await expect(unread).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Discard' })).toBeHidden();
  await press(sheet.getByRole('button', { name: 'Expand' }), true);
  await expect(sheet.getByRole('textbox', { name: 'Comment' })).toHaveText('Exactly when?');
  await expect(unread).toBeHidden();
});

// A focused box's ring is drawn outside its border, in the sheet's side padding.
test('on a phone, a sheet’s header covers the sheet’s width, so nothing of a focused box scrolled under it shows beside it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  await open(page);
  await select(page, 'Redis', true);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const nothingBeside = async (sheet: Locator, field: Locator) => {
    await field.fill(lines(40));
    await expect(field).toBeFocused();
    const header = sheet.locator('.sheet-header');
    const scrollTo = (end: boolean) => sheet.evaluate((el, end) => el.scrollTo(0, end ? el.scrollHeight : 0), end);
    // The header's rows of the sheet's left padding.
    const beside = async () => {
      const [s, h, f] = [(await sheet.boundingBox())!, (await header.boundingBox())!, (await field.boundingBox())!];
      return { under: f.y < h.y + h.height, shot: await page.screenshot({ clip: { x: s.x, y: h.y, width: f.x - s.x, height: h.height } }) };
    };
    await scrollTo(false);
    const above = await beside();
    expect(above.under).toBe(false);
    await scrollTo(true);
    const scrolled = await beside();
    expect(scrolled.under).toBe(true);
    expect(scrolled.shot.equals(above.shot)).toBe(true);
  };
  const composer = page.getByRole('dialog', { name: 'New comment' });
  await nothingBeside(composer, composer.getByRole('textbox', { name: 'Comment' }));

  await press(sheetActions(page, composer, true).getByRole('button', { name: 'Comment', exact: true }), true);
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  const thread = page.getByRole('dialog', { name: 'Thread' });
  await nothingBeside(thread, thread.getByRole('textbox', { name: 'Reply' }));
});

test('on a phone, a tap on the doc or on the markers’ room beside it closes the thread’s sheet, the doc staying where it is', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  await open(page, undefined, ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler, 'Last words here.', ''].join('\n'));
  const height = () => page.evaluate(() => document.documentElement.scrollHeight);
  const closed = await height();
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  const sheet = page.getByRole('dialog', { name: 'Thread' });

  // At the doc's end, its room below scrolled clear of the sheet.
  await openThread(page, () => press(marker, true));
  await expect(sheet).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const end = await page.evaluate(() => window.scrollY);
  const last = await wordIn(page, 'Last');
  await pressOverFrame(last.holder, true, last.position);
  await expect(sheet).toBeHidden();
  // Once the sheet's history entry is taken back, which would restore the scroll it opened at.
  await expect.poll(() => page.evaluate(() => (window.history.state as { sheet?: boolean } | null)?.sheet)).toBeUndefined();
  expect(await page.evaluate(() => window.scrollY)).toBe(end);
  // The room goes once the doc scrolls back up.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(height).toBe(closed);

  await openThread(page, () => press(marker, true));
  await expect(sheet).toBeVisible();
  const [area, line] = [(await page.locator('.doc-area').boundingBox())!, await wordAt(page, 'Filler paragraph 1.')];
  await page.touchscreen.tap(area.x + area.width - 8, line.y);
  await expect(sheet).toBeHidden();
});

test('on a phone, a tap on the doc with no thread open selects its sentence, with Comment by it; with a thread open, it only closes the sheet', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop’s clicks select nothing');
  await open(page, undefined, ['# Plan', '', 'We keep sessions in Redis for speed. Then it expires.', '', 'Last words here. Nothing more.', ''].join('\n'));
  const selection = () => page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => document.getSelection()!.toString());
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const commentButton = page.getByRole('button', { name: 'Comment', exact: true });

  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  await expect(commentButton).toBeHidden();

  const last = await wordIn(page, 'Last');
  await last.holder.tap({ position: last.position });
  await expect.poll(selection).toBe('Last words here.');
  await expect(commentButton).toBeVisible();

  // A tap that lets go of the selection, then one with the thread open.
  const [lead, then] = [await wordIn(page, 'Then'), await wordIn(page, 'Nothing')];
  await lead.holder.tap({ position: lead.position });
  await expect.poll(selection).toBe('');
  await press(page.getByRole('button', { name: /^Thread,/ }), true);
  await expect(sheet).toBeVisible();
  await then.holder.tap({ position: then.position });
  await expect(sheet).toBeHidden();
  expect(await selection()).toBe('');
  await expect(commentButton).toBeHidden();
});

test('on a phone, a tap on a sentence of a comment selects it, ready to quote; on a desktop, a click only opens the card', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  if (isMobile) await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  await expect(thread.getByText('Not picked up yet')).toBeVisible();
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await shit('reply', review, id, 'It is fast. Every instance sees the same count. We can drop it later.');
  const text = thread.getByText('It is fast.');
  await expect(text).toBeVisible();
  const position = await text.evaluate((el) => {
    const n = el.firstChild!;
    const range = document.createRange();
    range.setStart(n, n.textContent!.indexOf('instance'));
    range.setEnd(n, n.textContent!.indexOf('instance') + 1);
    const [b, box] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
    return { x: b.left + b.width / 2 - box.left, y: b.top + b.height / 2 - box.top };
  });
  const quote = thread.getByRole('button', { name: 'Quote' });
  if (!isMobile) {
    await text.click({ position });
    await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();
    await expect(quote).toBeHidden();
    expect(await page.evaluate(() => document.getSelection()!.toString())).toBe('');
    return;
  }
  await text.tap({ position });
  await expect(quote).toBeVisible();
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe('Every instance sees the same count.');
  await press(quote, isMobile);
  await expect(thread.locator('.reply-box blockquote')).toHaveText('Every instance sees the same count.');
});

test('the owner reviews the doc as its source: comments on a selection, sees threads and changes, the choice holding across versions', async ({
  page,
  isMobile,
}) => {
  const review = await open(page);
  const doc = page.frameLocator('iframe.doc-frame');
  const views = await viewSwitch(page, isMobile);
  if (isMobile) await expectTouchTarget(views.getByRole('button', { name: 'Source' }));
  await press(views.getByRole('button', { name: 'Source' }), isMobile);
  await expect(views.getByRole('button', { name: 'Source' })).toHaveAttribute('aria-pressed', 'true');
  if (isMobile) await closeMore(page, isMobile);
  await expect(doc.locator('.source-line').first()).toHaveText('# Plan');

  // A new version shows as source too, its changes on the source.
  writeFileSync(path.join(work, 'plan.md'), spec.replace('for speed', 'for speed and simplicity'));
  await expect(doc.locator('.source-line').nth(2)).toHaveText('We keep sessions in Redis for speed and simplicity.');
  await fromChip(page, /since you last looked$/, isMobile);
  await expect(doc.locator('.shit-removed')).toHaveText('We keep sessions in Redis for speed.');
  await expect.poll(() => doc.locator('body').evaluate(() => [...CSS.highlights.get('shit-added')!].map((r) => r.toString()))).toEqual([
    'We keep sessions in Redis for speed and simplicity.',
  ]);
  await press(page.getByRole('region', { name: 'Changes' }).getByRole('button', { name: 'Done' }), isMobile);
  await expect(doc.locator('.shit-removed')).toHaveCount(0);
  await expect(doc.locator('.source-line').first()).toHaveText('# Plan');

  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');
  const drawn = () =>
    doc.locator('body').evaluate(() => ['shit-thread', 'shit-open'].flatMap((k) => [...(CSS.highlights.get(k) ?? [])].map((r) => r.toString())));
  await expect.poll(drawn).toEqual(['Redis']);

  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  if (isMobile) {
    await expectTakenOnPhone(page, 'Redis');
    await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  } else await expectLevel(page, thread, 'Redis');
  await expect(thread.getByText('Why Redis?')).toBeVisible();
  if (isMobile) await press(thread.getByRole('button', { name: 'Close' }), isMobile);

  // The thread is on the same passage in the rendered doc.
  await showAs(page, 'Rendered', isMobile);
  await expect(doc.getByRole('heading', { name: 'Plan' })).toBeVisible();
  await expect(doc.locator('.source-line')).toHaveCount(0);
  await expect.poll(drawn).toEqual(['Redis']);
});

test('on a phone, the Comment button below a selected word and the room its handles take, or above it near the window’s bottom', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop places its Comment button by its own handles');
  await open(page);
  const button = page.getByRole('button', { name: 'Comment', exact: true });
  const bar = page.getByRole('navigation', { name: 'Threads' });
  // The button's gap to the selected word: below it, and above it.
  const gaps = async () => {
    const [w, b] = [await wordAt(page, 'expires'), await button.boundingBox()];
    return b ? { below: b.y - (w.top + 2 * (w.y - w.top)), above: w.top - (b.y + b.height) } : { below: NaN, above: NaN };
  };

  await select(page, 'expires', isMobile);
  await expect.poll(async () => (await gaps()).below).toBeGreaterThanOrEqual(32);
  expect((await gaps()).below).toBeLessThan(48);
  await expect(bar.getByRole('button', { name: 'Comment' })).toHaveCount(0);

  // Scrolled until the word is right above the bottom bar, where Chrome's search panel shows.
  const barTop = (await bar.boundingBox())!.y;
  await page.evaluate((by) => window.scrollBy(0, by), (await wordAt(page, 'expires')).y - (barTop - 30));
  await expect.poll(async () => (await gaps()).above).toBeGreaterThanOrEqual(0);
  expect((await gaps()).above).toBeLessThan(24);
  await pressOverFrame(button, isMobile);
  await expect(page.getByRole('form', { name: 'New comment' }).locator('.quote')).toHaveText('expires');
});

test('the Comment button below a selected word, or above it at the end of the doc', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone’s selection has the platform’s handles, and its button the test above');
  await open(page, undefined, `${spec}\nThe last word is Omega.\n`);
  const button = page.getByRole('button', { name: 'Comment', exact: true });
  // The button's gap to the selected word: below it, and above it.
  const gaps = async (word: string) => {
    const [w, b] = [await wordAt(page, word), (await button.boundingBox())!];
    return { below: b.y - (w.top + 2 * (w.y - w.top)), above: w.top - (b.y + b.height) };
  };
  // Polled until the button is beside the word rather than where the previous selection put it. Below,
  // it's also below the end handle's knob.
  const expectBeside = (word: string, side: 'below' | 'above') =>
    expect(async () => {
      const gap = (await gaps(word))[side];
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThan(24);
    }).toPass({ timeout: 5000 });

  await select(page, 'Redis', isMobile);
  await expectBeside('Redis', 'below');
  await select(page, 'Omega', isMobile);
  await expectBeside('Omega', 'above');

  // Forward from the line before, the start handle is within the button's reach above the end: the button
  // goes above the handle, whose bar and knob stay the handle's to grab rather than a press on Comment.
  const frame = page.frameLocator('iframe.doc-frame');
  await frame.locator('body').evaluate(() => {
    const [from, to] = [...document.querySelectorAll('p')].slice(-2).map((p) => p.firstChild as Text);
    const i = from.data.indexOf('29');
    document.getSelection()!.setBaseAndExtent(from, i, to, 'The'.length);
  });
  const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
  await expect(async () => {
    const [handle, b] = [(await frame.locator('.handle.start:visible').boundingBox())!, (await button.boundingBox())!];
    expect(b.y + b.height).toBeLessThanOrEqual((await wordAt(page, 'The last')).top);
    for (const x of [handle.x + handle.width / 2, handle.x + handle.width - 2]) {
      for (const y of [handle.y + 2, handle.y + handle.height / 2, handle.y + handle.height - 2]) {
        expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className, [x, y])).toContain('doc-frame');
        expect(await frame.locator('body').evaluate((_, [x, y]) => document.elementFromPoint(x, y)?.className, [x - frameBox.x, y - frameBox.y])).toContain('handle start');
      }
    }
  }).toPass({ timeout: 5000 });
});

test('the Comment button starts where a drag over two lines let go, below its line: the end of a forward drag, the start of a backward one', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s selection is made by a long press, and its button is below all of it');
  await open(page);
  const button = page.getByRole('button', { name: 'Comment', exact: true });
  // "Redis" and the first "Filler" are in consecutive paragraphs.
  const [start, end] = [await wordAt(page, 'Redis'), await wordAt(page, 'Filler')];
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
  };
  // Inside the first and last characters, nearer the edge the selection ends at.
  const [before, after] = [{ x: start.left + 1, y: start.y }, { x: end.right - 1, y: end.y }];
  // The button's left edge from x, and its top's gap below the bottom of the word's line: below the end
  // handle's knob where it would cover it.
  const placed = async (x: number, word: { y: number; top: number }) => {
    const b = await button.boundingBox();
    if (!b) return false;
    const gap = b.y - (word.top + 2 * (word.y - word.top));
    return Math.abs(b.x - x) < 2 && gap >= 0 && gap < 24;
  };

  const frame = page.frameLocator('iframe.doc-frame');
  const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
  // The bottom of the end handle's knob, its centre and its right where the button's rounded corner
  // would cover it, is the handle's to grab rather than a press on Comment.
  const expectKnobFree = async () => {
    const knob = (await frame.locator('.handle.end:visible').boundingBox())!;
    for (const kx of [knob.x + knob.width / 2, knob.x + knob.width - 2]) {
      const ky = knob.y + knob.height - 2;
      expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className, [kx, ky])).toContain('doc-frame');
      expect(await frame.locator('body').evaluate((_, [x, y]) => document.elementFromPoint(x, y)?.className, [kx - frameBox.x, ky - frameBox.y])).toContain('handle end');
    }
  };

  await drag(before, after);
  await expect.poll(() => placed(end.right, end)).toBe(true);
  await expectKnobFree();
  // A press on the selection would drag its text: it's cleared first.
  await frame.locator('body').evaluate(() => document.getSelection()!.removeAllRanges());
  await drag(after, before);
  await expect.poll(() => placed(start.left, start)).toBe(true);

  // Backward over one word, the end's knob is within the button's reach below the start: the button goes
  // below the knob.
  await frame.locator('body').evaluate(() => {
    const p = [...document.querySelectorAll('p')].find((p) => p.textContent!.includes('Redis'))!;
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf('Redis');
      if (i >= 0) return document.getSelection()!.setBaseAndExtent(n, i + 5, n, i);
    }
  });
  // Polled until the button has left where the previous selection put it, over this knob.
  await expect(async () => {
    await expectKnobFree();
    expect(await placed(start.left, start)).toBe(true);
  }).toPass({ timeout: 5000 });
});

test('the Comment button by a selection ending at the right of the doc stays inside the doc area, off a phone’s markers', async ({ page, isMobile }) => {
  await open(page, undefined, ['# Plan', '', 'Wide '.repeat(200), '', ...filler].join('\n'));
  const button = page.getByRole('button', { name: 'Comment', exact: true });
  // Selects, forwards, the last word of the long paragraph's first line.
  await page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => {
    const text = [...document.querySelectorAll('p')].find((p) => p.textContent!.startsWith('Wide'))!.firstChild!;
    const range = document.createRange();
    const word = (i: number) => {
      range.setStart(text, i);
      range.setEnd(text, i + 4);
      return range.getBoundingClientRect().top;
    };
    let i = 0;
    while (word(i + 5) === word(0)) i += 5;
    document.getSelection()!.setBaseAndExtent(text, i, text, i + 4);
  });

  // The area's padding at the right is a phone's room for its markers.
  const areaRight = await page.locator('.doc-area').evaluate((a) => a.getBoundingClientRect().left + a.clientLeft + a.clientWidth - parseFloat(getComputedStyle(a).paddingRight));
  // Starting at the word's right edge, the button would overflow the doc area: it ends at its edge instead,
  // on a desktop with its key's hint beside it, shown on hover, on a phone with Edit options beside it.
  const hint = button.locator('.key-hint');
  if (!isMobile) await button.hover();
  await expect
    .poll(async () => {
      const b = await (isMobile ? page.locator('.comment-button') : hint).boundingBox();
      return b ? Math.abs(b.x + b.width - areaRight) : NaN;
    })
    .toBeLessThan(1);
  if (!isMobile) await expect(hint).toBeVisible();

  // Still one line, as tall as by the paragraph's first word (not wrapped into a circle by the area's edge).
  const atEdge = await button.boundingBox();
  await page.frameLocator('iframe.doc-frame').locator('body').evaluate(() => {
    const text = [...document.querySelectorAll('p')].find((p) => p.textContent!.startsWith('Wide'))!.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 0, text, 4);
  });
  await expect
    .poll(async () => {
      const b = await button.boundingBox();
      // Only once it has moved off the edge to the first word's.
      return b && atEdge && b.x < atEdge.x - 50 ? [b.height, b.width] : NaN;
    })
    .toEqual([atEdge!.height, atEdge!.width]);
});

test('the list of all threads opens a thread at its passage', async ({ page, isMobile }) => {
  const review = await open(page);
  const listening = background('wait', review);
  await expect(page.locator('.review-header')).toContainText('Agent listening');

  await select(page, 'expires', isMobile);
  await comment(page, 'expires', 'How long exactly?', isMobile);
  await listening.stop().catch(() => {});

  await page.evaluate(() => window.scrollTo(0, 0));
  await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
  const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
  await expect(list.getByRole('tab', { name: 'Open (1)' })).toHaveAttribute('aria-selected', 'true');
  const item = list.getByRole('button', { name: /expires/ });
  await expect(item).toContainText('How long exactly?');
  await expectTaken(item);
  await press(item, isMobile);

  // Once the frame says where the passage is.
  await expect
    .poll(async () => {
      const passage = await wordAt(page, 'expires');
      return passage.top >= 0 && passage.y < page.viewportSize()!.height / 2;
    })
    .toBe(true);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “expires”' });
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();
});

test('clicking or tapping highlighted text opens its thread, in the rendered doc and in its source', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);

  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
  const openList = () => press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
  const pressWord = async (word: string) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    const { holder, position } = await wordIn(page, word);
    await pressOverFrame(holder, isMobile, position);
  };

  // Once the instance has the thread: while it's being sent there's none to open.
  await openList();
  await expect(list.getByRole('button', { name: /Redis/ })).toContainText('Not picked up yet');
  if (isMobile) await press(list.getByRole('button', { name: 'Close' }), isMobile);
  await pressWord('Redis');
  await expect(list).toBeHidden();
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();
  // On a desktop the cursor is in the reply box; on a phone the keyboard would open over the sheet.
  if (isMobile) await expect(thread.getByRole('textbox', { name: 'Reply' })).not.toBeFocused();
  else await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeFocused();

  if (isMobile) await press(thread.getByRole('button', { name: 'Close' }), isMobile);
  else await openList();
  await showAs(page, 'Source', isMobile);
  await expect(page.frameLocator('iframe.doc-frame').locator('.source-line').first()).toHaveText('# Plan');
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeHidden();
  await pressWord('Redis');
  await expect(list).toBeHidden();
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toBeVisible();
});

test('on a desktop, a click on the highlight of a thread with an unseen reply opens it ready to type a reply', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone keeps the keyboard closed');
  const review = await open(page);
  await select(page, 'Redis', false);
  await comment(page, 'Redis', 'Why Redis?', false);
  await expect.poll(() => shit('threads', review)).toContain('Why Redis?');
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  await shit('reply', review, id, 'Speed.');
  const card = page.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(card.getByText('New')).toBeVisible();

  const { holder, position } = await wordIn(page, 'Redis');
  await holder.click({ position });
  await expect(card).toHaveClass(/active/);
  await page.keyboard.type('Thanks.');
  await expect(card.getByRole('textbox', { name: 'Reply' })).toHaveText('Thanks.');
});

test('on a desktop, a click on the highlight of a thread collapsed into a circle opens it ready to type a reply', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone shows every thread as a marker');
  // With motion, as the card grows back from its circle.
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
  const review = await open(page, undefined, ['# Plan', '', 'We weigh Alpha, Beta, Gamma, Delta and Epsilon for the cache.', '', ...filler].join('\n'));
  for (const word of words) {
    await select(page, word, false);
    await comment(page, word, `About ${word}`, false);
  }
  // Once the instance has them all, the column stays as it is.
  await expect.poll(async () => (await shit('threads', review)).match(/Thread \d+ \(/g)?.length).toBe(5);
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  await expect(column.locator('.column-box', { hasText: 'Sending…' })).toHaveCount(0);
  await expect(column.locator('.marker')).not.toHaveCount(0);
  const folded = await column.locator('.column-box.folded article').first().getAttribute('aria-label');
  const word = folded!.match(/“(.+)”/)![1];

  const { holder, position } = await wordIn(page, word);
  await holder.click({ position });
  const card = page.getByRole('article', { name: `Thread on “${word}”` });
  await expect(card).toHaveClass(/active/);
  await page.keyboard.type('Thanks.');
  await expect(card.getByRole('textbox', { name: 'Reply' })).toHaveText('Thanks.');
});

test('a thread on a row hidden under a table’s height limit opens with its passage in view, from the list and from its marker', async ({ page, isMobile }) => {
  const rows = Array.from({ length: 30 }, (_, i) => `| row ${i + 1} | ${i === 27 ? 'the outlier' : `note ${i + 1}`} |`);
  await open(page, undefined, ['# Plan', '', ...filler, '| Name | Note |', '|---|---|', ...rows, '', ...filler].join('\n'));
  const view = page.frameLocator('iframe.doc-frame').locator('.table-view');
  await view.evaluate((v) => v.scrollTo(0, v.scrollHeight));
  await select(page, 'outlier', isMobile);
  await comment(page, 'outlier', 'Why this one?', isMobile);

  // Within its table's box, near the top of the screen.
  const shown = async () => {
    const [word, box] = [await wordAt(page, 'outlier'), (await view.boundingBox())!];
    return word.y > box.y && word.y < box.y + box.height && word.top >= 0 && word.y < page.viewportSize()!.height / 2;
  };
  const hide = async () => {
    await view.evaluate((v) => v.scrollTo(0, 0));
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await shown()).toBe(false);
  };

  await hide();
  await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
  const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
  const item = list.getByRole('button', { name: /outlier/ });
  await expectTaken(item);
  await press(item, isMobile);
  await expect.poll(shown).toBe(true);

  if (!isMobile) return;
  // The same thread again, from its marker, which is on the box's edge while the passage is scrolled out of it.
  await press(page.getByRole('dialog', { name: 'Thread' }).getByRole('button', { name: 'Close' }), isMobile);
  await hide();
  await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  await expect(page.getByRole('dialog', { name: 'Thread' })).toBeVisible();
  await expect.poll(shown).toBe(true);
});

test('what the owner is typing in a thread stays while an older version is shown', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'expires', isMobile);
  await comment(page, 'expires', 'How long exactly?', isMobile);
  writeFileSync(path.join(work, 'plan.md'), spec.replace('for speed', 'for speed and simplicity'));
  await expect(versionChip(page)).toHaveClass(/\bnew\b/);

  await page.evaluate(() => window.scrollTo(0, 0));
  await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
  const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
  const item = list.getByRole('button', { name: /expires/ });
  await expectTaken(item);
  await press(item, isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “expires”' });
  await thread.getByRole('textbox', { name: 'Reply' }).fill('Still unsure.');

  await fromChip(page, 'All versions', isMobile);
  await press(page.getByRole(isMobile ? 'dialog' : 'complementary', { name: 'Versions' }).getByRole('button', { name: /^v1/ }), isMobile);
  const version = page.getByRole('region', { name: 'Version' });
  await expect(version).toContainText(/^v1, recorded/);
  await expect(thread).toBeHidden();
  await press(version.getByRole('button', { name: 'Back to latest' }), isMobile);
  // On a desktop the versions stay in the column's place until closed.
  if (!isMobile) await page.keyboard.press('Escape');
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toHaveText('Still unsure.');
});

// Two threads near enough to show together beside the doc, with room between their cards, and the doc going
// on below them. Returns their cards, once the instance has their comments.
async function twoThreads(page: Page) {
  await open(page, undefined, ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler.slice(0, 8), 'The cache expires after an hour.', '', ...filler].join('\n'));
  const cards = [];
  for (const word of ['Redis', 'expires']) {
    await select(page, word, false);
    await comment(page, word, `About ${word}?`, false);
    const card = page.getByRole('article', { name: `Thread on “${word}”` });
    await expect(card.getByText('Not picked up yet')).toBeVisible();
    cards.push(card);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  return cards as [Locator, Locator];
}

// Opens the thread from its card, and expects it open.
async function openCard(card: Locator) {
  await card.click();
  await expect(card).toHaveClass(/\bactive\b/);
}

const closed = (card: Locator) => expect(card).not.toHaveClass(/\bactive\b/);

// The card's box once the column has stacked its cards, an open one grown, without overlap, and ended their
// moves to their places.
async function settled(card: Locator) {
  const page = card.page();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const cards = [...document.querySelectorAll('.column-box:not(.folded) > article')].map((c) => c.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        return cards.every((c, i) => i === 0 || cards[i - 1].bottom <= c.top);
      }),
    )
    .toBe(true);
  await page.evaluate(() => document.querySelectorAll('.column-box').forEach((b) => b.getAnimations().forEach((a) => a.finish())));
  return (await card.boundingBox())!;
}

// A point of area, in the window, where a click lands on none of the page's controls, cards or circles, nor
// the doc's frame.
async function emptySpot(page: Page, area: Locator) {
  const box = (await area.boundingBox())!;
  const spot = await page.evaluate(({ x, y, width, height }) => {
    const top = Math.max(y, 0);
    const bottom = Math.min(y + height, window.innerHeight);
    for (let j = 1; j < 8; j++) {
      for (let i = 1; i < 16; i++) {
        const [px, py] = [x + (width * i) / 16, top + ((bottom - top) * j) / 8];
        const el = document.elementFromPoint(px, py);
        if (el && !el.closest('button, a[href], input, select, textarea, label, [role], article, .circle-preview, iframe')) return { x: px, y: py };
      }
    }
    return undefined;
  }, box);
  expect(spot).toBeDefined();
  return spot!;
}

test('on a desktop, the open card’s Close comes first in its last row, and Close or Escape closes it, keeping the reply typed and leaving the focus on it', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s sheet has its own Close');
  const [card] = await twoThreads(page);
  const reply = card.getByRole('textbox', { name: 'Reply' });

  await openCard(card);
  await expect(card.locator('.actions').getByRole('button')).toHaveText(['Close', 'Resolve', 'Reply']);
  await reply.fill('Still thinking.');
  await card.getByRole('button', { name: 'Close' }).click();
  await closed(card);
  await expect(reply).toBeHidden();
  await expect(card).toBeFocused();
  await openCard(card);
  await expect(reply).toHaveText('Still thinking.');

  // Escape from the reply box.
  await reply.focus();
  await page.keyboard.press('Escape');
  await closed(card);
  await expect(card).toBeFocused();

  // Escape in the doc, whose frame keeps its keys from the page.
  await openCard(card);
  await page.locator('iframe.doc-frame').focus();
  await expect(page.locator('iframe.doc-frame')).toBeFocused();
  await page.keyboard.press('Escape');
  await closed(card);
  await expect(card).toBeFocused();

  // A resolved card has it before Reopen.
  await openCard(card);
  await card.getByRole('button', { name: 'Resolve' }).click();
  await expect(card).toBeHidden();
  await page.getByRole('button', { name: /^Threads/ }).click();
  const list = page.getByRole('complementary', { name: 'All threads' });
  await list.getByRole('tab', { name: 'Resolved (1)' }).click();
  await list.getByRole('button', { name: /Redis/ }).click();
  await expect(card.locator('.resolved-by').getByRole('button')).toHaveText(['Close', 'Reopen']);
  await card.getByRole('button', { name: 'Close' }).click();
  // Seen and resolved, it leaves the column.
  await expect(card).toBeHidden();
});

test('on a desktop, a plain click on the column’s empty space, between cards, on the review bar’s empty space, the page’s margin or the doc closes the open card', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s sheet closes with its Close, Back or sliding');
  const [card, below] = await twoThreads(page);
  // Where the cards are with the first one open, which makes it taller.
  const boxes = async () => [await settled(card), await settled(below)];
  const clicks: [string, () => Promise<void>][] = [
    [
      'between the cards',
      async () => {
        const [a, b] = await boxes();
        expect(b.y - (a.y + a.height)).toBeGreaterThan(8);
        await page.mouse.click(a.x + a.width / 2, (a.y + a.height + b.y) / 2);
      },
    ],
    [
      'below the cards',
      async () => {
        const [, b] = await boxes();
        await page.mouse.click(b.x + b.width / 2, b.y + b.height + 40);
      },
    ],
    [
      'the review bar',
      async () => {
        const at = await emptySpot(page, page.getByRole('banner'));
        await page.mouse.click(at.x, at.y);
      },
    ],
    [
      'the page’s margin',
      async () => {
        const doc = (await page.locator('.doc-area').boundingBox())!;
        expect(doc.x).toBeGreaterThan(16);
        await page.mouse.click(doc.x / 2, page.viewportSize()!.height / 2);
      },
    ],
    ['the doc', () => page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 3.', { exact: true }).first().click()],
  ];
  for (const [where, click] of clicks) {
    await openCard(card);
    await click();
    await test.step(where, () => closed(card));
  }
});

test('on a desktop, a click on a control outside the open card, on empty space to close a menu, or ending a selection made in another card leaves the card open; one on another card opens that thread', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s sheet closes with its Close, Back or sliding');
  const [card, other] = await twoThreads(page);
  await openCard(card);
  // Empty space in the column, below the other card once the column has laid the cards out.
  const belowOther = async () => {
    const box = await settled(other);
    return { x: box.x + box.width / 2, y: box.y + box.height + 40 };
  };

  // A selection in the other card's comment, let go of over the column's empty space.
  const text = other.getByText('About expires?');
  const end = await belowOther();
  const from = (await text.boundingBox())!;
  await page.mouse.move(from.x + 1, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
  const selection = () => page.evaluate(() => document.getSelection()?.toString());
  expect(await selection()).not.toBe('');
  await expect(card).toHaveClass(/\bactive\b/);
  await closed(other);
  // A click that lets go of it lets go of only that.
  await page.mouse.click(end.x, end.y);
  expect(await selection()).toBe('');
  await expect(card).toHaveClass(/\bactive\b/);

  await showAs(page, 'Source', false);
  await showAs(page, 'Rendered', false);
  await expect(card).toHaveClass(/\bactive\b/);

  // The review bar folds the text size into ⋯.
  const more = await openMore(page, false);
  await more.locator('label', { has: page.getByRole('radio', { name: 'Larger' }) }).click();
  await expect(more.getByRole('radio', { name: 'Larger' })).toBeChecked();
  await expect(card).toHaveClass(/\bactive\b/);
  // A click that closes ⋯ closes only that: below the cards, clear of its panel over the column's top.
  const spot = await belowOther();
  await page.mouse.click(spot.x, spot.y);
  await expect(more).toBeHidden();
  await expect(card).toHaveClass(/\bactive\b/);

  await other.click();
  await expect(other).toHaveClass(/\bactive\b/);
  await closed(card);
});

test('on a desktop, Escape first hides a circle’s panel or closes the versions, then closes the open card, and nothing under the versions or the list closes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone has no hover, and its sheets close with their own Close');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const words = ['Alpha', 'Beta', 'Gamma', 'Delta'];
  const doc = ['# Plan', '', 'We keep sessions in Redis for speed.', '', ...filler.slice(0, 8), `We weigh ${words.join(', ')} for the cache.`, '', ...filler].join('\n');
  await open(page, undefined, doc);
  for (const word of ['Redis', ...words]) {
    await select(page, word, false);
    await comment(page, word, `About ${word}`, false);
  }
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  const card = column.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(card.getByText('Not picked up yet')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await openCard(card);

  const circle = column.locator('.marker').first();
  const panel = column.getByRole('group', { name: /^Its/ });
  await circle.hover();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(card).toHaveClass(/\bactive\b/);
  await page.keyboard.press('Escape');
  await closed(card);

  // A card opened from a circle goes back into it, and the focus with it.
  await page.mouse.move(0, 0);
  await circle.hover();
  const entry = panel.getByRole('button').first();
  const text = (await entry.textContent())!;
  const word = words.find((w) => text.startsWith(`About ${w}`))!;
  await entry.click();
  const fromCircle = column.getByRole('article', { name: `Thread on “${word}”` });
  await expect(fromCircle).toHaveClass(/\bactive\b/);
  const key = (await fromCircle.getAttribute('data-thread'))!;
  await page.mouse.move(0, 0);
  await expect(panel).toBeHidden();
  await page.keyboard.press('Escape');
  // Folded into its circle, out of the accessibility tree.
  await closed(column.locator(`article[data-thread="${key}"]`));
  await expect(column.locator(`.circle-preview[data-threads~="${key}"] .marker`)).toBeFocused();

  writeFileSync(path.join(work, 'plan.md'), doc.replace('for speed', 'for speed and simplicity'));
  await expect(versionChip(page)).toHaveClass(/\bnew\b/);
  const frame = page.frameLocator('iframe.doc-frame');
  for (const over of ['versions', 'list'] as const) {
    await openCard(card);
    if (over === 'versions') await fromChip(page, 'All versions', false);
    else await page.getByRole('button', { name: /^Threads/ }).click();
    const cover = page.getByRole('complementary', { name: over === 'versions' ? 'Versions' : 'All threads' });
    await expect(cover).toBeVisible();
    const at = await emptySpot(page, cover);
    await page.mouse.click(at.x, at.y);
    await frame.getByText('Filler paragraph 3.', { exact: true }).first().click();
    await expect(cover).toBeVisible();
    // The first Escape takes back what covers the card.
    await page.keyboard.press('Escape');
    await expect(cover).toBeHidden();
    await test.step(`under the ${over}`, () => expect(card).toHaveClass(/\bactive\b/));
  }
});

test('on a desktop, a card Escape closed keeps the focus when it collapses into a circle later', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone’s sheet closes with its Close, Back or sliding');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const review = await open(page);
  await select(page, 'Redis', false);
  await comment(page, 'Redis', 'Why Redis?', false);
  const column = page.getByRole('complementary', { name: 'Threads beside the doc' });
  const card = column.getByRole('article', { name: 'Thread on “Redis”' });
  await expect(card.getByText('Not picked up yet')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await openCard(card);
  await page.keyboard.press('Escape');
  await closed(card);
  await expect(card).toBeFocused();
  const key = (await card.getAttribute('data-thread'))!;

  // The agent's threads on the words before it crowd its line, and its card, the farthest off, collapses.
  for (const word of ['We', 'keep', 'sessions']) await shit('comment', review, word, `About ${word}`);
  await expect(column.locator(`.circle-preview[data-threads~="${key}"] .marker`)).toBeFocused();
});


test('a reply and a new comment being written are kept as drafts through a reload', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'expires', isMobile);
  await comment(page, 'expires', 'How long exactly?', isMobile);
  const openFromList = async (name: RegExp) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await press(page.getByRole('button', { name: /^Threads \(/ }), isMobile);
    const list = isMobile ? page.getByRole('dialog', { name: 'All threads' }) : page.getByRole('complementary', { name: 'All threads' });
    const item = list.getByRole('button', { name });
    await expectTaken(item);
    await press(item, isMobile);
  };
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “expires”' });
  // Redis is selected only once the page has scrolled to this thread's passage: select scrolls by where it
  // found the word, and a scroll still going on carries the word, and Comment with it, under the header.
  await openThread(page, () => openFromList(/expires/));
  await scrolledTo(page, thread);
  await thread.getByRole('textbox', { name: 'Reply' }).fill('Half a reply');
  if (isMobile) await press(thread.getByRole('button', { name: 'Close' }), isMobile);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  await composer.getByRole('textbox', { name: 'Comment' }).fill('Half a comment');

  // At once, before a pause in typing saved them: the page saves them as it goes.
  await page.reload();
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Plan' })).toBeVisible();
  await openFromList(/Half a comment/);
  await expect(composer.getByRole('textbox', { name: 'Comment' })).toHaveText('Half a comment');
  await expect(composer.locator('.quote')).toHaveText('Redis');
  if (isMobile) await press(page.getByRole('dialog', { name: 'New comment' }).getByRole('button', { name: 'Close' }), isMobile);
  await openFromList(/Your reply is a draft/);
  await expect(thread.getByRole('textbox', { name: 'Reply' })).toHaveText('Half a reply');
});

test('on a desktop, a selection made while a new comment is written gets Comment, by the button or the shortcut, and the one being written stays a draft', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'a phone’s new comment sheet gets no Comment for the doc’s selection');
  await open(page);
  const commentButton = page.locator('.doc-area').getByRole('button', { name: 'Comment', exact: true });
  const composer = page.getByRole('form', { name: 'New comment' });
  const box = composer.getByRole('textbox', { name: 'Comment' });
  await select(page, 'Redis', false);
  await pressOverFrame(commentButton, false);
  await box.fill('Why Redis?');

  await select(page, 'expires', false);
  await expect(commentButton).toBeVisible();
  const speed = await wordIn(page, 'speed');
  await speed.holder.click({ position: speed.position });
  await expect(commentButton).toBeHidden();
  await expect(composer.locator('.quote')).toHaveText('Redis');
  await expect(box).toHaveText('Why Redis?');

  await select(page, 'expires', false);
  await pressOverFrame(commentButton, false);
  await expect(composer.locator('.quote')).toHaveText('expires');
  await expect(box).toHaveText('');
  await expect(box).toBeFocused();
  await box.fill('Exactly when?');

  await select(page, 'hour', false);
  await expect(commentButton).toBeVisible();
  await page.keyboard.press('Control+Alt+KeyM');
  await expect(composer.locator('.quote')).toHaveText('hour');
  await expect(box).toBeFocused();
  // Left empty, it's dropped.
  await select(page, 'cache', false);
  await pressOverFrame(commentButton, false);
  await expect(composer.locator('.quote')).toHaveText('cache');

  for (const [quote, text] of [
    ['Redis', 'Why Redis?'],
    ['expires', 'Exactly when?'],
  ]) {
    const card = page.getByRole('article', { name: `New comment on “${quote}”` });
    await expect(card).toContainText(text);
    await expect(card.locator('.draft-line')).toContainText('Your comment is a draft');
  }
  await expect(page.getByRole('article', { name: 'New comment on “hour”' })).toHaveCount(0);
  await page.getByRole('article', { name: 'New comment on “Redis”' }).click();
  await expect(composer.locator('.quote')).toHaveText('Redis');
  await expect(box).toHaveText('Why Redis?');
});

test('on a phone, a selection in the doc gets no Comment under an open new comment’s sheet until it minimizes it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a desktop comments on a selection made while a new comment is written');
  await open(page);
  const commentButton = page.locator('.doc-area').getByRole('button', { name: 'Comment', exact: true });
  const sheet = page.getByRole('dialog', { name: 'New comment' });
  await select(page, 'Redis', true);
  await pressOverFrame(commentButton, true);
  await sheet.getByRole('textbox', { name: 'Comment' }).fill('Why Redis?');

  await select(page, 'expires', true);
  await expect(sheet).toHaveClass(/minimized/);
  await expect(commentButton).toBeVisible();
  // The selection is there all along: the sheet open again covers it.
  await press(sheet.getByRole('button', { name: 'Expand' }), true);
  await expect(commentButton).toBeHidden();
});

test('Previous and Next on a phone, j and k on a desktop, step onto a new comment not sent, its text back in its box, and past it', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'sessions', isMobile);
  await comment(page, 'sessions', 'Where else?', isMobile);
  await select(page, 'expires', isMobile);
  await comment(page, 'expires', 'Exactly when?', isMobile);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  const box = composer.getByRole('textbox', { name: 'Comment' });
  await box.fill('Half a thought');
  if (isMobile) await press(page.getByRole('dialog', { name: 'New comment' }).getByRole('button', { name: 'Close' }), true);
  else await page.keyboard.press('Escape');
  await expect(composer).toBeHidden();

  const thread = page.getByRole('dialog', { name: 'Thread' });
  const next = async (from: Locator) => (isMobile ? press(from.getByRole('button', { name: 'Next' }), true) : page.keyboard.press('j'));
  // On a phone, from the list, as the markers of "sessions" and "Redis" share a line.
  if (isMobile) {
    await press(page.getByRole('button', { name: /^Threads/ }), true);
    await press(page.getByRole('dialog', { name: 'All threads' }).getByRole('button', { name: /sessions/ }), true);
    await expect(thread.locator('.cut-quote')).toHaveText('sessions');
  } else {
    await page.keyboard.press('j');
    await expect(page.getByRole('article', { name: 'Thread on “sessions”' })).toHaveClass(/active/);
  }

  await next(thread);
  await expect(composer.locator('.quote')).toHaveText('Redis');
  await expect(box).toHaveText('Half a thought');
  await expect(box).not.toBeFocused();

  await next(page.getByRole('dialog', { name: 'New comment' }));
  await expect(composer).toBeHidden();
  if (isMobile) await expect(thread.locator('.cut-quote')).toHaveText('expires');
  else await expect(page.getByRole('article', { name: 'Thread on “expires”' })).toHaveClass(/active/);
});

test('on a phone, with a reply being typed and the keyboard open, a new selection gets its Comment and a tap on the doc lets the thread go, the reply kept', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'a desktop’s threads are beside the doc');
  await open(page);
  await select(page, 'Redis', true);
  await comment(page, 'Redis', 'Why Redis?', true);
  const marker = page.getByRole('button', { name: /^Thread,/ });
  const thread = page.getByRole('dialog', { name: 'Thread' });
  const reply = thread.getByRole('textbox', { name: 'Reply' });
  // Chrome on Android shrinks the window under its keyboard (index.html, interactive-widget), and gives it
  // back once the reply box lets go of the focus.
  const full = page.viewportSize()!;
  await page.exposeFunction('keyboardClosed', () => page.setViewportSize(full));
  await page.evaluate(() => document.addEventListener('focusout', () => (window as unknown as { keyboardClosed: () => void }).keyboardClosed()));
  const typeReply = async () => {
    await press(marker, true);
    await pasteOver(reply, 'Half a reply');
    await page.setViewportSize({ width: full.width, height: full.height - 330 });
  };

  await typeReply();
  await select(page, 'sessions', true);
  await expect(thread).toHaveClass(/minimized/);
  // A tap fails on a button something else covers.
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), true);
  const composer = page.getByRole('dialog', { name: 'New comment' });
  await expect(composer.locator('.quote')).toHaveText('sessions');
  await press(page.getByRole('navigation', { name: 'Threads' }).getByRole('button', { name: 'Discard' }), true);

  await typeReply();
  // Into the strip the review bar and the sheet leave above the keyboard, as the owner would scroll it.
  const bar = (await page.getByRole('banner').boundingBox())!;
  await page.evaluate((by) => window.scrollBy({ top: by, behavior: 'instant' }), (await wordAt(page, 'speed')).top - (bar.y + bar.height) - 8);
  const speed = await wordIn(page, 'speed');
  await pressOverFrame(speed.holder, true, speed.position);
  await expect(thread).toBeHidden();
  await press(marker, true);
  await expect(reply).toHaveText('Half a reply');
});

test('a comment the review ended before getting reaches the agent that takes the review up', async ({ page, isMobile }) => {
  // While hold is set, what the page sends the daemon waits, then goes in order.
  let hold = false;
  const held: (() => void)[] = [];
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => (hold ? held.push(() => server.send(m)) : server.send(m)));
  });
  const agent = await McpSession.start(work);
  try {
    const review = await open(page, (name) => agent.share(name));
    await select(page, 'Redis', isMobile);
    hold = true;
    await comment(page, 'Redis', 'Too late?', isMobile);
    await agent.close();
    await expect(page.locator('.review-header')).toContainText('Agent disconnected');
    hold = false;
    for (const send of held.splice(0)) send();

    await expect.poll(() => shit('threads', review)).toContain('Too late?');
    await expect(page.getByRole('region', { name: 'Comments not delivered' })).toBeHidden();
  } finally {
    await agent.close();
  }
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the review page, the Comment button, the composer's send button, the new-reply badge and the toast take the style tokens, ${colorScheme}`, async ({ page, isMobile }) => {
    await page.emulateMedia({ colorScheme });
    const review = await open(page);
    // What a token resolves to on the page, as a computed colour.
    const token = (name: string) =>
      page.evaluate((n) => {
        const probe = document.body.appendChild(document.createElement('i'));
        probe.style.color = `var(--${n})`;
        const c = getComputedStyle(probe).color;
        probe.remove();
        return c;
      }, name);
    const [paper, ink] = [await token('paper'), await token('ink')];
    expect(paper).not.toBe(ink);
    await expect(page.locator('body')).toHaveCSS('background-color', paper);
    await expect(page.locator('body')).toHaveCSS('color', ink);

    await select(page, 'Redis', isMobile);
    // The Comment button by the selection is a marker-yellow sticker in both themes.
    const start = page.getByRole('button', { name: 'Comment', exact: true });
    await expect(start).toHaveCSS('background-color', await token('comment-bg'));
    await expect(start).toHaveCSS('color', await token('comment-ink'));
    await pressOverFrame(start, isMobile);
    const composer = page.getByRole('form', { name: 'New comment' });
    await composer.getByRole('textbox', { name: 'Comment' }).fill('Why Redis?');
    // The composer's, or a phone's bar's, is the Comment button too.
    const send = sheetActions(page, composer, isMobile).getByRole('button', { name: 'Comment', exact: true });
    await expect(send).toHaveCSS('background-color', await token('comment-bg'));
    await expect(send).toHaveCSS('color', await token('comment-ink'));

    // Once sent, a desktop card's status line, icon and words, is yellow with no pill.
    await press(send, isMobile);
    if (isMobile) await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
    const line = page.locator('.status-line', { hasText: 'Not picked up yet' });
    await expect(line).toBeVisible();
    await expect(line).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const status = await token('status');
    if (!isMobile) {
      await expect(line).toHaveCSS('color', status);
      await expect(line.locator('svg')).toHaveCSS('stroke', status);
      await expect(line).toHaveCSS('opacity', '1');
    }

    // A reply to read: a desktop card counts it in a badge of the Comment button's yellow, and marks it with a
    // New pill of the same yellow.
    if (!isMobile) {
      const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
      await shit('reply', review, id, 'Speed.');
      const badge = page.locator('.new-count');
      const pill = page.locator('.new-badge');
      await expect(badge).toHaveText('1');
      await expect(pill).toHaveText('New');
      for (const yellow of [badge, pill]) {
        await expect(yellow).toHaveCSS('background-color', await token('comment-bg'));
        await expect(yellow).toHaveCSS('color', await token('comment-ink'));
      }
    }

    // The agent's toast is the same yellow sticker, its text and × drawn in its ink with nothing of their own.
    if (isMobile) await press(page.getByRole('dialog', { name: 'Thread' }).getByRole('button', { name: 'Close' }), isMobile);
    const toast = await agentToast(page, review, isMobile);
    const commentInk = await token('comment-ink');
    await expect(toast).toHaveCSS('background-color', await token('comment-bg'));
    await expect(toast).toHaveCSS('color', commentInk);
    const action = toast.getByRole('button', { name: 'The agent answered a thread' });
    const dismiss = toast.getByRole('button', { name: 'Dismiss' });
    for (const b of [action, dismiss]) {
      await expect(b).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(b).toHaveCSS('border-style', 'none');
      await expect(b).toHaveCSS('box-shadow', 'none');
      await expect(b).toHaveCSS('color', commentInk);
    }
    await dismiss.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(action).toBeFocused();
    await expect(action).toHaveCSS('outline-color', commentInk);
    await expect(action).toHaveCSS('outline-style', 'solid');
  });
}

test('the agent’s toast holds its × at its right end: a tap on its text opens the thread, a tap on the × dismisses it', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);

  const toast = await agentToast(page, review, isMobile);
  const action = toast.getByRole('button', { name: 'The agent answered a thread' });
  const dismiss = toast.getByRole('button', { name: 'Dismiss' });
  const [shape, text, x] = [(await toast.boundingBox())!, (await action.boundingBox())!, (await dismiss.boundingBox())!];
  // Inside the toast's box, flush with its right end and right after its text, with no gap.
  expect(x.x).toBeGreaterThanOrEqual(shape.x);
  expect(x.y).toBeGreaterThanOrEqual(shape.y);
  expect(x.y + x.height).toBeLessThanOrEqual(shape.y + shape.height + 0.5);
  expect(Math.abs(x.x + x.width - (shape.x + shape.width))).toBeLessThan(0.5);
  expect(Math.abs(text.x + text.width - x.x)).toBeLessThan(0.5);
  expect(Math.abs(text.x - shape.x)).toBeLessThan(0.5);
  await expectTouchTarget(action);
  await expectTouchTarget(dismiss);
  await press(dismiss, isMobile);
  await expect(toast).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Thread' })).toHaveCount(0);

  // The list is still in the column's place on a desktop.
  await shit('reply', review, (await shit('threads', review)).match(/Thread (\d+) \(/)![1], 'More speed.');
  await press(action, isMobile);
  await expect(toast).toHaveCount(0);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.locator('.thread.active');
  await expect(thread).toContainText('Why Redis?');
});

// Sends a comment on Redis from the review page and has the agent reply to it while its card isn't in
// the window, which shows the agent's toast.
async function agentToast(page: Page, review: string, isMobile: boolean) {
  await expect.poll(() => shit('threads', review)).toMatch(/Thread \d+ \(/);
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  // The list takes the column's place on a desktop, so the thread's card isn't in the window; on a phone it never is.
  if (!isMobile) await page.getByRole('button', { name: /^Threads \(/ }).click();
  await shit('reply', review, id, 'Speed.');
  return restingToast(page);
}

// The toast once it has risen into its place, for what measures it there.
async function restingToast(page: Page) {
  const toast = page.locator('.toast');
  await expect(toast).toBeVisible();
  await expect.poll(() => toast.evaluate((el) => el.getAnimations().length)).toBe(0);
  return toast;
}

test('the agent’s toast slides off on a sideways swipe, and is gone', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const toast = await agentToast(page, review, isMobile);

  const action = toast.getByRole('button', { name: 'The agent answered a thread' });
  // Waits until the toast holds still and takes the pointer: a drag started before may miss it.
  await action.hover();
  const box = (await action.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 1.2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(toast).toHaveCount(0);
});

test('the agent’s toast rises in from below the window’s bottom and slides down out of it as it goes; with reduced motion it comes and goes at once', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  // Holds each of the toast's motions at its start, for the test to look at it there and play it on.
  await page.evaluate(() => {
    const held = new WeakSet<Animation>();
    new MutationObserver(() => {
      for (const el of document.querySelectorAll('.toast'))
        for (const a of el.getAnimations())
          if (!held.has(a)) {
            held.add(a);
            a.pause();
          }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
  // The toast's motion, its place against the window's bottom and its opacity, at its start or its end.
  const motion = (at: 'start' | 'end') =>
    page.locator('.toast').evaluate((el, at) => {
      const [a] = el.getAnimations() as CSSAnimation[];
      if (at === 'end') a.finish();
      return { name: a.animationName, below: el.getBoundingClientRect().top >= window.innerHeight - 0.5, opacity: getComputedStyle(el).opacity };
    }, at);

  await expect.poll(() => shit('threads', review)).toMatch(/Thread \d+ \(/);
  const id = (await shit('threads', review)).match(/Thread (\d+) \(/)![1];
  if (!isMobile) await page.getByRole('button', { name: /^Threads \(/ }).click();
  await shit('reply', review, id, 'Speed.');
  await expect.poll(() => page.locator('.toast').evaluate((el) => el.getAnimations().length)).toBe(1);
  expect(await motion('start')).toEqual({ name: 'toast-in', below: true, opacity: '0' });
  await page.locator('.toast').evaluate((el) => el.getAnimations().forEach((a) => a.play()));
  const toast = await restingToast(page);

  // Dismissed, it stays drawn, out of reach, as it slides down, and is gone once it's out of the window.
  await press(toast.getByRole('button', { name: 'Dismiss' }), isMobile);
  await expect(toast).toHaveClass(/going/);
  await expect(toast).toHaveAttribute('aria-hidden', 'true');
  expect(await motion('start')).toEqual({ name: 'toast-out', below: false, opacity: '1' });
  expect(await motion('end')).toEqual({ name: 'toast-out', below: true, opacity: '0' });
  await expect(toast).toHaveCount(0);

  // Dismissed halfway up, it goes from where it got to, down out of the window.
  await shit('reply', review, id, 'Speed, again.');
  await expect.poll(() => page.locator('.toast').evaluate((el) => el.getAnimations().length)).toBe(1);
  const halfway = await toast.evaluate((el) => {
    el.getAnimations()[0].currentTime = 100;
    return { top: el.getBoundingClientRect().top, opacity: getComputedStyle(el).opacity };
  });
  await toast.locator('.toast-dismiss').evaluate((b: HTMLButtonElement) => b.click());
  await expect(toast).toHaveClass(/going/);
  const from = await toast.evaluate((el) => ({ top: el.getBoundingClientRect().top, opacity: getComputedStyle(el).opacity }));
  expect(from.top).toBeCloseTo(halfway.top, 0);
  expect(Number(from.opacity)).toBeCloseTo(Number(halfway.opacity), 2);
  expect(Number(halfway.opacity)).toBeLessThan(1);
  expect(await motion('end')).toEqual({ name: 'toast-out', below: true, opacity: '0' });
  await expect(toast).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await shit('reply', review, id, 'More speed.');
  await expect(toast).toBeVisible();
  expect(await toast.evaluate((el) => el.getAnimations().length)).toBe(0);
  expect(
    await toast.evaluate(async (el) => {
      el.querySelector<HTMLButtonElement>('.toast-dismiss')!.click();
      // Long enough for React to render, well short of a motion's end.
      await new Promise((r) => setTimeout(r, 0));
      return document.querySelectorAll('.toast').length;
    }),
  ).toBe(0);
});

// A text box's height, and whether its text scrolls inside it, with the height of 15 lines of its text.
async function boxOf(field: Locator) {
  return field.evaluate((el: HTMLElement) => {
    const style = getComputedStyle(el);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    return {
      height: el.clientHeight,
      scrolls: el.scrollHeight > el.clientHeight,
      // What overflows can be scrolled with a wheel or a finger, not only clipped.
      scrollable: ['auto', 'scroll'].includes(style.overflowY),
      line: parseFloat(style.lineHeight),
      padding,
    };
  });
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

// Pasted over what a comment box holds, each line of the text is a line of the box, where filling it would
// make each a paragraph.
async function pasteOver(field: Locator, text: string) {
  await field.press('ControlOrMeta+a');
  await field.evaluate((el, t) => {
    const data = new DataTransfer();
    data.setData('text/plain', t);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

test('markdown typed into a new comment turns into what it renders as, and is sent as markdown', async ({ page, isMobile }) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  const box = composer.getByRole('textbox', { name: 'Comment' });
  await expect(box).toBeFocused();
  await expect(box).toHaveAttribute('aria-multiline', 'true');
  const typeLines = async (...typed: string[]) => {
    for (const line of typed) {
      await page.keyboard.type(line);
      await page.keyboard.press('Enter');
    }
  };
  await typeLines('Try **this**:', '```', 'redis-cli ping', '```', '- one', 'two', '');
  await page.keyboard.type('Done');

  await expect(box.locator('strong')).toHaveText('this');
  await expect(box.locator('pre')).toHaveText('redis-cli ping');
  await expect(box.locator('li')).toHaveText(['one', 'two']);
  await press(sheetActions(page, composer, isMobile).getByRole('button', { name: 'Comment', exact: true }), isMobile);

  const sent = ['Try **this**:', '', '```', 'redis-cli ping', '```', '', '- one', '- two', '', 'Done'];
  // The CLI quotes a comment's lines.
  await expect.poll(async () => (await shit('threads', review)).replace(/^> ?/gm, '')).toContain(sent.join('\n'));
  // The card shows it as the box did.
  const card = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  if (isMobile) await press(page.getByRole('button', { name: /^Thread,/ }), true);
  await expect(card.locator('.comment-text strong')).toHaveText('this');
  await expect(card.locator('.comment-text pre')).toHaveText('redis-cli ping');
  await expect(card.locator('.comment-text li')).toHaveText(['one', 'two']);
});

test('markdown typed into a reply around a quote turns into what it renders as, the quote going after the list the caret is in, and is sent as markdown', async ({
  page,
  isMobile,
}) => {
  const review = await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  await press(isMobile ? page.getByRole('button', { name: /^Thread,/ }) : thread, isMobile);
  const first = thread.getByRole('textbox', { name: 'Reply', exact: true });
  await first.focus();
  await page.keyboard.type('Try **this**:');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');

  await thread.getByText('Why Redis?').evaluate((el) => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 'Why '.length);
    range.setEnd(el.firstChild!, 'Why Redis'.length);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  await press(thread.getByRole('button', { name: 'Quote' }), isMobile);
  const under = thread.getByRole('textbox', { name: 'Reply under quote 1' });
  await expect(under).toBeFocused();
  for (const line of ['```', 'redis-cli ping', '```']) {
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }
  await page.keyboard.type('Done');

  await expect(first.locator('strong')).toHaveText('this');
  await expect(first.locator('li')).toHaveText(['one', 'two']);
  await expect(thread.locator('.reply-box blockquote')).toHaveText('Redis');
  await expect(under.locator('pre')).toHaveText('redis-cli ping');
  await press(sheetActions(page, thread, isMobile).getByRole('button', { name: 'Reply' }), isMobile);

  const sent = ['Try **this**:', '', '- one', '- two', '', '> Redis', '', '```', 'redis-cli ping', '```', '', 'Done'];
  // The CLI quotes a comment's lines.
  await expect.poll(async () => (await shit('threads', review)).replace(/^> ?/gm, '')).toContain(sent.join('\n'));
  await expect(thread.locator('.comment-text blockquote')).toHaveText('Redis');
  await expect(thread.locator('.comment-text li')).toHaveText(['one', 'two']);
});

test('a new comment takes Backspace after a conversion back to the marks, and of pasted HTML only what a comment holds', async ({ page, isMobile }) => {
  const asked: string[] = [];
  page.on('request', (r) => asked.push(r.url()));
  await open(page);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const box = page.getByRole('form', { name: 'New comment' }).getByRole('textbox', { name: 'Comment' });
  await expect(box).toBeFocused();
  await page.keyboard.type('a **b**');
  await expect(box.locator('strong')).toHaveText('b');
  await page.keyboard.press('Backspace');
  await expect(box).toHaveText('a **b**');
  await expect(box.locator('strong')).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+a');
  await box.evaluate((el) => {
    const data = new DataTransfer();
    const html =
      '<script>window.pwned = 1</script><style>body { display: none }</style><img src="/nothing.png" onerror="window.pwned = 1">' +
      // As Google Docs writes it, its styles telling what is bold.
      '<b style="font-weight: normal"><p>plain <span style="font-weight: 700; font-style: italic">bold</span> <a href="https://example.com/">link</a></p></b>';
    data.setData('text/html', html);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(box).toHaveText('plain bold link');
  await expect(box.locator('strong')).toHaveText('bold');
  await expect(box.locator('em')).toHaveText('bold');
  await expect(box.locator('a')).toHaveText('link');
  await expect(box.locator('a[href], img[src], script, style')).toHaveCount(0);
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
  expect(asked.filter((url) => url.includes('nothing.png'))).toEqual([]);
});

test('the new-comment box grows with its lines up to 15, then scrolls inside, and a phone’s sheet grows with it', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'Redis', isMobile);
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  const field = composer.getByRole('textbox', { name: 'Comment' });
  const sheetHeight = () => composer.evaluate((el) => el.closest('.sheet')?.getBoundingClientRect().height ?? 0);

  const start = await boxOf(field);
  expect(start.scrolls).toBe(false);
  expect(start.height).toBeCloseTo(3 * start.line + start.padding, 0);
  const startSheet = await sheetHeight();

  await pasteOver(field, lines(6));
  const six = await boxOf(field);
  expect(six.scrolls).toBe(false);
  expect(six.height).toBeCloseTo(6 * six.line + six.padding, 0);
  if (isMobile) expect(await sheetHeight()).toBeGreaterThan(startSheet);

  await pasteOver(field, lines(15));
  expect(await boxOf(field)).toMatchObject({ scrolls: false, height: expect.closeTo(15 * six.line + six.padding, 0) });

  await pasteOver(field, lines(40));
  const long = await boxOf(field);
  expect(long).toMatchObject({ scrolls: true, scrollable: true });
  expect(long.height).toBeCloseTo(15 * long.line + long.padding, 0);
});

test('a reply box stops growing at 15 lines and scrolls inside', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  await press(isMobile ? page.getByRole('button', { name: /^Thread,/ }) : thread, isMobile);
  const field = thread.getByRole('textbox', { name: 'Reply' });
  const start = await boxOf(field);
  expect(start.height).toBeCloseTo(2 * start.line + start.padding, 0);

  await pasteOver(field, lines(6));
  const six = await boxOf(field);
  expect(six.scrolls).toBe(false);
  expect(six.height).toBeCloseTo(6 * six.line + six.padding, 0);

  await pasteOver(field, lines(40));
  const long = await boxOf(field);
  expect(long).toMatchObject({ scrolls: true, scrollable: true });
  expect(long.height).toBeCloseTo(15 * long.line + long.padding, 0);
  // One field alone scrolls by itself, not in the box around it too.
  expect((await boxOf(thread.locator('.reply-box'))).scrolls).toBe(false);
});

test('a reply that quotes stops growing at 15 lines as a whole, its parts together, and scrolls inside', async ({ page, isMobile }) => {
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = isMobile ? page.getByRole('dialog', { name: 'Thread' }) : page.getByRole('article', { name: 'Thread on “Redis”' });
  await press(isMobile ? page.getByRole('button', { name: /^Thread,/ }) : thread, isMobile);
  const field = thread.getByRole('textbox', { name: 'Reply', exact: true });
  await pasteOver(field, lines(10));
  await thread.getByText('Why Redis?').evaluate((el) => {
    const range = document.createRange();
    range.setStart(el.firstChild!, 'Why '.length);
    range.setEnd(el.firstChild!, 'Why Redis'.length);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  await press(thread.getByRole('button', { name: 'Quote' }), isMobile);
  const under = thread.getByRole('textbox', { name: 'Reply under quote 1' });
  // One line tall under its quote until written in.
  const empty = await boxOf(under);
  expect(empty.height).toBeCloseTo(empty.line + empty.padding, 0);
  await pasteOver(under, lines(10));

  const { line, padding } = await boxOf(field);
  const box = await boxOf(thread.locator('.reply-box'));
  expect(box).toMatchObject({ scrolls: true, scrollable: true });
  expect(box.height).toBeCloseTo(15 * line + padding, 0);
});

test('on a desktop, a reply box typed into line by line shows no scrollbar until its 16th line, then one', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The flash was seen on a desktop');
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  const thread = page.getByRole('article', { name: 'Thread on “Redis”' });
  await press(thread, isMobile);
  const field = thread.getByRole('textbox', { name: 'Reply' });
  // Every frame drawn, and every new text before the page has handled it (what a frame drawn before the page
  // catches up would show), records the field if a scrollbar shows in it.
  await field.evaluate((el: HTMLElement) => {
    const scrollbars: string[] = [];
    (window as unknown as { scrollbars: string[] }).scrollbars = scrollbars;
    const lines = () => el.querySelectorAll('br').length + 1;
    const frame = () => {
      if (el.scrollHeight > el.clientHeight) scrollbars.push(`frame at line ${lines()}`);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.addEventListener(
      'input',
      () => {
        if (el.scrollHeight > el.clientHeight) scrollbars.push(`input at line ${lines()}`);
      },
      true,
    );
  });
  const scrollbars = () => page.evaluate(() => (window as unknown as { scrollbars: string[] }).scrollbars);
  const twoFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  // Lines of one paragraph, as Enter would add paragraphs, which a margin parts.
  const typeLines = async (n: number) => {
    for (let i = 1; i <= n; i++) {
      if (i > 1) await page.keyboard.press('Shift+Enter');
      await page.keyboard.type(`line ${i}`);
      await twoFrames();
    }
  };

  await field.focus();
  await typeLines(15);
  expect(await scrollbars()).toEqual([]);

  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('line 16');
  await twoFrames();
  expect(await boxOf(field)).toMatchObject({ scrolls: true, scrollable: true });

  // Cut back under 15 lines, it grows without a scrollbar again.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await twoFrames();
  await page.evaluate(() => ((window as unknown as { scrollbars: string[] }).scrollbars.length = 0));
  await typeLines(5);
  expect(await scrollbars()).toEqual([]);
});

test('a reply box whose lines wrap past 15 once its box narrows scrolls inside', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a phone’s sheet is as wide as the window');
  await open(page);
  await select(page, 'Redis', isMobile);
  await comment(page, 'Redis', 'Why Redis?', isMobile);
  await press(page.getByRole('button', { name: /^Thread,/ }), isMobile);
  const field = page.getByRole('dialog', { name: 'Thread' }).getByRole('textbox', { name: 'Reply' });
  await pasteOver(field, Array.from({ length: 15 }, (_, i) => `line ${i + 1} of a reply`).join('\n'));
  expect(await boxOf(field)).toMatchObject({ scrolls: false });

  await page.setViewportSize({ width: 160, height: page.viewportSize()!.height });
  await expect.poll(() => boxOf(field)).toMatchObject({ scrolls: true, scrollable: true });
});

test('a thread link and a comment link in the agent’s reply open their thread at its passage, and the owner’s link to another review’s thread says it isn’t in this one', async ({
  page,
  isMobile,
}) => {
  const review = await open(page);
  const threadOf = (printed: string) => printed.match(/^Thread (\d+) on line/m)![1];
  const redis = threadOf(await shit('comment', review, 'Redis', 'Why Redis?'));
  const expires = threadOf(await shit('comment', review, 'expires', 'An hour?'));
  const answer = await agentReply(review, expires, 'A day keeps too many.');
  await shit('reply', review, redis, `See [the expiry](shit:thread/${expires}) and [my answer](shit:comment/${answer}).`);
  writeFileSync(path.join(work, 'other.md'), '# Other\n\nElsewhere entirely.\n');
  const other = await share(work, 'other.md');
  const elsewhere = threadOf(await shit('comment', other, 'Elsewhere', 'Not here.'));

  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const thread = (quote: string) => (isMobile ? sheet : page.getByRole('article', { name: `Thread on “${quote}”` }));
  if (isMobile) {
    const markers = page.getByRole('button', { name: /^Thread,/ });
    await expect(markers).toHaveCount(2);
    await openThread(page, () => press(markers.first(), true));
  } else {
    await expect(thread('Redis')).toContainText('the expiry');
    await openThread(page, () => thread('Redis').getByText('Why Redis?').click());
  }
  // The expires thread open, its passage in view: on a phone above its sheet, on a desktop level with its card.
  const openedAtExpires = async () => {
    await expect(thread('expires')).toContainText('A day keeps too many.');
    if (!isMobile) {
      await expect(thread('expires')).toHaveClass(/active/);
      await expectLevel(page, thread('expires'), 'expires');
    }
    await expect
      .poll(async () => {
        const top = (await wordAt(page, 'expires')).top;
        const bottom = isMobile ? (await sheet.boundingBox())!.y : page.viewportSize()!.height;
        return top >= 0 && top < bottom;
      })
      .toBe(true);
  };
  const backToRedis = async () => {
    if (isMobile) await press(sheet.getByRole('button', { name: 'Previous' }), true);
    else await thread('Redis').getByText('Why Redis?').click();
    await expect(thread('Redis')).toContainText('Why Redis?');
    if (!isMobile) await expect(thread('Redis')).toHaveClass(/active/);
    await scrolledTo(page, thread('Redis'));
  };

  const toThread = thread('Redis').getByRole('link', { name: 'the expiry' });
  await expect(toThread).toHaveAttribute('href', `?thread=${expires}`);
  await press(toThread, isMobile);
  await openedAtExpires();
  await expect.poll(() => new URL(page.url()).search).toBe(`?thread=${expires}`);

  await backToRedis();
  const toComment = thread('Redis').getByRole('link', { name: 'my answer' });
  await expect(toComment).toHaveAttribute('href', `?comment=${answer}`);
  await press(toComment, isMobile);
  await openedAtExpires();

  await backToRedis();
  // Typed, as the box makes a link of its markdown as its ) is typed.
  await thread('Redis').getByRole('textbox', { name: 'Reply' }).pressSequentially(`Unlike [that one](shit:thread/${elsewhere}).`);
  await press(sheetActions(page, thread('Redis'), isMobile).getByRole('button', { name: 'Reply' }), isMobile);
  await press(thread('Redis').locator('a', { hasText: 'that one' }), isMobile);
  await expect(page.getByRole('status', { name: 'Not in this review' }).locator('.notice-text')).toHaveText(`Thread ${elsewhere} isn't in this review`);
  await expect(thread('Redis')).toContainText('Why Redis?');
});

test('a link to a comment opens its thread at that comment, unfolded, in view and glowing, from another thread, from its own and from the review link’s ?comment', async ({
  page,
  isMobile,
}) => {
  // The comments whose glow started, by key, recorded as it starts: it lasts a second. Again on each load.
  await page.addInitScript(() => {
    const w = window as unknown as { glowed: string[] };
    w.glowed = [];
    new MutationObserver((ms) => {
      for (const m of ms) if (m.target instanceof HTMLElement && m.target.matches('li.comment.glow')) w.glowed.push(m.target.dataset.key!);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  const review = await open(page);
  const threadOf = (printed: string) => printed.match(/^Thread (\d+) on line/m)![1];
  // A question taller than a phone's sheet, so the answer under it is below the sheet's fold; with two replies
  // after it, the answer is folded in a desktop's open card once seen.
  const expires = threadOf(await shit('comment', review, 'expires', longText('the question')));
  const answer = await agentReply(review, expires, 'The answer.');
  await agentReply(review, expires, 'A later word.');
  await agentReply(review, expires, `As [I said](shit:comment/${answer}).`);
  const redis = threadOf(await shit('comment', review, 'Redis', 'Why Redis?'));
  await shit('reply', review, redis, `See [my answer](shit:comment/${answer}).`);

  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const thread = (quote: string) => (isMobile ? sheet : page.getByRole('article', { name: `Thread on “${quote}”` }));
  const markers = page.getByRole('button', { name: /^Thread,/ });
  const openCard = (quote: string, marker: number) =>
    openThread(page, () => (isMobile ? press(markers.nth(marker), true) : thread(quote).locator('li.comment').first().click()));
  const close = async () => {
    if (isMobile) await press(sheet.getByRole('button', { name: 'Close' }), true);
    else await page.frameLocator('iframe.doc-frame').getByText('Filler paragraph 0.', { exact: true }).first().click();
  };
  const glowed = () => page.evaluate(() => (window as unknown as { glowed: string[] }).glowed);
  const forgetGlows = () => page.evaluate(() => ((window as unknown as { glowed: string[] }).glowed = []));
  const theAnswer = thread('expires').locator(`li.comment[data-key="c${answer}"]`);
  // The expires thread open at the answer: shown in its card, none of what's after it folded, in the window,
  // or in the sheet's content under its header, and glowing.
  const atTheAnswer = async () => {
    await expect(theAnswer).toContainText('The answer.');
    if (isMobile) {
      await expect
        .poll(async () => {
          const [header, box, r] = await Promise.all([sheet.locator('.sheet-header').boundingBox(), sheet.boundingBox(), theAnswer.boundingBox()]);
          return !!(header && box && r) && r.y >= header.y + header.height - 1 && r.y + r.height <= box.y + box.height;
        })
        .toBe(true);
    } else {
      await expect(thread('expires')).toHaveClass(/\bactive\b/);
      await expect(thread('expires').getByRole('button', { name: /other repl/ })).toHaveCount(0);
      await expect(theAnswer).toBeInViewport();
    }
    await expect.poll(glowed).toContain(`c${answer}`);
  };

  // Opened once and closed, so its replies are seen: the answer folds on a desktop, and a phone's sheet opens at its top.
  // The reply in Redis came last, so once it shows the others do.
  await (isMobile ? expect(page.getByRole('button', { name: /^Thread, 2 messages/ })).toHaveCount(1) : expect(thread('Redis')).toContainText('See my answer.'));
  await openCard('expires', 1);
  await close();
  await openCard('expires', 1);
  if (!isMobile) await expect(thread('expires').getByRole('button', { name: '1 other reply' })).toBeVisible();
  await expect(thread('expires')).toContainText('As I said.');

  // A link to a comment of the open thread itself.
  await forgetGlows();
  await press(thread('expires').getByRole('link', { name: 'I said' }), isMobile);
  await atTheAnswer();

  // From another thread.
  await close();
  await openCard('Redis', 0);
  const link = thread('Redis').getByRole('link', { name: 'my answer' });
  await expect(link).toHaveAttribute('href', `?comment=${answer}`);
  await forgetGlows();
  await press(link, isMobile);
  await atTheAnswer();
  await expect.poll(() => new URL(page.url()).search).toBe(`?comment=${answer}`);

  // From the review link a new tab opens.
  const reviewLink = new URL(page.url());
  reviewLink.search = `?comment=${answer}`;
  await page.goto(reviewLink.href);
  await atTheAnswer();
  await expect.poll(() => new URL(page.url()).search).toBe(`?comment=${answer}`);
});

// The threads an agent opens on the doc's words, and what the page shows of them: each one's first comment
// in its card, or in a phone's sheet.
async function historyPage(page: Page, isMobile: boolean) {
  const review = await open(page);
  const threadOf = (printed: string) => printed.match(/^Thread (\d+) on line/m)![1];
  const plan = threadOf(await shit('comment', review, 'Plan', 'Which plan?'));
  const redis = threadOf(await shit('comment', review, 'Redis', 'Why Redis?'));
  const expires = threadOf(await shit('comment', review, 'expires', 'An hour?'));
  await shit('reply', review, redis, `See [the expiry](shit:thread/${expires}).`);

  const threads = { plan: { id: plan, word: 'Plan', says: 'Which plan?' }, redis: { id: redis, word: 'Redis', says: 'Why Redis?' }, expires: { id: expires, word: 'expires', says: 'An hour?' } };
  const sheet = page.getByRole('dialog', { name: 'Thread' });
  const card = (word: string) => page.getByRole('article', { name: `Thread on “${word}”` });
  const markers = page.getByRole('button', { name: /^Thread,/ });
  await expect(isMobile ? markers : card('Redis')).not.toHaveCount(0);

  return {
    threads,
    sheet,
    card,
    // As a click on its card, or a tap on its marker, the nth in the doc's order, opens it.
    openThreadAt: (word: string, nth: number) => openThread(page, () => (isMobile ? press(markers.nth(nth), true) : card(word).locator('li.comment').first().click())),
    // The page at t open, its passage in view and its URL naming it, or with none open.
    async at(t: (typeof threads)[keyof typeof threads] | undefined) {
      await expect.poll(() => new URL(page.url()).search).toBe(t ? `?thread=${t.id}` : '');
      if (!t) {
        await expect(isMobile ? sheet : page.locator('article.thread.active')).toHaveCount(0);
        return;
      }
      if (isMobile) await expect(sheet).toContainText(t.says);
      else await expect(card(t.word)).toHaveClass(/\bactive\b/);
      await expect
        .poll(async () => {
          const top = (await wordAt(page, t.word)).top;
          const bottom = isMobile ? (await sheet.boundingBox())!.y : page.viewportSize()!.height;
          return top >= 0 && top < bottom;
        })
        .toBe(true);
    },
  };
}

test('Back and Forward go through a thread and the one a link in it opens, and a reload opens the open one again', async ({ page, isMobile }) => {
  const { threads, sheet, card, openThreadAt, at } = await historyPage(page, isMobile);
  await openThreadAt('Redis', 1);
  await at(threads.redis);
  await press((isMobile ? sheet : card('Redis')).getByRole('link', { name: 'the expiry' }), isMobile);
  await at(threads.expires);

  await page.goBack();
  await at(threads.redis);
  await page.goBack();
  await at(undefined);
  await page.goForward();
  await at(threads.redis);
  await page.goForward();
  await at(threads.expires);

  await page.reload();
  await at(threads.expires);
  await page.goBack();
  await at(threads.redis);
});

test('Back goes back through the threads Next steps to', async ({ page, isMobile }) => {
  const { threads, sheet, openThreadAt, at } = await historyPage(page, isMobile);
  const next = () => (isMobile ? press(sheet.getByRole('button', { name: 'Next' }), true) : page.keyboard.press('j'));
  await openThreadAt('Plan', 0);
  await at(threads.plan);
  await next();
  await at(threads.redis);
  await next();
  await at(threads.expires);

  await page.goBack();
  await at(threads.redis);
  await page.goBack();
  await at(threads.plan);
});

test('Back after closing a thread opens it again', async ({ page, isMobile }) => {
  const { threads, sheet, card, openThreadAt, at } = await historyPage(page, isMobile);
  await openThreadAt('Redis', 1);
  await at(threads.redis);
  await press((isMobile ? sheet : card('Redis')).getByRole('button', { name: 'Close' }), isMobile);
  await at(undefined);

  await page.goBack();
  await at(threads.redis);
  await page.goBack();
  await at(undefined);
});
