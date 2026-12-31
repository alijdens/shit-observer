// The page a share link opens, with the instance's side of each join played here: a released shit shares nothing
// yet, so no daemon of these tests answers one.
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

import { toHex } from '../src/channel/bytes';
import { PROTOCOL_VERSION, type Transport } from '../src/channel/session';
import { sharingInstance, Standing, type SharingInstance } from '../src/joinTesting';
import { CloseCode } from '../src/protogen/shit/relay/v1/relay_pb';
import { expectCard } from './card';
import { LINE } from './line';
import { recordSent } from './sent';

type Answers = (t: Transport & { closeWith(code: number): void }) => unknown;

function transport(ws: WebSocketRoute) {
  const frames: Uint8Array[] = [];
  let wake = () => {};
  ws.onMessage((m) => {
    frames.push(new Uint8Array(m as Buffer));
    wake();
  });
  return {
    send: async (f: Uint8Array) => ws.send(Buffer.from(f)),
    receive: async () => {
      while (frames.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      return frames.shift()!;
    },
    close: () => void ws.close(),
    closeWith: (code: number) => void ws.close({ code }),
  };
}

const NOT_ASKED = { standing: Standing.NOT_ASKED };
const WAITING = { standing: Standing.WAITING, code: '0427' };
const IN = { standing: Standing.IN, review: 'PUBQAFNG' };

// An instance for page that answers each join as the latest call of joins says, and no other channel until
// channels says how.
async function shared(page: Page) {
  const instance = await sharingInstance();
  let join: Answers = () => {};
  let channel: Answers = () => {};
  await page.routeWebSocket(/\/join\/channel/, (ws) => void join(transport(ws)));
  await page.routeWebSocket(/\/i\/[^/]+\/channel/, (ws) => void channel(transport(ws)));
  return {
    instance,
    link: `${LINE}/join#${instance.fragment}`,
    joins: (answers: Answers) => void (join = answers),
    channels: (answers: Answers) => void (channel = answers),
  };
}

const answers = (instance: SharingInstance, answer: Parameters<SharingInstance['answer']>[1]): Answers => (t) => instance.answer(t, answer);

// Loads the page at link again, init scripts included: from the page itself, only the fragment would change.
async function openAnew(page: Page, link: string) {
  await page.goto('about:blank');
  await page.goto(link);
}

// As the browser does when the page is back on screen, for the page's next join.
const comeBack = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));

