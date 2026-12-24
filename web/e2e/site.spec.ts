import { readFileSync } from 'node:fs';
import path from 'node:path';

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { hasGlowed, holdGlide, keepGlowed, TEST_MS } from './demo-waits';
import { freePort, launchRelay, type Relay } from './relay';

// The landing page (make site), served by the relay on its site host: localhost, while its app is at
// 127.0.0.1.

const repo = path.resolve(import.meta.dirname, '../..');
let relay: Relay;
const server = { url: '' };

test.beforeAll(async () => {
  const port = await freePort();
  server.url = `http://localhost:${port}`;
  relay = await launchRelay(port, ['--site-origin', server.url]);
});

test.afterAll(() => relay.stop());

// The prompt as `make site` fills it, from the Makefile's INSTALL_URL and PUBLIC_REPO.
const makefile = readFileSync(path.join(repo, 'Makefile'), 'utf8');
const installURL = makefile.match(/^INSTALL_URL = (.*)$/m)![1];
const repoURL = `https://github.com/${makefile.match(/^PUBLIC_REPO \?= (.*)$/m)![1]}`;
const promptOf = (harness: string) =>
  readFileSync(path.join(repo, 'site', `install-prompt-${harness}.md`), 'utf8')
    .trim()
    .replaceAll('%INSTALL_URL%', installURL)
    .replaceAll('%PUBLIC_REPO_URL%', repoURL);
const prompt = promptOf('claude-code');

// Requests for anything but the site's own files.
function foreignRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (r) => r.url().startsWith(`${server.url}/`) || seen.push(r.url()));
  page.on('response', (r) => r.status() >= 400 && seen.push(`${r.status()} ${r.url()}`));
  return seen;
}

const SECTIONS = [
  'How it works (three steps, relax)',
  'Set up once (then forget about it)',
  'Install (quicker than reading this page)',
  'Only you get to boss the agent around',
  'Reviews (unverified)',
];

const PREVIEW =
  'Life is too short to copy-paste markdown into a terminal. Review what your coding agent writes in your browser, comment on passages, and it answers and revises.';

