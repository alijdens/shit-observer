import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type Frame, type Page } from '@playwright/test';

import { hasGlowed, keepGlowed, TEST_MS } from './demo-waits';
import { LINE } from './line';
import { serveStatic, type StaticServer } from './static';

// The landing page's demo (make demo), served as a static host would: the review page playing its
// scripted review with no instance behind it.

const web = path.resolve(import.meta.dirname, '..');
let server: StaticServer;

test.beforeAll(async () => {
  // The frame's policy as the daemon sends it.
  const frame = await fetch(`${process.env.SHIT_E2E_URL}${LINE}/frame.html`);
  const policy = frame.headers.get('Content-Security-Policy')!;
  expect(policy).toContain('sandbox');
  server = await serveStatic(path.join(web, 'dist-demo'), (p) => {
    if (p === '/frame.html') return { 'Content-Security-Policy': policy };
    // The sandboxed frame loads its scripts as cross-origin requests.
    if (p.startsWith('/assets/')) return { 'Access-Control-Allow-Origin': '*' };
    return {};
  });
});

test.afterAll(() => server.close());

const NETWORK = new Set(['fetch', 'xhr', 'websocket', 'eventsource']);

// The console's errors, a refused content security policy among them, and the requests that weren't
// for the demo's own files.
function watch(page: Page): { errors: string[]; requests: string[] } {
  const seen = { errors: [] as string[], requests: [] as string[] };
  page.on('console', (msg) => msg.type() === 'error' && seen.errors.push(msg.text()));
  page.on('pageerror', (err) => seen.errors.push(err.message));
  page.on('request', (r) => {
    if (!r.url().startsWith(`${server.url}/`) || NETWORK.has(r.resourceType())) seen.requests.push(`${r.resourceType()} ${r.url()}`);
  });
  page.on('response', (r) => r.status() >= 400 && seen.requests.push(`${r.status()} ${r.url()}`));
  page.on('websocket', (ws) => seen.requests.push(`websocket ${ws.url()}`));
  return seen;
}

// The page's clock, which then moves only as the test plays it on.
async function pauseClock(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
}

// Plays the demo's clock on, a tenth of a second at a time, until shown holds, and returns how long that
// took on the clock.
async function playUntil(page: Page, shown: () => Promise<boolean>): Promise<number> {
  let played = 0;
  await expect
    .poll(
      async () => {
        await page.clock.runFor(100);
        played += 100;
        return shown();
      },
      { intervals: [10], timeout: 20_000 },
    )
    .toBe(true);
  return played;
}

function docFrame(page: Page): Frame {
  return page.frames().find((f) => f.url().endsWith('/frame.html'))!;
}

// What the doc frame has selected, or nothing while a new round draws a new frame.
async function selected(page: Page): Promise<string> {
  return (await docFrame(page)?.evaluate(() => document.getSelection()!.toString()).catch(() => '')) ?? '';
}

// The width of the demo's tap marks: a pointer's on the wide layout, a finger's on a phone's.
const POINTER = 24;
const FINGER = 44;

// Plays on until the demo presses the Comment button, which looks pressed under a mark of size, until acted
// holds, and until the mark is gone.
async function pressesComment(page: Page, size: number, acted: () => Promise<boolean>) {
  const mark = page.locator('.demo-taps .demo-tap');
  const pressed = page.locator('.comment-button[data-demo-pressed]');
  await playUntil(page, async () => (await mark.count()) === 1 && (await pressed.count()) === 1);
  // Its box is scaled as it shows, about its centre.
  const m = (await mark.boundingBox())!;
  const b = (await pressed.boundingBox())!;
  expect(Math.abs(m.x + m.width / 2 - (b.x + b.width / 2))).toBeLessThan(1);
  expect(Math.abs(m.y + m.height / 2 - (b.y + b.height / 2))).toBeLessThan(1);
  expect(await mark.evaluate((el) => (el as HTMLElement).offsetWidth)).toBe(size);
  await playUntil(page, acted);
  await playUntil(page, async () => (await mark.count()) === 0);
  await expect(pressed).toHaveCount(0);
}

