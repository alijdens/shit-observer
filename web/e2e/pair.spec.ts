import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

import { instanceId } from '../src/channel/keys';
import { McpSession, shitWith } from './agent';
import { api as daemonApi, launchDaemon, type Daemon } from './daemon';
import { LINE } from './line';

// Each test pairs with a daemon of its own, since pairing changes who the instance trusts.
let daemon: Daemon;
let work: string;

test.beforeEach(async () => {
  daemon = await launchDaemon();
  work = mkdtempSync(path.join(tmpdir(), 'shit-e2e-work-'));
});

test.afterEach(async () => {
  await daemon.stop();
  rmSync(work, { recursive: true, force: true });
});

// Calls the test daemon's local API, as the CLI does, and returns the response's JSON.
const api = <T>(method: string, route: string, body?: unknown) => daemonApi<T>(daemon, method, route, body);

interface PairingRequest {
  id: string;
  code: string;
  description: string;
  address: string;
}

const createOffer = () => api<{ id: string; link: string }>('POST', '/pairings');
const offer = (id: string) => api<{ state: string; requests: PairingRequest[] }>('GET', `/pairings/${id}`);

// Records what the page sends: request URLs and bodies, and WebSocket frames.
function recordSent(page: Page): Buffer[] {
  const sent: Buffer[] = [];
  page.on('request', (r) => {
    sent.push(Buffer.from(r.url()));
    const body = r.postDataBuffer();
    if (body) sent.push(body);
  });
  page.on('websocket', (ws) => {
    sent.push(Buffer.from(ws.url()));
    ws.on('framesent', (f) => sent.push(Buffer.from(f.payload)));
  });
  return sent;
}