test('the page has its sections and the demo playing in How it works, all from its own origin', async ({ page }) => {
  test.setTimeout(TEST_MS);
  const foreign = foreignRequests(page);
  const errors: string[] = [];
  page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto(`${server.url}/`);

  const nav = page.getByRole('navigation', { name: 'Sections' });
  await expect(nav.getByRole('link')).toHaveText(['How it works', 'Security', 'GitHub', 'Install']);
  await expect(nav.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', repoURL);
  // On one row, a phone's too: Install starts above where the first link ends.
  const first = (await nav.getByRole('link', { name: 'How it works' }).boundingBox())!;
  expect((await nav.getByRole('link', { name: 'Install' }).boundingBox())!.y).toBeLessThan(first.y + first.height);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Life is too short to copy-paste markdown into a terminal.');
  await expect(page.locator('h1 .mark')).toHaveText('copy-paste markdown');
  await expect(page.locator('.hero .actions').getByRole('link')).toHaveText(['Install it', 'See how it works']);
  await expect(page.locator('.hero').getByRole('button')).toHaveCount(0);
  await expect(page.locator('.hero .fine')).toHaveText('Works with Claude Code, OpenCode, Antigravity and Codex.');
  await expect(page.getByRole('list', { name: 'What it offers' }).locator('.lead')).toHaveText([
    'Comment where it hurts.',
    'One thread per point.',
    'Watch it fix itself.',
    'From the couch.',
  ]);
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(SECTIONS);
  await expect(page.locator('#how h3')).toHaveText(['The agent shares the doc.', 'You comment on passages.', 'The agent answers and revises.']);
  await expect(page.locator('#setup h3')).toHaveText(['One binary, one step per agent.', 'Pair your browser, once.', 'End-to-end encrypted.']);
  await expect(page.getByRole('heading', { level: 3 })).toHaveCount(6);
  const reviews = page.locator('#reviews figure');
  for (const [i, rating] of [5, 1, 5].entries()) {
    await expect(reviews.nth(i).getByRole('img')).toHaveAccessibleName(`Rated ${rating} out of 5`);
  }
  await expect(reviews.locator('figcaption')).toHaveText(['~ The author', '~ My mom', '~ Claude Haiku 3.5']);
  await expect(page.locator('footer')).toContainText('Someone Has to Inspect This');
  await expect(page.locator('footer')).toContainText('No markdown was copy-pasted in the making of this page.');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', PREVIEW);
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute('content', PREVIEW);
  await expect(page.getByRole('tabpanel').locator('pre.commands')).toContainText(`curl -fsSL ${installURL} | sh`);

  // The demo, in How it works under its title, at its own 1200×760 scaled to a wide slot; in a phone's, at
  // real size, a phone's height, in the app's phone layout. Either way across the content's whole width.
  await expect(page.locator('#how .demo')).toHaveCount(1);
  await page.locator('.demo').scrollIntoViewIfNeeded();
  const slot = (await page.locator('.demo').boundingBox())!;
  const frame = (await page.locator('.demo iframe').boundingBox())!;
  const demo = page.frameLocator('.demo iframe');
  const phone = test.info().project.name === 'phone';
  expect(slot.width <= 600).toBe(phone);
  expect(Math.abs(frame.width - slot.width)).toBeLessThan(3);
  const content = await page.locator('#how').evaluate((el) => {
    const s = getComputedStyle(el);
    return { left: el.getBoundingClientRect().left + parseFloat(s.paddingLeft), width: el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) };
  });
  expect(Math.abs(slot.x - content.left)).toBeLessThan(2);
  expect(Math.abs(slot.width - content.width)).toBeLessThan(2);
  if (phone) {
    expect(Math.abs(frame.height - 640)).toBeLessThan(3);
    expect(await page.locator('.demo iframe').evaluate((f: HTMLIFrameElement) => f.contentWindow!.innerWidth)).toBe(Math.round(frame.width));
    await expect(demo.locator('.review-body.narrow')).toBeVisible();
  } else {
    expect(Math.abs(frame.height - (slot.width * 760) / 1200)).toBeLessThan(3);
    await expect(demo.locator('.review-body.wide')).toBeVisible();
  }
  const history = await page.evaluate(() => window.history.length);
  const playUntil = (shown: () => Promise<boolean>) =>
    expect
      .poll(
        async () => {
          await page.clock.runFor(100);
          return shown();
        },
        { intervals: [10], timeout: 20_000 },
      )
      .toBe(true);
  // It waits on its first frame until Play, over its box, is pressed.
  const play = page.locator('.demo').getByRole('button', { name: 'Play' });
  await playUntil(() => play.isVisible());
  await page.clock.runFor(10_000);
  await expect(demo.locator('.comment-button')).toHaveCount(0);
  const button = (await play.boundingBox())!;
  expect(button.x).toBeGreaterThan(slot.x);
  expect(button.y).toBeGreaterThan(slot.y);
  expect(button.x + button.width).toBeLessThan(slot.x + slot.width);
  expect(button.y + button.height).toBeLessThan(slot.y + slot.height);
  await play.click();
  await expect(play).toBeHidden();
  await playUntil(() => demo.locator('.comment-button').isVisible());
  // The demo's sheets add nothing to the landing page's history, which Back would take.
  await playUntil(async () => (await demo.locator('form.composer').count()) === 1);
  expect(await page.evaluate(() => window.history.length)).toBe(history);

  expect(foreign).toEqual([]);
  expect(errors).toEqual([]);
});

// The scale the landing page draws the demo's frame at, from its transform.
const frameScale = (page: Page) => page.locator('.demo iframe').evaluate((f) => new DOMMatrix(getComputedStyle(f).transform).a);

// Plays the demo's clock on until shown holds. The camera's glides run on the real clock, as CSS transitions.
const playDemoUntil = (page: Page, shown: () => Promise<boolean>, timeout = 20_000) =>
  expect
    .poll(
      async () => {
        await page.clock.runFor(100);
        return shown();
      },
      { intervals: [10], timeout },
    )
    .toBe(true);

// The demo playing speed times as fast as the relay's page does.
const speedUp = (page: Page, speed: number) =>
  page.route(`${server.url}/`, async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace('src="/demo.html"', `src="/demo.html?speed=${speed}"`);
    await route.fulfill({ response, body });
  });