// The owner's two threads, in the order the script makes them.
const THREADS = [
  {
    id: 't1',
    quote: 'Turning the flag off sends new sessions to the old checkout within a minute.',
    comment: 'Did anyone actually try this?',
    reply: 'Yes: staff flipped it off and on twice last week, under a minute each time.',
  },
  {
    id: 't2',
    quote: 'for everyone',
    comment: 'Too risky. Start with 5%?',
    reply: 'Agreed: 5% for a day first, then everyone. Updating the plan.',
  },
];
const [ROLLBACK, ROLLOUT] = THREADS;

// What the demo tells its parent, which is itself when it's opened on its own: [kind] of each message but
// the doc frame's.
async function keepTold(page: Page) {
  await page.addInitScript(() => {
    const told: string[] = ((window as unknown as { told: string[] }).told = []);
    window.addEventListener('message', (e) => e.source === window && told.push((e.data as { kind: string }).kind));
  });
}
const told = (page: Page) => page.evaluate(() => (window as unknown as { told: string[] }).told);

// Tells the demo opened on its own to play, as the landing page would.
const play = (page: Page) => page.evaluate(() => window.postMessage({ kind: 'play' }, window.location.origin));

// Plays on through a thread's status lines, as the app's own states show them, until the agent's reply
// arrives and glows: card finds the thread's card.
async function agentAnswers(page: Page, card: ReturnType<Page['locator']>, reply: string) {
  const lines = card.locator('.status-line');
  for (const line of ['Not picked up yet', 'Picked up by the agent', 'The agent is working on this']) {
    await playUntil(page, async () => (await lines.allTextContents()).includes(line));
  }
  const glows = card.locator('li.comment.glow');
  await playUntil(page, async () => (await glows.count()) === 1 && (await glows.textContent())!.includes(reply));
  expect(await lines.count()).toBe(0);
}

test('the demo waits on its first frame until told to play, plays its scripted review once, and again when told, with the app’s components and no network', async ({
  page,
}) => {
  test.setTimeout(TEST_MS);
  const seen = watch(page);
  await keepTold(page);
  await keepGlowed(page);
  // As the landing page frames it in a wide slot, on a touch screen too.
  await page.setViewportSize({ width: 1200, height: 760 });
  await pauseClock(page);
  // Fast, with room for the page's smooth scrolls before the round ends.
  await page.goto(`${server.url}/demo.html?speed=2`);
  await expect(page.frameLocator('iframe.doc-frame').locator('#doc > *').first()).toBeAttached();

  // The whole plan, its first version with no threads, until it's told to play.
  const count = page.getByRole('banner').locator('.threads-button .count');
  await playUntil(page, async () => (await told(page)).includes('ready'));
  await page.clock.runFor(10_000);
  expect(await selected(page)).toBe('');
  await expect(count).toHaveText('(0)');
  await expect(page.locator('.version-chip .chip-version')).toHaveText('v1');
  await play(page);

  // The passage the script selects, dragged over word by word, and the Comment button by it.
  await playUntil(page, async () => (await selected(page)) === ROLLBACK.quote);
  const button = page.locator('.comment-button');
  await expect(button).toBeVisible();
  const selection = await docFrame(page).evaluate(() => {
    const r = document.getSelection()!.getRangeAt(0).getClientRects();
    const last = r[r.length - 1];
    return { right: last.right, bottom: last.bottom };
  });
  const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
  const buttonBox = (await button.boundingBox())!;
  expect(buttonBox.y - (frameBox.y + selection.bottom)).toBeGreaterThanOrEqual(0);
  expect(buttonBox.y - (frameBox.y + selection.bottom)).toBeLessThan(20);
  // By the selection's end: the frame selects what the script asks for forwards, so its focus is there. The
  // button keeps inside the doc, so it may start left of it.
  expect(buttonBox.x).toBeLessThanOrEqual(frameBox.x + selection.right + 2);
  expect(buttonBox.x + buttonBox.width).toBeGreaterThan(frameBox.x + selection.right);

  // The page is inert: the composer doesn't take the focus of a page framing it.
  const composer = page.locator('form.composer');
  await pressesComment(page, POINTER, async () => (await composer.count()) === 1);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await playUntil(page, async () => (await composer.getByRole('textbox').textContent()) === ROLLBACK.comment);

  // Each card goes through the agent's activity to its reply, which glows.
  const card = (t: (typeof THREADS)[number]) => page.locator(`.threads-column article.thread[data-thread="${t.id}"]`);
  await playUntil(page, async () => (await card(ROLLBACK).count()) === 1 && (await card(ROLLBACK).textContent())!.includes(ROLLBACK.comment));
  await agentAnswers(page, card(ROLLBACK), ROLLBACK.reply);

  await playUntil(page, async () => (await selected(page)) === ROLLOUT.quote);
  await playUntil(page, async () => (await card(ROLLOUT).count()) === 1 && (await card(ROLLOUT).textContent())!.includes(ROLLOUT.comment));
  await agentAnswers(page, card(ROLLOUT), ROLLOUT.reply);

  // Version 2's changed passage glows, and the round ends there, with both threads in the column.
  await playUntil(page, () => hasGlowed(docFrame(page), '5% of customers'));
  await playUntil(page, async () => (await told(page)).includes('ended'));
  await expect(page.locator('.version-chip .chip-version')).toHaveText('v2');
  await expect(count).toHaveText('(2)');
  // It stays on its last frame.
  await page.clock.runFor(10_000);
  await expect(page.locator('.version-chip .chip-version')).toHaveText('v2');

  // Told to play again, it plays from the first frame.
  await play(page);
  await expect(page.locator('.version-chip .chip-version')).toHaveText('v1');
  await expect(count).toHaveText('(0)');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await playUntil(page, async () => (await selected(page)) === ROLLBACK.quote);

  // Opened on its own, it has no landing page to tell where its camera is; play is the test's.
  expect(new Set(await told(page))).toEqual(new Set(['ready', 'play', 'ended']));
  expect(seen.requests).toEqual([]);
  expect(seen.errors).toEqual([]);
});