test('a guest gives a name, waits with a code, through a reload too, and is let into the review, the link’s secret sent nowhere', async ({ page }) => {
  const sent = recordSent(page);
  const logged: string[] = [];
  page.on('console', (m) => logged.push(m.text()));
  const { instance, link, joins } = await shared(page);
  joins(answers(instance, NOT_ASKED));
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Sam shared a review with you' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
  await expect(page).not.toHaveTitle(/Sam/);

  const names: (string | undefined)[] = [];
  joins(async (t) => names.push(await instance.answer(t, WAITING)));
  await page.getByLabel('Your name').fill('Ana');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Waiting for Sam' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Copy code 0 4 2 7' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Copy code 0 4 2 7' })).toBeVisible();
  await expect.poll(() => names).toEqual(['Ana', undefined]);

  joins(answers(instance, IN));
  await expect(async () => {
    await comeBack(page);
    await expect(page).toHaveURL(new RegExp(`${LINE}/i/${instance.id}/r/PUBQAFNG$`), { timeout: 200 });
  }).toPass();
  const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, history.state]));
  for (const holder of [kept, ...logged]) expect(holder).not.toContain(instance.fragment);

  expect(sent.length).toBeGreaterThan(0);
  for (const s of sent) {
    expect(s.includes(Buffer.from(instance.secret, 'hex'))).toBe(false);
    expect(s.includes(Buffer.from(instance.fragment))).toBe(false);
  }
  // Going back meets no page that has the link.
  await page.goBack();
  expect(page.url()).toBe('about:blank');
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`in the ${scheme} scheme`, () => {
    test.use({ colorScheme: scheme });

    test('what keeps the page from joining is drawn in the pair page’s look', async ({ page, context }) => {
      const { instance, link, joins } = await shared(page);
      const open = async (answer: Answers) => {
        joins(answer);
        await page.goto(link);
      };
      const closes = (code: number): Answers => async (t) => {
        await t.receive();
        t.closeWith(code);
      };

      await open(closes(CloseCode.LIMITED));
      await expectCard(page, scheme, 'Server busy');
      await open(closes(1000));
      await expectCard(page, scheme, 'The connection closed before an answer');
      await open(answers(instance, { standing: 99 as typeof Standing.IN }));
      await expectCard(page, scheme, 'This page is out of date');

      // As behind a relay that can't be reached: a daemon would say here that it carries no joins.
      await page.route('**/instance', (route) => route.abort());
      await page.addInitScript(() => {
        const Real = WebSocket;
        window.WebSocket = class extends Real {
          constructor(url: string | URL) {
            super(String(url).replace('/join/', '/nowhere/'));
          }
        };
      });
      await openAnew(page, link);
      await expectCard(page, scheme, 'Server unreachable');
      await context.setOffline(true);
      await page.getByRole('button', { name: 'Try again' }).click();
      await expectCard(page, scheme, 'No connection');
      await context.setOffline(false);
    });

    test('a page moved to another line that still doesn’t match, and one that can’t keep a key, are drawn in the pair page’s look', async ({ page }) => {
      const { instance, link, joins } = await shared(page);
      joins((t) => instance.speaks(t, PROTOCOL_VERSION + 1));
      // The mark a move leaves (src/lineMove.ts), so that the page stays.
      await page.addInitScript(() => sessionStorage.setItem('shit-moved-to', location.pathname));
      await page.goto(link);
      await expectCard(page, scheme, "This page and shit can't talk");

      await page.addInitScript(() => {
        IDBFactory.prototype.open = () => {
          throw new DOMException('denied', 'SecurityError');
        };
      });
      await openAnew(page, link);
      await expectCard(page, scheme, "This browser can't join");
    });

    test('what a guest wrote and didn’t send fits the page that says its access ended', async ({ page }) => {
      const { instance, link, joins, channels } = await shared(page);
      joins(answers(instance, IN));
      await page.addInitScript(() => localStorage.setItem('shit.guest-name', 'Ana'));
      await page.goto(link);
      // The review's page made its cache.
      await expect(page.getByText('Opening the review…')).toBeVisible();

      const [text, quote] = [`${'Three feels low on a train. '.repeat(20)}\n\n${'W'.repeat(300)}`, 'Retries '.repeat(40) + 'x'.repeat(300)];
      await page.evaluate(
        async ([name, text, quote]) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(name);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          const tx = db.transaction(['reviews', 'drafts'], 'readwrite');
          const entry = { review: 'PUBQAFNG', revision: 1n, docPath: 'spec.md', listening: true, ended: false, threads: [], others: [], openedAt: Date.now(), sharing: { guest: true } };
          tx.objectStore('reviews').put(entry);
          tx.objectStore('drafts').put({ replies: {}, comments: { c1: { anchor: { quote }, text } } }, 'PUBQAFNG');
          await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          });
          db.close();
        },
        [`shit-review-cache-${toHex(instance.instanceKey)}`, text, quote],
      );
      channels((t) => instance.knowsNot(t));
      await page.reload();
      await expectCard(page, scheme, "You can't open this review any more");
      const unsent = page.locator('.unsent li');
      await expect(unsent.locator('blockquote')).toHaveText(quote);
      await expect(unsent.locator('.unsent-text')).toHaveText(text);
      // Every word is within its box, not cut or running out of it.
      expect(await unsent.evaluate((el) => [...el.children].every((c) => c.scrollWidth <= c.clientWidth))).toBe(true);
    });

    test('joining, waiting, a dead link and each answer of the instance’s are drawn in the pair page’s look', async ({ page }) => {
      const { instance, link, joins, channels } = await shared(page);
      const open = async (answer: Answers) => {
        joins(answer);
        await page.goto(link);
      };

      await open(() => {});
      await expect(page.getByText('Connecting…')).toBeVisible();
      await expectCard(page, scheme, 'Joining a review');

      await page.goto(`${LINE}/join#not-a-link`);
      await expectCard(page, scheme, "This link doesn't work any more");
      await open(async (t) => {
        await t.receive();
        t.closeWith(CloseCode.OFFLINE);
      });
      await expectCard(page, scheme, "This review can't be reached");
      await open(answers(instance, { standing: Standing.FULL }));
      await expectCard(page, scheme, 'This review is full');
      await open(answers(instance, { standing: Standing.TOO_MANY_WAITING }));
      await expectCard(page, scheme, 'Too many people are waiting');
      await open((t) => instance.busy(t));
      await expectCard(page, scheme, 'Too many people are joining right now');

      // The longest name a person can have, of the widest letters.
      await open(answers(instance, { ...NOT_ASKED, ownerName: 'W'.repeat(60) }));
      await expectCard(page, scheme, `${'W'.repeat(60)} shared a review with you`);
      await open(answers(instance, { ...NOT_ASKED, asksOwner: false }));
      await expect(page.getByRole('button', { name: 'Open the review' })).toBeVisible();
      await expectCard(page, scheme, 'Sam shared a review with you');
      await open(answers(instance, NOT_ASKED));
      await page.getByRole('button', { name: 'Ask to join' }).click();
      await expect(page.getByRole('alert')).toHaveText('Type your name first.');
      await expectCard(page, scheme, 'Sam shared a review with you');

      joins(answers(instance, WAITING));
      await page.getByLabel('Your name').fill('W'.repeat(60));
      await page.getByRole('button', { name: 'Ask to join' }).click();
      await expectCard(page, scheme, 'Waiting for Sam', { steps: 2, code: true });
      await open(answers(instance, { standing: Standing.DENIED }));
      await expectCard(page, scheme, "Sam didn't let you in");

      channels((t) => instance.knowsNot(t));
      await open(answers(instance, IN));
      await expectCard(page, scheme, "You can't open this review any more");
    });
  });
}