// Presses Play once the demo waits on its first frame.
async function pressPlay(page: Page) {
  const play = page.locator('.demo').getByRole('button', { name: 'Play' });
  await playDemoUntil(page, () => play.isVisible());
  await play.click();
}

test('in a wide slot the demo’s camera glides in on the selected passage, and back out to the whole page for the new version', async ({ page }) => {
  test.skip(test.info().project.name === 'phone', 'a phone’s slot is narrow');
  test.setTimeout(TEST_MS);
  await keepGlowed(page);
  // At its own pace the round is too many polls for a busy machine.
  await speedUp(page, 8);
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto(`${server.url}/`);
  await page.locator('.demo').scrollIntoViewIfNeeded();
  const iframe = page.locator('.demo iframe');
  const slot = (await page.locator('.demo').boundingBox())!;
  const fit = await page.locator('.demo').evaluate((d) => d.clientWidth / 1200);
  expect(await frameScale(page)).toBeCloseTo(fit, 5);
  await holdGlide(iframe);
  await pressPlay(page);

  // The push-in, paused halfway through the frame's own transition: a glide, not a cut.
  await playDemoUntil(page, () =>
    iframe.evaluate((f) => {
      const glides = f.getAnimations();
      for (const a of glides) {
        a.pause();
        a.currentTime = Number(a.effect!.getComputedTiming().duration) / 2;
      }
      return glides.length > 0;
    }),
  );
  const halfway = await frameScale(page);
  await iframe.evaluate((f) => f.getAnimations().forEach((a) => a.finish()));
  const pushedIn = await frameScale(page);
  expect(halfway).toBeGreaterThan(fit + 0.01);
  expect(halfway).toBeLessThan(pushedIn - 0.01);

  // The selected passage is on screen, inside the slot.
  const docFrame = page.frameLocator('.demo iframe').frameLocator('iframe.doc-frame');
  const quote = 'Turning the flag off sends new sessions to the old checkout within a minute.';
  const inFrame = await docFrame.locator('#doc p', { hasText: quote }).evaluate((p, quote) => {
    const text = [...p.childNodes].find((n) => n.textContent!.includes(quote))!;
    const range = document.createRange();
    range.setStart(text, text.textContent!.indexOf(quote));
    range.setEnd(text, text.textContent!.indexOf(quote) + quote.length);
    const r = range.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, quote);
  const frameBox = (await page.frameLocator('.demo iframe').locator('iframe.doc-frame').boundingBox())!;
  const passage = { x: frameBox.x + inFrame.x * pushedIn, y: frameBox.y + inFrame.y * pushedIn, width: inFrame.width * pushedIn, height: inFrame.height * pushedIn };
  expect(passage.x).toBeGreaterThanOrEqual(slot.x);
  expect(passage.y).toBeGreaterThanOrEqual(slot.y);
  expect(passage.x + passage.width).toBeLessThanOrEqual(slot.x + slot.width);
  expect(passage.y + passage.height).toBeLessThanOrEqual(slot.y + slot.height);

  // Back at the fit-to-slot scale once the new version comes and the glide ends.
  // The rest of the round in one wait, which a busy machine takes over 20s for.
  await playDemoUntil(page, () => hasGlowed(docFrame, '5% of customers'), TEST_MS);
  await iframe.evaluate((f) => f.getAnimations().forEach((a) => a.finish()));
  expect(await frameScale(page)).toBeCloseTo(fit, 5);
});

test('reduced motion switched on mid-round puts the demo’s frame back at the fit-to-slot scale, and keeps it there', async ({ page }) => {
  test.skip(test.info().project.name === 'phone', 'a phone’s slot is narrow');
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto(`${server.url}/`);
  await page.locator('.demo').scrollIntoViewIfNeeded();
  const iframe = page.locator('.demo iframe');
  const fit = await page.locator('.demo').evaluate((d) => d.clientWidth / 1200);
  await holdGlide(iframe);
  await pressPlay(page);
  await playDemoUntil(page, () => iframe.evaluate((f) => f.getAnimations().length > 0));
  await iframe.evaluate((f) => f.getAnimations().forEach((a) => a.finish()));
  expect(await frameScale(page)).toBeGreaterThan(fit + 0.01);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => frameScale(page)).toBeCloseTo(fit, 5);
  expect(await iframe.evaluate((f) => f.getAnimations().length)).toBe(0);
  // On past the moves to the threads' cards and back to the whole page, to the round's end, where no
  // button shows either.
  await page.clock.runFor(45_000);
  expect(await frameScale(page)).toBeCloseTo(fit, 5);
  await expect(page.locator('.demo button')).toBeHidden();
});