type Rect = { left: number; top: number; width: number; height: number };
type Move = { kind: string; rect: Rect; zoom?: number; ms: number };

function near(a: Rect, b: Rect): boolean {
  return Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.width - b.width), Math.abs(a.height - b.height)) < 1;
}

test('framed by a page of its origin, the demo plays when the page says so, tells it what its camera frames at the script’s camera steps, and when the round ends', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'only the wide layout has a camera');
  test.setTimeout(TEST_MS);
  const seen = watch(page);
  // As the landing page frames it in a wide slot, unscaled, keeping what the demo posts, and telling it to
  // play once it waits on its first frame.
  await page.route(`${server.url}/host.html`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><body style="margin:0"><iframe src="/demo.html?speed=2" style="width:1200px;height:760px;border:0"></iframe>
<script>
  const demo = document.querySelector('iframe');
  window.moves = [];
  window.told = [];
  addEventListener('message', (e) => {
    if (e.source !== demo.contentWindow) return;
    if (e.data.kind === 'camera') return moves.push(e.data);
    told.push(e.data.kind);
    if (e.data.kind === 'ready') demo.contentWindow.postMessage({ kind: 'play' }, location.origin);
  });
</script>`,
    }),
  );
  await keepGlowed(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await pauseClock(page);
  await page.goto(`${server.url}/host.html`);
  const demo = page.frame({ url: /\/demo\.html/ })!;
  const moves = () => page.evaluate(() => (window as unknown as { moves: Move[] }).moves);
  const last = async () => (await moves()).at(-1);
  // A second at the script's pace, at twice its speed.
  const ms = 500;
  const PAGE = { left: 0, top: 0, width: 1200, height: 760 };

  // Each round starts on the whole page.
  await playUntil(page, async () => (await moves()).length > 0);
  expect((await moves())[0]).toEqual({ kind: 'camera', rect: PAGE, ms });

  // Pushed in on each passage the script selects, measured in the doc's frame, then on its comment's card
  // while it's written, and on its thread's card once sent, followed as it grows with the reply.
  const passage = async (quote: string): Promise<Rect> => {
    const frame = await demo.evaluate(() => document.querySelector('iframe.doc-frame')!.getBoundingClientRect().toJSON() as DOMRect);
    const r = await docFrame(page).evaluate((quote) => {
      const p = [...document.querySelectorAll('#doc p')].find((p) => p.textContent!.includes(quote))!;
      const text = [...p.childNodes].find((n) => n.textContent!.includes(quote))!;
      const range = document.createRange();
      range.setStart(text, text.textContent!.indexOf(quote));
      range.setEnd(text, text.textContent!.indexOf(quote) + quote.length);
      return range.getBoundingClientRect().toJSON() as DOMRect;
    }, quote);
    return { left: frame.left + r.left, top: frame.top + r.top, width: r.width, height: r.height };
  };
  const box = (selector: string) =>
    demo.evaluate((selector) => {
      const c = document.querySelector(selector)?.getBoundingClientRect();
      return c && { left: c.left, top: c.top, width: c.width, height: c.height };
    }, selector);
  const framed = async (selector: string) => {
    const [m, c] = [await last(), await box(selector)];
    return !!m && !!c && m.zoom === undefined && near(m.rect, c);
  };
  for (const t of THREADS) {
    await playUntil(page, async () => {
      const m = await last();
      return m?.zoom === 1.6 && near(m.rect, await passage(t.quote));
    });
    expect((await last())!.ms).toBe(ms);
    await playUntil(page, () => framed('.threads-column form.composer'));
    const card = `.threads-column article[data-thread="${t.id}"]`;
    await playUntil(page, () => framed(card));
    const reply = demo.locator(`${card} li.comment.glow`);
    await playUntil(page, async () => (await reply.count()) === 1 && (await reply.textContent())!.includes(t.reply) && (await framed(card)));
  }

  // Back on the whole page as the new version comes, where the round ends.
  await playUntil(page, async () => near((await last())!.rect, PAGE));
  expect((await last())!.zoom).toBeUndefined();
  await playUntil(page, () => hasGlowed(docFrame(page), '5% of customers'));
  await playUntil(page, async () => (await page.evaluate(() => (window as unknown as { told: string[] }).told)).includes('ended'));
  expect(await page.evaluate(() => (window as unknown as { told: string[] }).told)).toEqual(['ready', 'ended']);

  expect(seen.requests).toEqual([]);
  expect(seen.errors).toEqual([]);
});

// The slot a Pixel 7's landing page gives the demo.
const PHONE_SLOT = { width: 364, height: 640 };

type Box = { x: number; y: number; width: number; height: number };

// Whether box lies within the window, clear of the others.
function clear(box: Box, others: (Box | null)[]): boolean {
  if (box.y < 0 || box.y + box.height > PHONE_SLOT.height) return false;
  return others.every((o) => !o || o.y + o.height <= box.y || o.y >= box.y + box.height || o.x + o.width <= box.x || o.x >= box.x + box.width);
}

test('in a phone’s slot the demo plays the same review in the phone layout, through markers and sheets', async ({ page }) => {
  test.setTimeout(TEST_MS);
  const seen = watch(page);
  await keepTold(page);
  await keepGlowed(page);
  await page.setViewportSize(PHONE_SLOT);
  await pauseClock(page);
  await page.goto(`${server.url}/demo.html?speed=2`);
  await expect(page.locator('.review-body.narrow')).toBeVisible();
  await playUntil(page, async () => (await told(page)).includes('ready'));
  await play(page);

  // Each passage is brought into view, selected, and commented on in the new comment's sheet, which takes
  // no focus either. The thread's marker opens its sheet, where its card goes through the agent's activity
  // to its reply, which glows; the sheet closes before the next passage.
  const sheet = page.locator('.sheet[aria-label="Thread"]');
  for (const [i, t] of THREADS.entries()) {
    await playUntil(page, async () => (await selected(page)) === t.quote);
    // Once the page's smooth scroll, on the real clock, is done.
    const inView = async () => {
      const quote = await docFrame(page).evaluate(() => document.getSelection()!.getRangeAt(0).getBoundingClientRect().toJSON() as DOMRect);
      const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
      const bar = (await page.getByRole('banner').boundingBox())!;
      const bottom = (await page.locator('.bottom-bar').boundingBox())?.y ?? PHONE_SLOT.height;
      return frameBox.y + quote.top >= bar.y + bar.height && frameBox.y + quote.bottom <= bottom;
    };
    await expect.poll(inView).toBe(true);
    await expect(page.locator('.comment-button')).toBeVisible();
    const composer = page.locator('.sheet[aria-label="New comment"] form.composer');
    // A tap's mark the first time, a finger's size.
    if (i === 0) await pressesComment(page, FINGER, async () => (await composer.count()) === 1);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
    const card = sheet.locator(`article.thread.active[data-thread="${t.id}"]`);
    await playUntil(page, async () => (await card.count()) === 1);
    await agentAnswers(page, card, t.reply);
    await playUntil(page, async () => (await sheet.count()) === 0);
  }

  // The new version comes with no sheet open, and its change glows and marks the version chip. The round
  // ends with the change on screen, clear of the review bar and the bottom bar, once the page's smooth
  // scroll to it, which runs on the real clock, is done.
  const frame = docFrame(page);
  await playUntil(page, () => hasGlowed(frame, '5% of customers'));
  await expect(page.locator('button.version-chip')).toHaveText('v2 · 1 new ▾');
  await playUntil(page, async () => (await told(page)).includes('ended'));
  const inView = async () => {
    const frameBox = (await page.locator('iframe.doc-frame').boundingBox())!;
    const changeBox = await frame.evaluate(() => {
      const r = [...document.querySelectorAll('#doc p')].find((p) => p.textContent!.includes('everyone gets it on Tuesday'))!.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const change = { ...changeBox, x: frameBox.x + changeBox.x, y: frameBox.y + changeBox.y };
    const bar = (await page.getByRole('banner').boundingBox())!;
    return clear(change, [await page.locator('.bottom-bar').boundingBox()]) && change.y >= bar.y + bar.height;
  };
  await expect.poll(inView).toBe(true);
  await expect(page.locator('.bottom-bar button').first()).toHaveAccessibleName('Threads (2)');

  // Told to play again, it plays from the top.
  await play(page);
  await expect(page.locator('.version-chip .chip-version')).toHaveText('v1');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  expect(seen.requests).toEqual([]);
  expect(seen.errors).toEqual([]);
});

test('reduced motion switched on mid-round hides the demo’s marks', async ({ page }) => {
  await keepTold(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await pauseClock(page);
  await page.goto(`${server.url}/demo.html?speed=2`);
  await playUntil(page, async () => (await told(page)).includes('ready'));
  await play(page);
  const mark = page.locator('.demo-taps .demo-tap');
  await playUntil(page, () => mark.isVisible());
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(mark).toBeHidden();
});

// Both threads answered on the first version, which no moment of the timeline is: in the column, or on a
// phone the second one in its sheet.
const STILLS = {
  wide: { viewport: { width: 1200, height: 760 }, cards: '.threads-column article.thread', count: 2, absent: '.thread.active, .resolved-threads' },
  phone: { viewport: PHONE_SLOT, cards: '.sheet[aria-label="Thread"] article.thread', count: 1, absent: '.sheet:not([aria-label="Thread"])' },
};

for (const [layout, { viewport, cards, count, absent }] of Object.entries(STILLS)) {
  test(`with reduced motion the demo shows the comment and the agent’s reply, still, in the ${layout} layout`, async ({ page }) => {
    const seen = watch(page);
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await pauseClock(page);
    await page.goto(`${server.url}/demo.html?speed=4`);
    await expect(page.locator(`.review-body.${layout === 'wide' ? 'wide' : 'narrow'}`)).toBeVisible();

    const still = () =>
      page.evaluate(
        ([cards, count, absent, comment, reply]) => {
          const texts = [...document.querySelectorAll(cards)].map((c) => c.textContent!);
          return (
            texts.length === Number(count) &&
            texts.some((c) => c.includes(comment) && c.includes(reply)) &&
            document.querySelector('.version-chip .chip-version')?.textContent === 'v1' &&
            !document.querySelector(`.comment-button, form.composer, .toast, .demo-taps, ${absent}`)
          );
        },
        [cards, String(count), absent, ROLLOUT.comment, ROLLOUT.reply],
      );
    await expect.poll(still).toBe(true);
    // Told to play, for longer than the whole script.
    await play(page);
    await page.clock.runFor(60_000);
    expect(await still()).toBe(true);
    expect(seen.requests).toEqual([]);
    expect(seen.errors).toEqual([]);

    // Its policy allows no connections.
    expect(await page.evaluate(() => fetch('/demo.html').then(() => 'fetched', () => 'refused'))).toBe('refused');
  });
}

test('the daemon’s bundle doesn’t carry the demo', ({ isMobile }) => {
  test.skip(isMobile, 'it reads the built files, with no browser');
  expect(existsSync(path.join(web, 'dist-demo', 'demo.html'))).toBe(true);
  expect(existsSync(path.join(web, 'dist', LINE, 'demo.html'))).toBe(false);
  expect(readdirSync(path.join(web, 'dist', LINE, 'assets')).filter((f) => f.startsWith('demo-'))).toEqual([]);
});