test('a browser pairs through its link, approved through the local API, then opens a review', async ({ page, browser, viewport }) => {
  const sent = recordSent(page);
  const { id, link } = await createOffer();
  const fragment = new URL(link).hash.slice(1);
  const secret = Buffer.from(fragment, 'base64url').subarray(65);

  // Another browser asks with the same link, and the approval of this one uses it up.
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await otherPage.goto(link);
  await expect(otherPage.getByLabel('Code')).toHaveText(/^[0-9]{4}$/);

  await page.goto(link);
  const shown = page.getByLabel('Code');
  await expect(shown).toHaveText(/^[0-9]{4}$/);
  const code = (await shown.textContent())!;
  await expect(page.getByText('Compare this code with the one shown where your agent runs.')).toBeVisible();

  // Readable at a glance, and the page fits a phone's width.
  expect(parseFloat(await shown.evaluate((e) => getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(48);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport!.width);

  const requests = (await offer(id)).requests;
  expect(requests).toHaveLength(2);
  expect(requests.find((r) => r.code === code)).toMatchObject({
    description: expect.stringMatching(/^Chrome on (Linux|Android|macOS|Windows)$/),
    address: '127.0.0.1',
  });

  await api('POST', '/pairings/approve', { code });
  await expect(page.getByRole('heading', { name: 'Paired' })).toBeVisible();
  await expect(otherPage.getByRole('alert')).toContainText('It was already used to pair a browser.');
  await other.close();

  // The secret stays in the fragment: no request, URL or frame the page sent carries it.
  expect(sent.length).toBeGreaterThan(0);
  for (const s of sent) {
    expect(s.includes(secret)).toBe(false);
    expect(s.includes(Buffer.from(fragment))).toBe(false);
  }

  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  const { connection } = await api<{ connection: string }>('POST', '/agents', {});
  const review = await api<{ link: string }>('POST', '/reviews', { working_dir: work, path: 'spec.md', agent_connection: connection });
  await page.getByRole('link', { name: 'What to do next' }).click();
  await expect(page.getByRole('heading', { name: 'S.H.I.T.' })).toBeVisible();
  await page.goto(review.link);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Spec' })).toBeVisible();
});

test('the first doc shared with no browser paired comes with a link that pairs the browser, then opens the review', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone pairs as a desktop does: the test above pairs on both');
  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  const agent = await McpSession.start(work, daemon.env);
  try {
    const { handle, link } = await agent.shareLink('spec.md');
    expect(new URL(link).pathname).toBe(`${LINE}/pair`);
    await page.goto(link);
    const shown = page.getByLabel('Code');
    await expect(shown).toHaveText(/^[0-9]{4}$/);
    // As the agent approves the code the user tells it.
    await shitWith(daemon.env, 'approve', (await shown.textContent())!);
    const id = await instanceId(Buffer.from(new URL(link).hash.slice(1), 'base64url').subarray(0, 65));
    await expect(page).toHaveURL(new URL(`${LINE}/i/${id}/r/${handle}`, link).href);
    await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Spec' })).toBeVisible();
  } finally {
    await agent.close();
  }
});

test('a review link opened on a browser that isn’t paired opens that review once the browser pairs through shit pair’s link', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone pairs as a desktop does: the first test pairs on both');
  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  const { connection } = await api<{ connection: string }>('POST', '/agents', {});
  const review = await api<{ link: string }>('POST', '/reviews', { working_dir: work, path: 'spec.md', agent_connection: connection });
  await page.goto(review.link);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();

  // The owner runs shit pair and opens its link in another tab.
  const pairing = await page.context().newPage();
  await pairing.goto((await createOffer()).link);
  const shown = pairing.getByLabel('Code');
  await expect(shown).toHaveText(/^[0-9]{4}$/);
  await api('POST', '/pairings/approve', { code: await shown.textContent() });
  await expect(pairing).toHaveURL(review.link);
  await expect(pairing.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Spec' })).toBeVisible();
});

// Links carry their line; one without, from before, is redirected to the line, its fragment kept.
test('a review link and a pairing link without a line end under the line, and the pairing link still pairs', async ({ page }) => {
  writeFileSync(path.join(work, 'spec.md'), '# Spec');
  const { connection } = await api<{ connection: string }>('POST', '/agents', {});
  const review = await api<{ link: string }>('POST', '/reviews', { working_dir: work, path: 'spec.md', agent_connection: connection });
  expect(new URL(review.link).pathname).toMatch(new RegExp(`^${LINE}/i/[^/]+/r/[^/]+$`));
  await page.goto(review.link.replace(`${LINE}/`, '/'));
  await expect(page).toHaveURL(review.link);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();

  const { link } = await createOffer();
  expect(new URL(link).pathname).toBe(`${LINE}/pair`);
  await page.goto(link.replace(`${LINE}/`, '/'));
  await expect(page).toHaveURL(link);
  const shown = page.getByLabel('Code');
  await expect(shown).toHaveText(/^[0-9]{4}$/);
  await api('POST', '/pairings/approve', { code: await shown.textContent() });
  await expect(page).toHaveURL(review.link);
  await expect(page.frameLocator('iframe.doc-frame').getByRole('heading', { name: 'Spec' })).toBeVisible();
});

test('a denied browser isn’t paired, so its review links say to pair', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a phone is denied as a desktop is: the first test pairs on both');
  const { link } = await createOffer();
  await page.goto(link);
  await expect(page.getByLabel('Code')).toHaveText(/^[0-9]{4}$/);
  await api('POST', '/pairings/deny', { code: await page.getByLabel('Code').textContent() });
  await expect(page.getByRole('heading', { name: 'Denied' })).toBeVisible();

  // It kept the instance key, and the instance answers its handshake that it isn't paired.
  const id = await instanceId(Buffer.from(new URL(link).hash.slice(1), 'base64url').subarray(0, 65));
  await page.goto(new URL(`${LINE}/i/${id}/r/abc123`, link).href);
  await expect(page.getByRole('heading', { name: 'Pair this browser first' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Run shit pair where your agent runs, or ask your agent to');

  // A link to no offer gets no answer.
  const unknown = new URL(link);
  unknown.hash = Buffer.concat([Buffer.from(unknown.hash.slice(1), 'base64url').subarray(0, 65), Buffer.alloc(32)]).toString('base64url');
  await page.goto(unknown.href);
  await expect(page.getByRole('heading', { name: "This link expired or isn't valid" })).toBeVisible();
});

// Each state is drawn in the look and feel's card: on paper under the
// header, the title in the display face, the code in the mono one, the steps numbered, within the page's
// width.
async function expectCard(page: Page, scheme: 'light' | 'dark', heading: string, { steps = 0, code = false } = {}) {
  const card = page.locator('.pair-card');
  await expect(card.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  if (code) await expect(card.getByLabel('Code')).toHaveText(/^[0-9]{4}$/);
  const look = await card.evaluate((el) => {
    const token = (name: string) => {
      const probe = document.createElement('div');
      probe.style.background = `var(--${name})`;
      document.body.append(probe);
      const colour = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return colour;
    };
    const font = (selector: string) => {
      const e = el.querySelector(selector);
      return e && getComputedStyle(e).fontFamily;
    };
    return {
      paper: token('paper'),
      surface: token('surface'),
      body: getComputedStyle(document.body).backgroundColor,
      card: getComputedStyle(el).backgroundColor,
      title: font('h1'),
      code: font('.code'),
      steps: [...el.querySelectorAll('ol.steps > li')].map((li) => getComputedStyle(li, '::before').content),
      below: el.getBoundingClientRect().top - document.querySelector('header')!.getBoundingClientRect().bottom,
      widths: [document.documentElement.scrollWidth, window.innerWidth],
    };
  });
  expect(look.paper).toBe(scheme === 'light' ? 'rgb(251, 250, 247)' : 'rgb(22, 21, 15)');
  expect(look.body).toBe(look.paper);
  expect(look.card).toBe(look.surface);
  expect(look.below).toBeGreaterThanOrEqual(0);
  expect(look.title).toMatch(/^"?Bricolage Grotesque/);
  if (code) expect(look.code).toMatch(/^"?JetBrains Mono/);
  expect(look.steps).toEqual(Array(steps).fill('counter(step)'));
  expect(look.widths[0]).toBe(look.widths[1]);
}

test('the marker swipe behind a wait loops, and is a still tint with reduced motion', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the swipe’s animation is a phone’s as a desktop’s');
  // Connecting lasts until the instance answers, which here it never does.
  await page.routeWebSocket(/\/pair\/channel/, () => {});
  await page.goto((await createOffer()).link);
  const swipe = page.getByRole('status').filter({ hasText: 'Connecting to shit…' }).locator('.busy-swipe');
  const look = () =>
    swipe.evaluate((el) => {
      const s = getComputedStyle(el);
      return { name: s.animationName, loop: s.animationIterationCount, duration: s.animationDuration, opacity: s.opacity, transform: s.transform };
    });
  expect(await look()).toMatchObject({ name: 'busy-swipe', loop: 'infinite', duration: '1.6s' });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await look()).toMatchObject({ name: 'none', opacity: '0.8', transform: 'none' });
});

const waitingCard = { steps: 2, code: true };
const newLinkCard = { steps: 2 };

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`in the ${scheme} scheme`, () => {
    test.use({ colorScheme: scheme });

    test('every state of the pair page is drawn in the app’s look', async ({ page, context, browser }) => {
      await page.goto(new URL(`${LINE}/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc123`, daemon.url).href);
      await expectCard(page, scheme, 'Pair this browser first', { steps: 4 });

      // Connecting lasts until the instance answers, which here it never does, then the link reads as expired.
      const unanswered = await context.newPage();
      let socket: WebSocketRoute | undefined;
      await unanswered.routeWebSocket(/\/pair\/channel/, (ws) => {
        socket = ws;
      });
      await unanswered.goto((await createOffer()).link);
      await expect(unanswered.getByRole('main').getByRole('status')).toHaveText('Connecting to shit…');
      await expectCard(unanswered, scheme, 'Pair this browser', { steps: 2 });
      await expect.poll(() => socket).toBeDefined();
      await socket!.close();
      await expectCard(unanswered, scheme, "This link expired or isn't valid", newLinkCard);
      await unanswered.close();

      await page.goto(new URL(`${LINE}/pair#not-a-link`, daemon.url).href);
      await expectCard(page, scheme, 'This link is broken');

      // Used: another browser was paired through the same link.
      const used = (await createOffer()).link;
      await page.goto(used);
      await expectCard(page, scheme, 'Pair this browser', waitingCard);
      const other = await browser.newContext();
      const otherPage = await other.newPage();
      await otherPage.goto(used);
      await expect(otherPage.getByLabel('Code')).toHaveText(/^[0-9]{4}$/);
      await api('POST', '/pairings/approve', { code: await otherPage.getByLabel('Code').textContent() });
      await expectCard(page, scheme, "This link can't be used", newLinkCard);
      await other.close();

      const answer = async (route: string) => {
        await page.goto((await createOffer()).link);
        await expectCard(page, scheme, 'Pair this browser', waitingCard);
        await api('POST', route, { code: await page.getByLabel('Code').textContent() });
      };
      await answer('/pairings/deny');
      await expectCard(page, scheme, 'Denied', newLinkCard);
      await answer('/pairings/approve');
      await expectCard(page, scheme, 'Paired');

      await page.goto((await createOffer()).link);
      await expectCard(page, scheme, 'Pair this browser', waitingCard);
      await daemon.stop();
      await expectCard(page, scheme, 'The connection to shit closed before an answer', newLinkCard);
    });
  });
}