test('in a narrow slot the demo’s frame keeps its real size as it plays', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto(`${server.url}/`);
  await page.locator('.demo').scrollIntoViewIfNeeded();
  const demo = page.frameLocator('.demo iframe');
  await expect(demo.locator('.review-body.narrow')).toBeVisible();
  await pressPlay(page);
  // Past where the wide layout pushes in, and on to the comment's sheet.
  await playDemoUntil(page, async () => (await demo.locator('form.composer').count()) === 1);
  const slot = (await page.locator('.demo').boundingBox())!;
  const frame = (await page.locator('.demo iframe').boundingBox())!;
  expect(await page.locator('.demo iframe').evaluate((f) => getComputedStyle(f).transform)).toBe('none');
  expect(Math.abs(frame.width - slot.width)).toBeLessThan(3);
  expect(Math.abs(frame.x - slot.x)).toBeLessThan(2);
});

test('Play, a real button over the demo, plays it once; at its end Watch it again plays it again from the first frame', async ({ page }) => {
  test.setTimeout(TEST_MS);
  await speedUp(page, 8);
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.goto(`${server.url}/`);
  const box = page.locator('.demo');
  const demo = page.frameLocator('.demo iframe');
  const version = demo.locator('.version-chip .chip-version');
  const play = box.getByRole('button', { name: 'Play' });
  await playDemoUntil(page, () => play.isVisible());
  await expect(box.getByRole('button')).toHaveCount(1);

  // Reached from the hero's last link by keyboard: the demo's frame takes no focus.
  await page.locator('.hero').getByRole('link', { name: 'See how it works' }).focus();
  await page.keyboard.press('Tab');
  await expect(play).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(box.getByRole('button')).toBeHidden();
  await playDemoUntil(page, () => demo.locator('.comment-button').isVisible());

  // It ends on the new version, and stays there under Watch it again.
  const again = box.getByRole('button', { name: 'Watch it again' });
  await playDemoUntil(page, () => again.isVisible());
  await expect(version).toHaveText('v2');
  await again.click();
  await expect(box.getByRole('button')).toBeHidden();
  await expect(version).toHaveText('v1');
  await playDemoUntil(page, () => demo.locator('.comment-button').isVisible());
  await playDemoUntil(page, () => again.isVisible());
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the page reads fully, with Claude Code’s prompt and commands and no tabs, and the titles are marked', async ({
    page,
  }) => {
    await page.goto(`${server.url}/`);
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(SECTIONS);
    expect(new Set((await strokes(page, ':is(h2, h3) .mark')).map(([name]) => name))).toEqual(new Set(['none']));
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
    await expect(page.getByRole('tabpanel').locator('pre.commands')).toContainText('shit setup claude-code');
    await page.getByRole('tabpanel').getByText('Read the prompt').click();
    expect(await page.locator('#install-prompt-claude-code').textContent()).toBe(prompt);
  });
});

