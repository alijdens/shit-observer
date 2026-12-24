import { expect, type Locator, type Page } from '@playwright/test';

import type { BlockKind } from '../src/editor/blockAt';
import { press, pressOverFrame, wordAt, wordIn } from './comments';

// Editing the review page's doc as the owner does, on a desktop and on a phone.

// Opens the block holding word, a paragraph unless kind says otherwise, in the editor's field and returns the
// field: with the block's pencil on a desktop; on a phone, with its Edit in the menu beside Comment, where a
// tap on the word selects.
export async function editBlock(page: Page, word: string, isMobile: boolean, kind: BlockKind = 'paragraph') {
  await pressEdit(page, word, isMobile, kind);
  const field = page.frameLocator('iframe.doc-frame').getByRole('textbox', { name: fieldName(kind) });
  await expect(field).toBeVisible();
  return field;
}

// Presses the Edit of the block holding word, whatever comes of it.
export async function pressEdit(page: Page, word: string, isMobile: boolean, kind: BlockKind = 'paragraph') {
  const options = page.getByRole('button', { name: 'Edit options' });
  const pencil = page.getByRole('button', { name: `Edit ${kind}` });
  await pointAt(page, word, isMobile ? 'tap' : 'hover', isMobile ? options : pencil);
  if (isMobile) {
    await pressOverFrame(options, isMobile);
    await press(page.getByRole('menuitem', { name: `Edit ${kind}` }), isMobile);
  } else {
    await pressOverFrame(pencil, isMobile);
  }
}

// Scrolls word near the top and taps or hovers it, until shows is visible.
async function pointAt(page: Page, word: string, how: 'tap' | 'hover', shows: Locator) {
  const { top } = await wordAt(page, word);
  await page.evaluate((y) => window.scrollBy(0, y - 100), top);
  const { holder, position } = await wordIn(page, word);
  // Again until the frame takes the pointer, which just drawn or scrolled it may not.
  await expect(async () => {
    await (how === 'tap' ? holder.tap({ position }) : holder.hover({ position }));
    await expect(shows).toBeVisible({ timeout: 1000 });
  }).toPass();
}

// Opens the field for new text after the block holding word and returns it: on a desktop, with Add here
// in the gap under its top-level block, from the keyboard; on a phone, with Add after in the menu beside
// Comment.
export async function addAfter(page: Page, word: string, isMobile: boolean) {
  const doc = page.frameLocator('iframe.doc-frame');
  if (isMobile) {
    const options = page.getByRole('button', { name: 'Edit options' });
    await pointAt(page, word, 'tap', options);
    await pressOverFrame(options, isMobile);
    await press(page.getByRole('menuitem', { name: 'Add after' }), isMobile);
  } else {
    const block = await doc.locator('#doc').evaluate((article, word) => [...article.children].findIndex((c) => c.textContent!.includes(word)), word);
    // The gap before the first block is the first.
    const add = doc.locator('.add-here').nth(block + 1).getByRole('button', { name: 'Add here' });
    await add.focus();
    await add.press('Enter');
  }
  const field = doc.getByRole('textbox', { name: fieldName('new text') });
  await expect(field).toBeFocused();
  return field;
}

export const editParagraph = (page: Page, word: string, isMobile: boolean) => editBlock(page, word, isMobile);

// The name of a block's field: the block's kind, as it reads or as its source.
export const fieldName = (kind: string) => new RegExp(`^${kind[0].toUpperCase()}${kind.slice(1)}(, Markdown source)?$`);

// What the owner types in, in the doc's field. This and the helpers below are all that know it is a textarea,
// or the rendered editor.
export const fieldText = (page: Page) => page.frameLocator('iframe.doc-frame').locator('.doc-editor :is(textarea, .doc-editor-rich-text)');

const rendered = (field: Locator) => field.evaluate((e) => e.tagName !== 'TEXTAREA');

// Replaces the field's text as typing does: the markdown in a textarea, the text in the rendered editor.
// inPlace neither focuses the field nor scrolls to it, in a textarea.
export async function typeInField(field: Locator, markdown: string, { inPlace = false } = {}) {
  if (!inPlace || (await rendered(field))) return field.fill(markdown);
  await field.evaluate((e: HTMLTextAreaElement, markdown) => {
    e.value = markdown;
    e.dispatchEvent(new Event('input', { bubbles: true }));
  }, markdown);
}

// Waits until the field holds the markdown, or the rendered editor its text.
export async function expectField(field: Locator, markdown: string | RegExp) {
  if (await rendered(field)) await expect(field).toHaveText(markdown);
  else await expect(field).toHaveValue(markdown);
}

// Selects the first word in the field, as a double click on it does, and types by over it.
export async function retypeWord(page: Page, field: Locator, word: string, by: string) {
  await field.evaluate((e, word) => {
    if (e instanceof HTMLTextAreaElement) {
      const i = e.value.indexOf(word);
      e.setSelectionRange(i, i + word.length);
      return;
    }
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(word);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + word.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
  }, word);
  // The rendered editor takes the selection as the browser tells it, with selectionchange.
  await field.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.keyboard.type(by);
}

// The field's selection, as offsets in its text.
export const fieldSelection = (field: Locator) => field.evaluate((e: HTMLTextAreaElement) => [e.selectionStart, e.selectionEnd]);

export const selectInField = (field: Locator, start: number, end = start) =>
  field.evaluate((e: HTMLTextAreaElement, [start, end]) => e.setSelectionRange(start, end), [start, end]);

// Saves what the field holds: a phone's Save is in the bar on the keyboard, a desktop's under the field.
export async function saveEdit(page: Page, isMobile: boolean) {
  if (isMobile) return press(page.getByRole('group', { name: 'Editing' }).getByRole('button', { name: 'Save' }), isMobile);
  await pressOverFrame(page.frameLocator('iframe.doc-frame').getByRole('button', { name: /^Save/ }), isMobile);
}
