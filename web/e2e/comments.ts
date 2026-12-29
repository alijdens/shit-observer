import { expect, type Locator, type Page } from '@playwright/test';

import type { FromFrame } from '../src/frame/messages';

// Commenting on the review page's doc as the owner does, on a desktop and on a phone.

// Where a word of the doc is on the page.
export async function wordAt(page: Page, word: string) {
  const frame = (await page.locator('iframe.doc-frame').boundingBox())!;
  const r = await page.frameLocator('iframe.doc-frame').locator('body').evaluate((_, w) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(w);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + w.length);
      const b = range.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, top: b.top, left: b.left, right: b.right };
    }
    throw new Error(`no ${w} in the doc`);
  }, word);
  return { x: frame.x + r.x, y: frame.y + r.y, top: frame.y + r.top, left: frame.x + r.left, right: frame.x + r.right };
}

// The element of the doc holding a word, and where the word is in it. Input there just after the page or
// the frame moved may still go to the page instead of the frame: wait for it with mouseOver.
export async function wordIn(page: Page, word: string) {
  // The first, as in wordAt.
  const holder = page.frameLocator('iframe.doc-frame').getByText(word).first();
  const position = await holder.evaluate((el, w) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(w);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + w.length);
      const [b, box] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
      return { x: b.left + b.width / 2 - box.left, y: b.top + b.height / 2 - box.top };
    }
    throw new Error(`no ${w} in ${el.tagName}`);
  }, word);
  return { holder, position };
}

// Selects a word as the owner would, scrolled into view first: a double click on a desktop; on a phone,
// a long press on it, with the selection it makes while the finger is down, which headless Chrome doesn't
// make itself. Android sends no click once the finger is lifted. The double click waits until input at the
// word reaches the frame (mouseOver): one that lands on the page instead selects nothing, and no Comment
// is drawn.
export async function select(page: Page, word: string, isMobile: boolean) {
  const { top } = await wordAt(page, word);
  await page.evaluate((y) => window.scrollBy(0, y - 100), top);
  const { holder, position } = await wordIn(page, word);
  if (!isMobile) {
    const at = await mouseOver(holder, position);
    return page.mouse.dblclick(at.x, at.y);
  }
  const touch = { pointerType: 'touch', isPrimary: true, bubbles: true };
  await holder.dispatchEvent('pointerdown', touch);
  await page.frameLocator('iframe.doc-frame').locator('body').evaluate((_, w) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(w);
      if (i >= 0) return document.getSelection()!.setBaseAndExtent(n, i, n, i + w.length);
    }
  }, word);
  await holder.dispatchEvent('pointerup', touch);
}

// Comments on the selected word with text.
export async function comment(page: Page, quote: string, text: string, isMobile: boolean) {
  await pressOverFrame(page.getByRole('button', { name: 'Comment', exact: true }), isMobile);
  const composer = page.getByRole('form', { name: 'New comment' });
  await expect(composer.locator('.quote')).toHaveText(quote);
  await composer.getByRole('textbox', { name: 'Comment' }).fill(text);
  await press(sheetActions(page, composer, isMobile).getByRole('button', { name: 'Comment', exact: true }), isMobile);
}

// Where the buttons of a composer or a thread are: in it on a desktop, in the bottom bar on a phone.
export function sheetActions(page: Page, card: Locator, isMobile: boolean): Locator {
  return isMobile ? page.getByRole('navigation', { name: 'Threads' }) : card;
}

// The Unread stepper, which isn't there with nothing to read: one button on a phone.
export function unreadStepper(page: Page, isMobile: boolean): Locator {
  return isMobile ? page.getByRole('navigation', { name: 'Threads' }).getByRole('button', { name: /^Unread \d+$/ }) : page.getByRole('group', { name: 'Unread replies' });
}

// What steps on to the next unread thread.
export function nextUnread(page: Page, isMobile: boolean): Locator {
  const stepper = unreadStepper(page, isMobile);
  return isMobile ? stepper : stepper.getByRole('button', { name: 'Next unread' });
}

// Moves the mouse over something just drawn over the doc's frame, or in the frame just scrolled into view,
// at position in it or its middle, once input there reaches it, and returns where the mouse is. Chrome
// sends input to the frame, a process of its own, by where things were last drawn, so on a loaded machine
// input right after it's drawn or scrolled may still go to the frame under it, and input in the frame to
// the page. A mouse over it hovers it once input there reaches it.
async function mouseOver(locator: Locator, position?: { x: number; y: number }) {
  let at = { x: 0, y: 0 };
  await expect
    .poll(async () => {
      // In view as a click would scroll it, again if the page scrolled it away since. With a position, that
      // point: scrolling to an element taller than the window may leave it out of view.
      if (position) await locator.hover({ position });
      else await locator.scrollIntoViewIfNeeded();
      const box = await locator.boundingBox();
      if (!box) return false;
      const { x, y } = position ?? { x: box.width / 2, y: box.height / 2 };
      at = { x: box.x + x, y: box.y + y };
      await locator.page().mouse.move(at.x, at.y);
      return locator.evaluate((el) => el.matches(':hover'));
    })
    .toBe(true);
  return at;
}

// Presses something mouseOver can wait for, such as Comment at a new selection, or a link in the doc just
// after a move between files: a click is the mouse pressed where it is. Without a position (wordIn's, for a
// word), it aims at the middle of the box, which on a wrapped link misses it, so a link that could wrap on a
// phone needs a line of its own.
export async function pressOverFrame(locator: Locator, isMobile: boolean, position?: { x: number; y: number }) {
  await mouseOver(locator, position);
  if (isMobile) return locator.tap({ position });
  const { mouse } = locator.page();
  await mouse.down();
  await mouse.up();
}

// A click on a desktop, a tap on a phone.
export async function press(locator: Locator, isMobile: boolean) {
  await (isMobile ? locator.tap() : locator.click());
}

// Opens a thread with act, and waits until the page took the frame's answer to the reveal of its passage,
// which is when the page scrolls to the passage if it's out of view. On a loaded machine the frame answers
// late, and a scroll the test made meanwhile is taken back to the passage.
export async function openThread(page: Page, act: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as { revealAnswered?: Promise<void> };
    w.revealAnswered = new Promise((done) => {
      // After the page's own listener, added as it loaded the frame, has taken the answer.
      window.addEventListener('message', function answered(e: MessageEvent<FromFrame>) {
        if (e.data?.kind !== 'positions' || e.data.revealed === undefined) return;
        window.removeEventListener('message', answered);
        done();
      });
    });
  });
  await act();
  await page.evaluate(() => (window as unknown as { revealAnswered: Promise<void> }).revealAnswered);
}