for (const { name, sections } of [
  {
    name: 'Privacy',
    sections: [
      'Your docs and comments',
      'What our server sees',
      'What gets logged',
      'Who else handles your requests',
      'Checking for updates',
      'What stays on your devices',
      'What there isn\'t',
      'Contact',
    ],
  },
  {
    name: 'Terms',
    sections: ['Free, and as is', 'No warranty', 'Liability', 'What isn\'t allowed', 'The software', 'Privacy and contact'],
  },
]) {
  test(`the footer’s ${name} opens its page, in the site’s style, light and dark, all from its own origin`, async ({ page }) => {
    const foreign = foreignRequests(page);
    const errors: string[] = [];
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    await page.goto(`${server.url}/`);
    const opened = page.waitForResponse(`${server.url}/${name.toLowerCase()}`);
    await page.locator('footer').getByRole('link', { name, exact: true }).click();
    const response = await opened;
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('text/html; charset=utf-8');
    // Cloudflare, in front of the site, would replace an address outside these with one only a script can show.
    expect(await response.text()).toMatch(/<!--email_off--><a href="mailto:[^"]+">[^<]+<\/a><!--\/email_off-->/);

    await expect(page).toHaveURL(`${server.url}/${name.toLowerCase()}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(sections);
    await expect(page.locator('main time')).toBeVisible();
    await expect(page.locator('main')).toContainText('Axel Lijdens');
    await expect(page.locator('footer').getByRole('link')).toHaveText(['Privacy', 'Terms']);
    await expect(page.locator('footer [aria-current="page"]')).toHaveText(name);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    }

    await page.getByRole('banner').getByRole('link', { name: 'S.H.I.T.' }).click();
    await expect(page).toHaveURL(`${server.url}/`);
    expect(foreign).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('the hero’s Install it scrolls to the Install section', async ({ page }) => {
  await page.goto(`${server.url}/`);
  await page.evaluate(() => {
    (globalThis as unknown as { scrolled: Promise<void> }).scrolled = new Promise((done) => addEventListener('scrollend', () => done(), { once: true }));
  });
  await page.locator('.hero').getByRole('link', { name: 'Install it' }).click();
  await expect(page).toHaveURL(`${server.url}/#install`);
  // The smooth scroll ends with the section at the top, under the page's scroll padding.
  await page.evaluate(() => (globalThis as unknown as { scrolled: Promise<void> }).scrolled);
  const top = await page.locator('#install').evaluate((s) => Math.round(s.getBoundingClientRect().top));
  expect(top).toBe(await page.evaluate(() => Math.round(parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop))));
});

test('Copy install prompt copies the prompt and says so for a moment', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.clock.install();
  await page.goto(`${server.url}/`);
  const button = page.locator('#install-claude-code button.copy-prompt');
  await button.click();
  await expect(button).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
  await page.clock.runFor(2000);
  await expect(button).toHaveText('Copy install prompt');
});

test('Install has a tab per harness: each one’s prompt and commands', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${server.url}/`);
  const install = page.locator('#install');
  const tabs = install.getByRole('tablist', { name: 'Your coding agent' }).getByRole('tab');
  await expect(tabs).toHaveText(['Claude Code', 'OpenCode', 'Antigravity', 'Codex']);
  await expect(install.getByRole('tab', { selected: true })).toHaveText('Claude Code');

  const panel = install.getByRole('tabpanel');
  await expect(panel).toHaveCount(1);
  for (const [i, [harness, name]] of [
    ['claude-code', 'Claude Code'],
    ['opencode', 'OpenCode'],
    ['antigravity', "Antigravity's CLI"],
    ['codex', 'Codex'],
  ].entries()) {
    await tabs.nth(i).click();
    await expect(panel.locator(':scope > div > p:first-child')).toHaveText([
      `Paste the prompt into ${name}, and it installs and sets up S.H.I.T. for you. Yes, you're asking your agent to install the thing you'll boss it around with.`,
      `Or by hand where ${name} runs, for the trust-issues crowd:`,
    ]);
    await expect(panel.locator('pre.commands')).toHaveText(`curl -fsSL ${installURL} | sh\nshit --version\nshit setup ${harness}`);
    await panel.getByRole('button', { name: 'Copy install prompt' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(promptOf(harness));
  }
  await tabs.first().click();

  // The arrows move along the tabs and wrap, selecting as they go; Home and End go to either end.
  await tabs.first().focus();
  for (const [key, name] of [
    ['ArrowRight', 'OpenCode'],
    ['ArrowRight', 'Antigravity'],
    ['ArrowLeft', 'OpenCode'],
    ['End', 'Codex'],
    ['ArrowRight', 'Claude Code'],
    ['ArrowLeft', 'Codex'],
    ['Home', 'Claude Code'],
    ['End', 'Codex'],
  ]) {
    await page.keyboard.press(key);
    const tab = install.getByRole('tab', { selected: true });
    await expect(tab).toContainText(name);
    await expect(tab).toBeFocused();
  }
  await expect(panel).toHaveCount(1);
  await expect(panel.locator('pre.commands')).toContainText('shit setup codex');
});

test('without a clipboard, Copy install prompt shows the prompt selected', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { get: () => undefined }));
  await page.goto(`${server.url}/`);
  await page.getByRole('tab', { name: 'OpenCode' }).click();
  const box = page.locator('#install-prompt-opencode');
  await expect(box).toBeHidden();
  await page.locator('#install-opencode button.copy-prompt').click();
  await expect(box).toBeVisible();
  await expect(box).toBeFocused();
  expect(await page.evaluate(() => getSelection()!.toString())).toBe(promptOf('opencode'));
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`axe finds no violations in the ${colorScheme} scheme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto(`${server.url}/`);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
}

// The marker strokes' animations: [name, delay, play state] of each mark's ::before, or of each of its
// lines' strokes when it wraps (main.ts).
const strokes = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((marks) =>
    marks.flatMap((m) => {
      const lines = [...m.querySelectorAll(':scope > .stroke')];
      return (lines.length ? lines.map((l) => getComputedStyle(l)) : [getComputedStyle(m, '::before')]).map((s) => [
        s.animationName,
        s.animationDelay,
        s.animationPlayState,
      ]);
    }),
  );

// Scrolls the page at once (a mark's top to that fraction of the screen's height, or to the end), then waits
// for the page's intersection observers to have seen where it is: a new observer's first callback comes after
// theirs.
const scroll = (page: Page, to: { mark: string; at: number } | 'end') =>
  page.evaluate(
    (to) =>
      new Promise<void>((seen) => {
        if (to === 'end') scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
        else {
          const top = document.querySelector(to.mark)!.getBoundingClientRect().top - innerHeight * to.at;
          scrollBy({ top, behavior: 'instant' });
        }
        const after = new IntersectionObserver(() => (after.disconnect(), seen()));
        after.observe(document.body);
      }),
    to,
  );

// The nav wordmark's passes, each scheme's upper then lower: [name, delay, duration] of each.
const passes = (page: Page) =>
  page.locator('.wordmark .marker path').evaluateAll((paths) =>
    paths.map((p) => {
      const s = getComputedStyle(p);
      return [s.animationName, s.animationDelay, s.animationDuration];
    }),
  );

// Each mark's strokes, its own or one per line when it wraps (main.ts): [delay, duration] in seconds of
// each, and the line strokes' boxes with the line boxes they stroke.
const lineStrokes = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((marks) =>
    marks.map((m) => {
      const lines = [...m.querySelectorAll(':scope > .stroke')];
      const styles = lines.length ? lines.map((l) => getComputedStyle(l)) : [getComputedStyle(m, '::before')];
      const box = (r: DOMRect) => ({ left: r.left, right: r.right, middle: (r.top + r.bottom) / 2 });
      return {
        timing: styles.map((s) => [s.animationName, parseFloat(s.animationDelay), parseFloat(s.animationDuration)] as const),
        lines: [...m.getClientRects()].map(box),
        strokes: lines.map((l) => box(l.getBoundingClientRect())),
      };
    }),
  );

test('the wordmark’s passes, the hero’s letters, its headline and offers draw in one after another, the titles once they reach the middle, and with reduced motion they’re drawn', async ({
  page,
}) => {
  await page.goto(`${server.url}/`);
  const wordmark: string[][] = [
    ['draw', '0s', '0.5s'],
    ['draw', '0.5s', '0.5s'],
  ];
  expect(await passes(page)).toEqual([...wordmark, ...wordmark]);
  expect(await strokes(page, '.name .mark')).toEqual(['0.3s', '0.65s', '1s', '1.35s'].map((d) => ['draw', d, 'running']));

  // After the letters (the last ends at 1.7s), the headline's marked words over 1.2s; on a phone they wrap,
  // and each line has its own stroke, drawn in turn. Then the offers' leads, one after another.
  const [headline] = await lineStrokes(page, 'h1 .mark');
  if (test.info().project.name === 'phone') expect(headline.lines.length).toBeGreaterThan(1);
  if (headline.lines.length > 1) {
    expect(headline.strokes).toHaveLength(headline.lines.length);
    headline.lines.forEach((line, i) => {
      const stroke = headline.strokes[i];
      expect(stroke.left).toBeLessThan(line.left);
      expect(stroke.right).toBeGreaterThan(line.right);
      expect(Math.abs(stroke.middle - line.middle)).toBeLessThan(5);
    });
  }
  const inTurn = (timing: (typeof headline)['timing'], start: number, time: number) => {
    let at = start;
    for (const [name, delay, duration] of timing) {
      expect(name).toBe('draw');
      expect(delay).toBeCloseTo(at, 2);
      at += duration;
    }
    expect(at).toBeCloseTo(start + time, 2);
  };
  inTurn(headline.timing, 1.7, 1.2);
  const offers = await lineStrokes(page, '.offers .mark');
  expect(offers).toHaveLength(4);
  offers.forEach((offer, i) => inTurn(offer.timing, 2.9 + 0.2 * i, 0.6));
  await expect(page.locator('#how-title .mark')).toHaveText('How it works');

  const install = '#install-title .mark';
  await scroll(page, { mark: install, at: 0.8 });
  expect(await strokes(page, install)).toEqual([['draw', '0s', 'paused']]);
  await scroll(page, { mark: install, at: 0.5 });
  expect(await strokes(page, install)).toEqual([['draw', '0s', 'running']]);
  const timing = await page.locator(install).evaluate((m) => getComputedStyle(m, '::before'));
  expect([timing.animationDuration, timing.animationTimingFunction]).toEqual(['1.2s', 'ease-in-out']);

  // On a desktop screen the last title never reaches the middle: this scrolls to the page's end there.
  await scroll(page, { mark: '#reviews-title .mark', at: 0.5 });
  expect(await strokes(page, '#reviews-title .mark')).toEqual([['draw', '0s', 'running']]);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(new Set((await strokes(page, '.mark')).map(([name]) => name))).toEqual(new Set(['none']));
  expect(new Set((await passes(page)).map(([name]) => name))).toEqual(new Set(['none']));
});

test('a mark whose lines a resize changes after it drew shows its new lines drawn', async ({ page }) => {
  await page.goto(`${server.url}/`);
  const mark = page.locator('h1 .mark');
  // Its strokes finished at once rather than waited for, and their last one's end seen by the page, unless
  // they ended by themselves already.
  await mark.evaluate(
    (m) =>
      new Promise<void>((done) => {
        const running = m.getAnimations({ subtree: true }).filter((a) => a.playState !== 'finished');
        if (running.length === 0) return done();
        m.addEventListener('animationend', (e) => e.target === m.lastElementChild && done());
        for (const a of running) a.finish();
      }),
  );
  // The narrowest width that changes its number of lines.
  const [before] = await lineStrokes(page, 'h1 .mark');
  let after = before;
  for (let width = 360; width <= 1200 && after.lines.length === before.lines.length; width += 20) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((frame) => requestAnimationFrame(() => requestAnimationFrame(frame))));
    [after] = await lineStrokes(page, 'h1 .mark');
  }
  expect(after.lines.length).not.toBe(before.lines.length);
  expect(after.strokes).toHaveLength(after.lines.length);
  expect(new Set(after.timing.map(([name]) => name))).toEqual(new Set(['none']));
});

test('a jump to the end of the page draws only the titles on screen', async ({ page }) => {
  await page.goto(`${server.url}/`);
  await scroll(page, 'end');
  expect(await strokes(page, '#how-title .mark')).toEqual([['draw', '0s', 'paused']]);
});

test('a title above the middle when the page loads draws after load', async ({ page }) => {
  // A reload jumps back to where the page was, after it loads.
  await page.goto(`${server.url}/`);
  await scroll(page, { mark: '#how-title .mark', at: 0.2 });
  await page.reload();
  await expect.poll(() => strokes(page, '#how-title .mark')).toEqual([['draw', '0s', 'running']]);
});
