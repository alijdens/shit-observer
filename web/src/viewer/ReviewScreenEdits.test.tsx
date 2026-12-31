import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { Edit } from '../api/edits';
import type { EditDraft } from '../editor/draft';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { Author } from '../protogen/shit/app/v1/thread_pb';
import { PASSAGE_CHANGED } from './docEditor';
import { THIS_DEVICE } from './scriptedReview';
import { commentMessage, doc, editableScreen, frameReady, fromChip, fromFrame, lastChanges, lastRender, liveScreen, media, nextCall, phone, settle, threadMessage, versionChip, versionNews } from './screenTesting';
import { MARGIN_LEAVES_MS } from './useMarginButtons';

const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
// The agent's version after it: another paragraph changed.
const v3 = '# Spec\n\nFirst, revised.\n\nSecond.\n';
const SECOND = { start: v2.indexOf('Second.'), end: v2.indexOf('Second.') + 'Second.'.length };

interface ShownField {
  id: number;
  start: number;
  end: number;
  text: string;
  draft: string;
  state?: string;
  reason?: string;
  unfocused?: boolean;
  rendered?: boolean;
}

// The field the frame was last told to show, with its strip's state since; undefined once closed.
function field(posted: unknown[]): ShownField | undefined {
  let f: ShownField | undefined;
  for (const m of posted as ({ kind: string; edit?: ShownField; on?: boolean } & Partial<ShownField>)[]) {
    if (m.kind === 'edit-open') f = { ...(m as ShownField) };
    else if (m.kind === 'render') f = m.edit && { ...m.edit };
    else if (m.kind === 'edit-strip' && f) f = { ...f, state: m.state, reason: m.reason };
    else if (m.kind === 'edit-close' || (m.kind === 'edits' && !m.on)) f = undefined;
  }
  return f;
}

// The screen of r1 at v2, which takes edits, last shown at v2 unless lastShown says otherwise; Edit opened
// on "Second.".
async function editing(lastShown = doc(2n, v2)) {
  const screenOf = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown });
  screenOf.setProps({ editAt: { offset: SECOND.start + 2 } });
  return screenOf;
}

const save = (posted: unknown[], text: string) => fromFrame({ kind: 'edit-save', id: field(posted)!.id, text });
// The field once closed with Escape and opened again on its block, with the text the page kept, which
// the frame otherwise holds itself.
function reopened(posted: unknown[], setProps: ReturnType<typeof liveScreen>['setProps']) {
  fromFrame({ kind: 'edit-escape', id: field(posted)!.id });
  expect(field(posted)).toBeUndefined();
  act(() => setProps({ editAt: { offset: SECOND.start } }));
  return field(posted);
}
const toasts = () => document.querySelector('.toast-region');
// How many glows of a new version's passages the frame was asked for.
const glows = (posted: unknown[]) =>
  (posted as { kind: string; flash?: unknown }[]).filter((m) => m.kind === 'flash' || (m.kind === 'render' && m.flash)).length;
const owners = (number: bigint, content: string) => ({ ...doc(number, content), author: { by: 'owner' as const, device: THIS_DEVICE } });

describe('saving an edit', () => {
  it('sends the passage the block opened with, whatever versions came since, and shows the strip saving', async () => {
    const { review, posted } = await editing();
    expect(field(posted)).toMatchObject({ ...SECOND, text: 'Second.', draft: 'Second.' });
    // The agent's version moves nothing the field holds; the field stays, where its block is now.
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, v3) }));
    expect(field(posted)).toMatchObject({ start: v3.indexOf('Second.'), text: 'Second.' });

    save(posted, 'Second, edited.');
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 2n, range: SECOND, oldText: 'Second.', newText: 'Second, edited.' } satisfies Edit);
    expect(field(posted)).toMatchObject({ state: 'saving' });
  });

  // The agent's v3 since v2, last shown; the owner's save makes v4.
  const v4 = '# Spec\n\nFirst, revised.\n\nSecond, edited.\n';
  const seenAsTheOwners = async (review: ReturnType<typeof liveScreen>['review'], posted: unknown[]) => {
    expect(field(posted)).toBeUndefined();
    expect(toasts()).toBeEmptyDOMElement();
    // The agent's version is still new; the owner's own isn't, and the changes are the agent's alone.
    expect(versionChip()).toHaveTextContent('v4 · 1 new');
    expect(review.view.lastShown?.number).toBe(2n);
    // Neither glows nor is said as the agent's, as v3 was.
    expect(glows(posted)).toBe(1);
    expect(versionNews()).toHaveTextContent('v2 → v3');
    fromChip('Show the 1 change since you last looked');
    expect(lastChanges(posted)!.map((c) => [v4.slice(c.start, c.end), c.removed])).toEqual([['First, revised.\n', 'First.\n']]);
  };

  it('closes the field once saved, and counts the owner’s version as seen, the version arriving first', async () => {
    const { review, posted } = await editing();
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, v3) }));
    save(posted, 'Second, edited.');
    const call = await nextCall(review, 'editDoc');
    // The scripted instance sends the version before it answers.
    await settle(() => call.answer({ kind: 'saved', version: owners(4n, v4) }));
    await seenAsTheOwners(review, posted);
  });

  it('closes the field once saved, and counts the owner’s version as seen, the reply arriving first', async () => {
    const { review, posted } = await editing();
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, v3) }));
    save(posted, 'Second, edited.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'saved', version: owners(4n, v4) }, { event: false }));
    // Saved, its field stays until the page shows the version.
    expect(field(posted)).toMatchObject({ state: 'saving' });
    expect(toasts()).toBeEmptyDOMElement();
    await settle(() => review.event({ kind: 'docChanged', doc: owners(4n, v4) }));
    await seenAsTheOwners(review, posted);
  });

  it('counts the owner’s version as seen, and names who made the one before, when each follows versions of another file', async () => {
    const { review, posted } = await editing();
    const file = (n: bigint) => review.event({ kind: 'fileChanged', path: 'docs/plan.md', doc: doc(n, `# Plan v${n}`) });
    // Both come before the page renders.
    await settle(() => (file(3n), file(4n)));
    await settle(() => review.event({ kind: 'docChanged', doc: doc(5n, v3) }));
    expect(versionChip()).toHaveTextContent('v5 · 1 new');
    expect(versionNews()).toHaveTextContent('The agent changed the doc: v2 → v5, 1 passage changed.');
    await settle(() => file(6n));
    save(posted, 'Second, edited.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'saved', version: owners(7n, v4) }));
    // Counted without their list: the page followed v5 as the doc's, though the file's v6 came after.
    expect(versionChip()).toHaveTextContent('v7 · 1 new');
    expect(glows(posted)).toBe(1);
    expect(versionNews()).toHaveTextContent('v2 → v5');
  });

  it('marks the owner’s version as the one last shown when nothing else changed since', async () => {
    const { review, posted } = await editing();
    save(posted, 'Second, edited.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer());
    expect(field(posted)).toBeUndefined();
    expect(review.view.lastShown?.number).toBe(3n);
    expect(versionChip()).not.toHaveClass('new');
  });

  it('closes the field and shows the conflict thread when the edit went to the agent', async () => {
    const { review, posted } = await editing();
    save(posted, 'Second, mine.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'sentToAgent', thread: 9n }));
    expect(field(posted)).toBeUndefined();
    expect(screen.getByRole('article', { name: 'Edit conflict on “Second.”' })).toHaveClass('active');
    expect(toasts()).toBeEmptyDOMElement();
  });

  it('keeps the field open with the owner’s text when the edit conflicted, saying the passage changed', async () => {
    const { review, posted, setProps } = await editing();
    const { id } = field(posted)!;
    save(posted, 'Second, mine.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'conflict' }));
    expect(field(posted)).toMatchObject({ id, ...SECOND, state: 'refused', reason: PASSAGE_CHANGED });
    expect(reopened(posted, setProps)).toMatchObject({ draft: 'Second, mine.', state: 'refused' });
  });

  // The agent's v3 changed the passage, and the instance answers before the page has v3.
  const theirs = '# Spec\n\nFirst.\n\nSecond, theirs.\n';
  const THEIRS = { start: theirs.indexOf('Second, theirs.'), end: theirs.indexOf('Second, theirs.') + 'Second, theirs.'.length };

  it('reads the passage from the version a conflict names when the page doesn’t have it yet', async () => {
    const { review, posted } = await editing();
    save(posted, 'Second, mine.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'conflict', version: 3n, range: THEIRS }));
    const get = await nextCall(review, 'getVersion');
    expect(get.args).toEqual([3n]);
    await settle(() => get.answer(doc(3n, theirs)));
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, theirs) }));
    expect(field(posted)).toMatchObject({ ...THEIRS, text: 'Second, theirs.', draft: 'Second, mine.', state: 'refused', reason: PASSAGE_CHANGED });
  });

  it('keeps the field saying the passage changed when the version a conflict names can’t be fetched', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { review, posted } = await editing();
    const { id } = field(posted)!;
    save(posted, 'Second, mine.');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer({ kind: 'conflict', version: 3n, range: THEIRS }));
    const get = await nextCall(review, 'getVersion');
    await settle(() => get.refuse(ErrorCode.NOT_FOUND, 'no version 3'));
    expect(field(posted)).toMatchObject({ id, ...SECOND, state: 'refused', reason: PASSAGE_CHANGED });
    expect(logged).toHaveBeenCalled();
  });

  it('keeps the field and its text with the reason when the instance refused it, and saves again', async () => {
    const { review, posted, setProps } = await editing();
    const { id } = field(posted)!;
    save(posted, 'Second, too long.');
    const refused = await nextCall(review, 'editDoc');
    await settle(() => refused.refuse(ErrorCode.FAILED_PRECONDITION, 'The doc can be at most 1 MiB'));
    expect(field(posted)).toMatchObject({ id, state: 'refused', reason: 'The doc can be at most 1 MiB.' });
    expect(reopened(posted, setProps)).toMatchObject({ draft: 'Second, too long.', state: 'refused' });

    save(posted, 'Second, shorter.');
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toMatchObject({ baseVersion: 2n, oldText: 'Second.', newText: 'Second, shorter.' });
  });
});

// The seq of the last render the page sent, which the frame's reports name.
const seqOf = (posted: unknown[]) => (posted.filter((m) => (m as { kind: string }).kind === 'render').at(-1) as { seq: number }).seq;
const applied = (source: string, e: Edit) => source.slice(0, e.range.start) + e.newText + source.slice(e.range.end);

// The frame's report of the sentence a phone's tap selected.
const tap = (posted: unknown[], start: number, end: number) => {
  const at = { top: 40, left: 5, width: 60, height: 16 };
  fromFrame({ kind: 'selection', seq: seqOf(posted), selection: { start, end, rect: at, focus: at, handles: [] } });
};

describe('editing from a phone’s tap', () => {
  const KINDS = [
    '# A heading',
    'A paragraph. With two sentences.',
    '- an item\n- another item\n  - its own',
    '> a quote',
    '| a | b |\n| - | - |\n| a cell | c |',
    '```js\nconst code = 1;\n```',
    '```mermaid\ngraph TD; Start-->End\n```',
    '<div>raw markup</div>',
  ];
  const ALL = `${KINDS.join('\n\n')}\n`;

  it.each([
    ['heading', 'A heading', KINDS[0]],
    ['paragraph', 'With two sentences.', KINDS[1]],
    ['list item', 'another item', '- another item\n  - its own'],
    ['quote', 'a quote', KINDS[3]],
    ['table', 'a cell', KINDS[4]],
    ['code block', 'code = 1', KINDS[5]],
    ['diagram', 'Start', KINDS[6]],
    ['block', 'raw markup', KINDS[7]],
  ])('offers Edit %s in a menu beside Comment, which opens the whole block', async (kind, selected, block) => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, ALL), takesEdits: true }, { lastShown: doc(2n, ALL) });
    const at = ALL.indexOf(selected);
    tap(posted, at, at + selected.length);
    const options = document.querySelector<HTMLElement>('.comment-button')!;
    expect(within(options).getAllByRole('button').map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual(['Comment', 'Edit options']);
    expect(within(options).queryByRole('menu')).toBeNull();

    act(() => menuButton().click());
    expect(menuItems()).toEqual([`Edit ${kind}`, 'Add after']);
    act(() => screen.getByRole('menuitem', { name: `Edit ${kind}` }).click());
    expect(field(posted)).toMatchObject({ block: kind, start: ALL.indexOf(block), end: ALL.indexOf(block) + block.length, text: block, draft: block });
    expect(field(posted)).not.toHaveProperty('unfocused');
    expect(document.querySelector('.comment-button')).toBeNull();
  });

  it('shows the menu’s button pressed while it’s open, and a tap outside closes it, the selection kept', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(posted, SECOND.start, SECOND.end);
    expect(menuButton()).toHaveAttribute('aria-haspopup', 'menu');
    expect(menuButton()).toHaveAttribute('aria-expanded', 'false');
    act(() => menuButton().click());
    expect(menuButton()).toHaveAttribute('aria-expanded', 'true');
    expect(menuButton()).toHaveAttribute('aria-controls', screen.getByRole('menu').id);

    const sent = posted.length;
    act(() => document.querySelector<HTMLElement>('.tap-menu-backdrop')!.click());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(menuButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    expect(posted.slice(sent)).toEqual([]);

    // Closed for another selection.
    act(() => menuButton().click());
    tap(posted, v2.indexOf('First.'), v2.indexOf('First.') + 6);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // The window is 768 tall: Chrome's search panel may cover it from 648 down.
  it('puts the row above the selection where its menu wouldn’t fit below, the menu opening up', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    const select = (top: number) =>
      fromFrame({ kind: 'selection', seq: seqOf(posted), selection: { ...SECOND, rect: { top, left: 5, width: 30, height: 48 }, focus: { top: top + 16, left: 35, width: 0, height: 16 }, handles: [] } });
    const row = () => document.querySelector<HTMLElement>('.comment-button')!;
    select(462);
    expect(row().style.top).toBe('546px');
    act(() => menuButton().click());
    expect(screen.getByRole('menu')).not.toHaveClass('up');
    act(() => menuButton().click());
    select(463);
    expect(row().style.top).toBe('459px');
    act(() => menuButton().click());
    expect(screen.getByRole('menu')).toHaveClass('up');
    act(() => menuButton().click());

    // A window 360 tall, as a phone held sideways: the search panel's strip from 240 down, and the header
    // sticking 48 tall at the top. The menu fits on neither side of a selection from 55 to 153, and goes
    // where there's more room: below up to 104, above from 105.
    const header = document.querySelector<HTMLElement>('header[data-covers="top"]')!;
    const style = document.createElement('style');
    style.textContent = 'header.app-header { position: sticky; top: 0; }';
    document.head.append(style);
    onTestFinished(() => style.remove());
    const rect = vi.mocked(Element.prototype.getBoundingClientRect);
    const others = rect.getMockImplementation()!;
    rect.mockImplementation(function (this: Element) {
      return this === header ? new DOMRect(0, 0, 400, 48) : others.call(this);
    });
    const height = window.innerHeight;
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    act(() => {
      Object.defineProperty(window, 'innerHeight', { value: 360, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    select(104);
    expect(row().style.top).toBe('188px');
    select(105);
    expect(row().style.top).toBe('101px');
  });

  it('holds only Add after where the selection is in no block', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(posted, SECOND.start - 1, SECOND.end);
    act(() => menuButton().click());
    expect(menuItems()).toEqual(['Add after']);
  });

  it('puts the open field’s Cancel and Save in a bar in the bottom bar’s place, which stays with the keyboard open', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    const threads = () => screen.queryByRole('navigation', { name: 'Threads' });
    const bar = () => screen.queryByRole('group', { name: 'Editing' });
    const height = window.innerHeight;
    const windowTo = (h: number) =>
      act(() => {
        Object.defineProperty(window, 'innerHeight', { value: h, configurable: true });
        window.dispatchEvent(new Event('resize'));
      });
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    expect(posted).toContainEqual({ kind: 'edits', seq: seqOf(posted), on: true, bar: true });
    // The frame has the focus from the tap, with nothing in it to type in.
    act(() => document.querySelector<HTMLIFrameElement>('.doc-frame')!.focus());
    windowTo(height - 330);
    expect(threads()).toBeVisible();
    windowTo(height);

    tap(posted, SECOND.start, SECOND.end);
    act(() => menuButton().click());
    act(() => screen.getByRole('menuitem', { name: 'Edit paragraph' }).click());
    expect(threads()).not.toBeInTheDocument();
    expect(bar()).toHaveAttribute('data-covers', 'bottom');
    // Edited as it reads, as the frame is told: no preview to switch to.
    expect(field(posted)).toMatchObject({ rendered: true });
    expect(within(bar()!).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Save']);
    windowTo(height - 330);
    expect(bar()).toBeVisible();
    windowTo(height);

    act(() => within(bar()!).getByRole('button', { name: 'Save' }).click());
    expect(posted.at(-1)).toEqual({ kind: 'edit-press-save', seq: seqOf(posted), id: field(posted)!.id });
    save(posted, 'Second, typed.');
    expect(within(bar()!).getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(within(bar()!).getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('on a phone, opens a paragraph as its source in the source view, with the bar’s switch, and as it reads once the view is switched back', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    const viewAs = (name: 'Rendered' | 'Source') => act(() => within(screen.getAllByRole('group', { name: 'Show the doc' })[0]).getByRole('button', { name }).click());
    const draftSwitch = () => within(screen.getByRole('group', { name: 'Editing' })).queryByRole('group', { name: 'Show the draft' });
    viewAs('Source');
    tap(posted, SECOND.start, SECOND.end);
    act(() => menuButton().click());
    act(() => screen.getByRole('menuitem', { name: 'Edit paragraph' }).click());
    expect(field(posted)).not.toHaveProperty('rendered');
    expect(draftSwitch()).toBeInTheDocument();

    viewAs('Rendered');
    expect(field(posted)).toMatchObject({ rendered: true });
    expect(draftSwitch()).not.toBeInTheDocument();
  });

  it('gives the bar to an open sheet’s actions in place of the field’s Cancel and Save, but while the edit is being typed', async () => {
    phone();
    const thread = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]);
    const { posted } = await editableScreen([thread], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    const height = window.innerHeight;
    const windowTo = (h: number) =>
      act(() => {
        Object.defineProperty(window, 'innerHeight', { value: h, configurable: true });
        window.dispatchEvent(new Event('resize'));
      });
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    tap(posted, SECOND.start, SECOND.end);
    act(() => menuButton().click());
    act(() => screen.getByRole('menuitem', { name: 'Edit paragraph' }).click());
    fromFrame({ kind: 'highlight-click', id: 't7' });

    const buttons = (bar: HTMLElement) => within(bar).getAllByRole('button').map((b) => b.textContent);
    const threads = () => screen.getByRole('navigation', { name: 'Threads' });
    const editBar = () => screen.queryByRole('group', { name: 'Editing' });
    // Threads by its count.
    expect(buttons(threads())).toEqual(['1', 'Resolve', 'Reply']);
    expect(editBar()).not.toBeInTheDocument();
    // A reply being typed, with the edit still open.
    act(() => within(screen.getByRole('dialog', { name: 'Thread' })).getByRole('textbox', { name: 'Reply' }).focus());
    windowTo(height - 330);
    expect(buttons(threads())).toEqual(['Resolve', 'Reply']);
    expect(editBar()).not.toBeInTheDocument();
    // The edit being typed, in the doc's frame.
    act(() => document.querySelector<HTMLIFrameElement>('.doc-frame')!.focus());
    expect(buttons(editBar()!)).toEqual(['Cancel', 'Save']);
    expect(screen.queryByRole('navigation', { name: 'Threads' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Thread' })).toHaveClass('minimized', 'on-bar');
  });

  // A phone with two threads, and the sheet to open: one's, a new comment's composer, or their list from one's.
  const sheetScreen = async (name: 'Thread' | 'New comment' | 'All threads') => {
    phone();
    const threads = [7n, 8n].map((id) => threadMessage(id, [commentMessage(id, Author.OWNER, 'Why?')]));
    const { posted } = await editableScreen(threads, { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    const openSheet = () => {
      if (name !== 'New comment') {
        fromFrame({ kind: 'highlight-click', id: 't7' });
        if (name === 'All threads') act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
        return;
      }
      tap(posted, v2.indexOf('First.'), v2.indexOf('First.') + 'First.'.length);
      act(() => screen.getByRole('button', { name: 'Comment' }).click());
    };
    const edit = (item = 'Edit paragraph') => {
      tap(posted, SECOND.start, SECOND.end);
      act(() => menuButton().click());
      act(() => screen.getByRole('menuitem', { name: item }).click());
    };
    return { posted, openSheet, edit, sheet: () => screen.getByRole('dialog', { name }) };
  };
  const cancel = () => act(() => screen.getByRole('button', { name: 'Cancel' }).click());

  it.each([
    { name: 'Thread', then: 'comes back once the edit closes', presses: [], minimized: false },
    { name: 'Thread', then: 'stays as the owner leaves it, expanded and minimized again', presses: ['Expand', 'Minimize'], minimized: true },
    { name: 'Thread', then: 'comes back after a step to the next thread', presses: ['Next'], minimized: false },
    { name: 'New comment', then: 'comes back once the edit closes', presses: [], minimized: false },
    { name: 'All threads', then: 'comes back however the owner leaves it', presses: ['Expand', 'Minimize'], minimized: false },
  ] as const)('minimizes an open $name sheet as the edit is typed in, which $then', async ({ name, presses, minimized }) => {
    const { openSheet, edit, sheet } = await sheetScreen(name);
    const height = window.innerHeight;
    const windowTo = (h: number) =>
      act(() => {
        Object.defineProperty(window, 'innerHeight', { value: h, configurable: true });
        window.dispatchEvent(new Event('resize'));
      });
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    edit();
    openSheet();
    expect(sheet()).not.toHaveClass('minimized');
    expect(sheet()).toHaveClass('on-bar');

    act(() => document.querySelector<HTMLIFrameElement>('.doc-frame')!.focus());
    windowTo(height - 330);
    expect(sheet()).toHaveClass('minimized');
    for (const press of presses) act(() => within(sheet()).getByRole('button', { name: press }).click());
    cancel();

    expect(sheet().classList.contains('minimized')).toBe(minimized);
    if (name !== 'All threads') return;
    // The next edit, not typed in yet.
    windowTo(height);
    edit();
    expect(sheet()).toHaveClass('on-bar');
    expect(sheet()).not.toHaveClass('minimized');
  });

  it.each([
    { name: 'Thread', item: 'Edit paragraph' },
    { name: 'Thread', item: 'Add after' },
    { name: 'New comment', item: 'Edit paragraph' },
  ] as const)('brings back the $name sheet that the tap offering $item minimized', async ({ name, item }) => {
    const { openSheet, edit, sheet } = await sheetScreen(name);
    openSheet();
    edit(item);
    expect(sheet()).toHaveClass('minimized');

    cancel();

    expect(sheet()).not.toHaveClass('minimized');
  });

  it.each(['the owner', 'a selection dropped since'])('leaves a sheet minimized by %s', async (by) => {
    const { posted, openSheet, edit, sheet } = await sheetScreen('Thread');
    openSheet();
    if (by === 'the owner') act(() => within(sheet()).getByRole('button', { name: 'Minimize' }).click());
    else {
      tap(posted, v2.indexOf('First.'), v2.indexOf('First.') + 'First.'.length);
      fromFrame({ kind: 'selection', seq: seqOf(posted), selection: null });
    }

    edit();
    cancel();

    expect(sheet()).toHaveClass('minimized');
  });

  it('lifts the bar over a keyboard the browser shows the window under, as Safari does', async () => {
    phone();
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height: window.innerHeight, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    onTestFinished(() => void delete (window as { visualViewport?: unknown }).visualViewport);
    const show = (height: number) =>
      act(() => {
        vv.height = height;
        vv.dispatchEvent(new Event('resize'));
      });
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(posted, SECOND.start, SECOND.end);
    act(() => menuButton().click());
    act(() => screen.getByRole('menuitem', { name: 'Edit paragraph' }).click());
    const bar = screen.getByRole('group', { name: 'Editing' });
    expect(bar.style.bottom).toBe('');
    show(window.innerHeight - 330);
    expect(bar.style.bottom).toBe('330px');
    // A toolbar's gap is no keyboard.
    show(window.innerHeight - 60);
    expect(bar.style.bottom).toBe('');
  });

  it('closes the field with the bar’s Cancel, the bottom bar back', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(posted, SECOND.start, SECOND.end);
    act(() => menuButton().click());
    act(() => screen.getByRole('menuitem', { name: 'Edit paragraph' }).click());
    act(() => screen.getByRole('button', { name: 'Cancel' }).click());
    expect(field(posted)).toBeUndefined();
    expect(screen.queryByRole('group', { name: 'Editing' })).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Threads' })).toBeVisible();
  });

  it('leaves the field’s strip its Cancel and Save on a desktop', async () => {
    const { posted } = await editing();
    expect(field(posted)).toMatchObject(SECOND);
    expect(posted).toContainEqual({ kind: 'edits', seq: seqOf(posted), on: true });
    expect(posted).not.toContainEqual(expect.objectContaining({ kind: 'edits', bar: true }));
    expect(screen.queryByRole('group', { name: 'Editing' })).toBeNull();
  });
});

// The tap's button that opens its menu of edits, and that menu's items.
// Whether the frame was last told to show the preview under the field.
const previewing = (posted: unknown[]) => (posted.filter((m) => (m as { kind: string }).kind === 'edits').at(-1) as { preview?: boolean }).preview === true;

const menuButton = () => screen.getByRole('button', { name: 'Edit options' });

describe('the draft’s preview', () => {
  const forget = () => onTestFinished(() => localStorage.clear());

  it('is off until Preview on the strip turns it on, and is remembered for the next review', async () => {
    forget();
    const first = await editing();
    expect(previewing(first.posted)).toBe(false);
    // One about a field that closed since is nothing's.
    fromFrame({ kind: 'edit-preview', id: field(first.posted)!.id + 1, on: true });
    expect(previewing(first.posted)).toBe(false);
    fromFrame({ kind: 'edit-preview', id: field(first.posted)!.id, on: true });
    expect(previewing(first.posted)).toBe(true);
    first.unmount();

    const second = await editing();
    expect(previewing(second.posted)).toBe(true);
    fromFrame({ kind: 'edit-preview', id: field(second.posted)!.id, on: false });
    expect(previewing(second.posted)).toBe(false);
    second.unmount();

    expect(previewing((await editing()).posted)).toBe(false);
  });

  it('on a phone, is the bar’s Source / Preview switch, whose press leaves the focus in the field, with the same memory', async () => {
    forget();
    phone();
    // A block that opens as its source.
    const withCode = `${v2}\n\`\`\`\nconst a = 1;\n\`\`\`\n`;
    const code = withCode.indexOf('const');
    const open = async () => {
      const screenOf = await editableScreen([], { doc: doc(2n, withCode), takesEdits: true }, { lastShown: doc(2n, withCode) });
      tap(screenOf.posted, code, code + 5);
      act(() => menuButton().click());
      act(() => screen.getByRole('menuitem', { name: 'Edit code block' }).click());
      expect(field(screenOf.posted)).not.toHaveProperty('rendered');
      return screenOf;
    };
    // The header's switch has a Source too.
    const button = (name: string) => within(screen.getByRole('group', { name: 'Show the draft' })).getByRole('button', { name });
    const source = () => button('Source');
    const preview = () => button('Preview');

    const first = await open();
    let posted = first.posted;
    expect(source()).toHaveAttribute('aria-pressed', 'true');
    expect(preview()).toHaveAttribute('aria-pressed', 'false');
    // Prevented, so the field keeps the focus and the keyboard stays open.
    expect(fireEvent.mouseDown(preview())).toBe(false);
    act(() => preview().click());
    expect(preview()).toHaveAttribute('aria-pressed', 'true');
    expect(previewing(posted)).toBe(true);
    expect(fireEvent.mouseDown(source())).toBe(false);
    first.unmount();

    posted = (await open()).posted;
    expect(preview()).toHaveAttribute('aria-pressed', 'true');
    expect(previewing(posted)).toBe(true);
    act(() => source().click());
    expect(previewing(posted)).toBe(false);
  });
});
const menuItems = () => screen.getAllByRole('menuitem').map((b) => b.textContent);

describe('adding text', () => {
  const FIRST_END = v2.indexOf('First.') + 'First.'.length;
  const SECOND_END = SECOND.end;

  it.each([
    ['the start of the doc, before its first block', 0, 0, 'New.\n\n', 'New.\n\n# Spec\n\nFirst.\n\nSecond.\n'],
    ['the middle, between two blocks', SECOND.start, FIRST_END, '\n\nNew.', '# Spec\n\nFirst.\n\nNew.\n\nSecond.\n'],
    ['the end, after the last block', v2.length, SECOND_END, '\n\nNew.', '# Spec\n\nFirst.\n\nSecond.\n\nNew.\n'],
  ])('at %s opens an empty field there, and saves an insertion with its blank lines', async (_, offset, at, newText, after) => {
    const { review, posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    fromFrame({ kind: 'add', seq: seqOf(posted), offset });
    const f = field(posted);
    expect(f).toMatchObject({ start: at, end: at, text: '', draft: '' });
    expect(f).not.toHaveProperty('block');

    save(posted, 'New.');
    const call = await nextCall(review, 'editDoc');
    const edit = call.args[0] as Edit;
    expect(edit).toEqual({ baseVersion: 2n, range: { start: at, end: at }, oldText: '', newText } satisfies Edit);
    expect(applied(v2, edit)).toBe(after);
  });

  it('takes no add about a render the page has moved on from, nor past the doc’s end', async () => {
    const { posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    fromFrame({ kind: 'add', seq: seqOf(posted) - 1, offset: 0 });
    fromFrame({ kind: 'add', seq: seqOf(posted), offset: v2.length + 1 });
    expect(field(posted)).toBeUndefined();
  });

  it('isn’t offered where the instance takes no edits', () => {
    const { posted } = liveScreen([], { doc: doc(2n, v2) }, { lastShown: doc(2n, v2) });
    fromFrame({ kind: 'add', seq: seqOf(posted), offset: 0 });
    expect(field(posted)).toBeUndefined();
  });

  it('on a phone, is a tap’s option in the menu beside Comment, after the tapped block', async () => {
    phone();
    const { review, posted } = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(posted, v2.indexOf('First.'), FIRST_END);
    act(() => menuButton().click());
    expect(menuItems()).toEqual(['Edit paragraph', 'Add after']);

    act(() => screen.getByRole('menuitem', { name: 'Add after' }).click());
    expect(field(posted)).toMatchObject({ start: FIRST_END, end: FIRST_END, text: '' });
    expect(document.querySelector('.comment-button')).toBeNull();
    save(posted, 'New.');
    const call = await nextCall(review, 'editDoc');
    expect(applied(v2, call.args[0] as Edit)).toBe('# Spec\n\nFirst.\n\nNew.\n\nSecond.\n');
  });

  it('on a phone, after a tapped list item, is a new item of its list, starting with the next marker', async () => {
    phone();
    const list = '# Spec\n\n1. One.\n2. Two.\n3. Three.\n';
    const { review, posted } = await editableScreen([], { doc: doc(2n, list), takesEdits: true }, { lastShown: doc(2n, list) });
    tap(posted, list.indexOf('One.'), list.indexOf('One.') + 4);
    act(() => menuButton().click());
    expect(menuItems()).toEqual(['Edit list item', 'Add after']);

    act(() => screen.getByRole('menuitem', { name: 'Add after' }).click());
    const after = list.indexOf('One.') + 4;
    expect(field(posted)).toMatchObject({ start: after, end: after, text: '', draft: '2. ' });
    save(posted, '2. New.');
    const call = await nextCall(review, 'editDoc');
    expect(applied(list, call.args[0] as Edit)).toBe('# Spec\n\n1. One.\n2. New.\n3. Two.\n4. Three.\n');
  });

  it('on a phone, offers only Comment where the instance takes no edits; on a desktop, Comment alone', async () => {
    phone();
    const { posted, unmount } = liveScreen([], { doc: doc(2n, v2) }, { lastShown: doc(2n, v2) });
    tap(posted, v2.indexOf('First.'), FIRST_END);
    expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Edit|Add)/ })).not.toBeInTheDocument();
    unmount();

    media({ wide: true });
    const desktop = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    tap(desktop.posted, v2.indexOf('First.'), FIRST_END);
    expect(screen.getByRole('button', { name: /^Comment/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Edit|Add)/ })).not.toBeInTheDocument();
  });

  it('saves new lines in any field as new blocks, the doc holding the text as typed', async () => {
    const { review, posted } = await editing();
    const typed = 'Second.\n\n- a new item\n\nThird, new.';
    save(posted, typed);
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toMatchObject({ range: SECOND, oldText: 'Second.', newText: typed });
    await settle(() => call.answer());
    expect(lastRender(posted)!.source).toBe(`# Spec\n\nFirst.\n\n${typed}\n`);
  });
});

describe('opening a block from the doc', () => {
  const source = '# Spec\n\nFirst.\n\n- one\n- two\n';
  const FIRST = source.indexOf('First.');
  const screenAt = (over = {}) => editableScreen([], { doc: doc(2n, source), takesEdits: true, ...over }, { lastShown: doc(2n, source) });
  const rect = { top: 60, left: 0, width: 600, height: 27 };
  const mouse = (posted: unknown[], over: boolean) => fromFrame({ kind: 'pointed', seq: seqOf(posted), over, id: null, line: null });
  const hover = (posted: unknown[], offset: number, seq = seqOf(posted)) => {
    mouse(posted, true);
    fromFrame({ kind: 'hover', seq, block: { offset, rect }, gap: null, focused: null, moved: 'mouse' });
  };
  const unhover = (posted: unknown[]) => {
    mouse(posted, false);
    fromFrame({ kind: 'hover', seq: seqOf(posted), block: null, gap: null, focused: null });
  };
  const pencil = () => screen.queryByRole('button', { name: /^Edit / });
  // Hidden from assistive technology, which has the frame's button.
  const plus = () => document.querySelector<HTMLElement>('.add-button');
  const margin = () => document.querySelector('.edit-margin')!;
  const frameE = (posted: unknown[], offset: number) => fromFrame({ kind: 'edit', seq: seqOf(posted), offset });
  const pageE = (target: Element = document.body, over: KeyboardEventInit = {}) => act(() => void fireEvent.keyDown(target, { key: 'e', ...over }));
  const select = (posted: unknown[], start: number, end: number) => {
    const at = { top: 60, left: 5, width: 60, height: 16 };
    fromFrame({ kind: 'selection', seq: seqOf(posted), selection: { start, end, rect: at, focus: at, handles: [] } });
  };

  it('shows a pencil level with the block under the mouse, named for it, which opens it', async () => {
    const { posted } = await screenAt();
    expect(pencil()).not.toBeInTheDocument();
    hover(posted, source.indexOf('two'));
    expect(pencil()).toHaveAccessibleName('Edit list item');
    hover(posted, FIRST);
    expect(pencil()).toHaveAccessibleName('Edit paragraph');
    expect(margin()).toHaveStyle({ top: '60px', height: '27px' });

    act(() => pencil()!.click());
    expect(field(posted)).toMatchObject({ start: FIRST, end: FIRST + 6, text: 'First.', block: 'paragraph' });
    expect(pencil()).not.toBeInTheDocument();
    // Nor once the field closes, until the mouse is over a block again.
    fromFrame({ kind: 'edit-cancel', id: field(posted)!.id });
    expect(pencil()).not.toBeInTheDocument();
    hover(posted, FIRST);
    expect(pencil()).toBeInTheDocument();
  });

  it('keeps the pencil while the mouse is beside the block, and takes it away a moment after it left both', async () => {
    const { posted } = await screenAt();
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const wait = () => act(() => void vi.advanceTimersByTime(MARGIN_LEAVES_MS));
    const left = () => posted.filter((m) => (m as { kind: string }).kind === 'mouse-left').length;
    hover(posted, FIRST);
    // Into the margin, over the doc again, which Chrome tells the page nothing of, and back into it.
    for (const times of [1, 2]) {
      act(() => void fireEvent.pointerMove(margin()));
      expect(left()).toBe(times);
      unhover(posted);
      wait();
      expect(pencil()).toBeInTheDocument();
      if (times === 1) hover(posted, FIRST);
    }
    // Over the doc, whose report comes after the mouse left the margin where the browser does tell.
    act(() => void fireEvent.pointerLeave(margin()));
    hover(posted, FIRST);
    wait();
    expect(pencil()).toBeInTheDocument();
    act(() => void fireEvent.pointerMove(document.body));
    expect(left()).toBe(3);
    unhover(posted);
    expect(pencil()).toBeInTheDocument();
    wait();
    expect(pencil()).not.toBeInTheDocument();
    act(() => void fireEvent.pointerMove(document.body));
    expect(left()).toBe(3);
  });

  describe('the “+” of a gap', () => {
    const gapAt = (offset: number, middle: number) => ({ offset, middle, top: middle - 8, bottom: middle + 8 });
    const FIRST_GAP = gapAt(FIRST, 52);
    const LIST_GAP = gapAt(source.indexOf('- one'), 95);
    const block = { offset: FIRST, rect };
    const report = (posted: unknown[], over: object) => fromFrame({ kind: 'hover', seq: seqOf(posted), block: null, gap: null, focused: null, ...over });
    const wait = () => act(() => void vi.advanceTimersByTime(MARGIN_LEAVES_MS));
    const shown = () => [pencil() && 'pencil', plus() && 'plus'].filter(Boolean);
    const fake = () => {
      vi.useFakeTimers();
      onTestFinished(() => void vi.useRealTimers());
    };

    it('shows level with the gap under the mouse, in the pencil’s place, and adds there', async () => {
      const { posted } = await screenAt();
      hover(posted, FIRST);
      expect(shown()).toEqual(['pencil']);
      report(posted, { gap: FIRST_GAP, moved: 'mouse' });
      expect(shown()).toEqual(['plus']);
      expect(margin()).toHaveStyle({ top: '44px', height: '16px' });
      expect(plus()).toHaveStyle({ top: '8px' });
      expect(plus()).toHaveAttribute('title', 'Add here');
      expect(plus()).not.toHaveAttribute('data-focused');
      hover(posted, FIRST);
      expect(shown()).toEqual(['pencil']);

      report(posted, { gap: FIRST_GAP, moved: 'mouse' });
      act(() => plus()!.click());
      expect(field(posted)).toMatchObject({ start: FIRST - 2, end: FIRST - 2, text: '' });
      expect(shown()).toEqual([]);
    });

    it('stays while the mouse is in the margin level with the gap, and goes a moment after it left', async () => {
      const { posted } = await screenAt();
      fake();
      report(posted, { gap: FIRST_GAP, moved: 'mouse' });
      act(() => void fireEvent.pointerMove(margin()));
      unhover(posted);
      wait();
      expect(shown()).toEqual(['plus']);
      act(() => void fireEvent.pointerLeave(margin()));
      wait();
      expect(shown()).toEqual([]);
    });

    it('is out of the Tab order, and keeps the focus where it was as it’s pressed', async () => {
      const { posted } = await screenAt();
      report(posted, { focused: FIRST_GAP, moved: 'focus' });
      expect(plus()).toHaveAttribute('tabindex', '-1');
      expect(plus()).toHaveAttribute('aria-hidden', 'true');
      expect(plus()).toHaveAttribute('data-focused');
      expect(fireEvent.mouseDown(plus()!)).toBe(false);
    });

    it('of the focus or the mouse, whichever moved last has its button, and the other’s shows once that one is on nothing', async () => {
      const { posted } = await screenAt();
      fake();
      const top = () => (plus() ? plus()!.parentElement!.style.top : undefined);
      report(posted, { block, moved: 'mouse' });
      report(posted, { block, focused: LIST_GAP, moved: 'focus' });
      expect(shown()).toEqual(['plus']);
      expect(top()).toBe('87px');
      // The doc moved, and neither of them.
      report(posted, { block, focused: { ...LIST_GAP, top: 90 } });
      expect(shown()).toEqual(['plus']);
      expect(top()).toBe('90px');

      report(posted, { block, focused: LIST_GAP, moved: 'mouse' });
      expect(shown()).toEqual(['pencil']);
      report(posted, { gap: FIRST_GAP, focused: LIST_GAP, moved: 'mouse' });
      expect(top()).toBe('44px');
      expect(plus()).not.toHaveAttribute('data-focused');
      // The mouse leaves the doc.
      report(posted, { focused: LIST_GAP });
      wait();
      expect(top()).toBe('87px');
      expect(plus()).toHaveAttribute('data-focused');

      // The focus leaves its gap.
      report(posted, { block, focused: LIST_GAP, moved: 'mouse' });
      report(posted, { block, focused: FIRST_GAP, moved: 'focus' });
      expect(shown()).toEqual(['plus']);
      report(posted, { block });
      expect(shown()).toEqual(['pencil']);
    });

    it('gives way to the pencil as the mouse moves in the margin beside its block', async () => {
      const { posted } = await screenAt();
      fake();
      report(posted, { block, moved: 'mouse' });
      act(() => void fireEvent.pointerMove(margin()));
      report(posted, { focused: LIST_GAP, moved: 'focus' });
      wait();
      expect(shown()).toEqual(['plus']);
      act(() => void fireEvent.pointerMove(margin()));
      expect(shown()).toEqual(['pencil']);
      // The focus goes on to another gap.
      report(posted, { focused: FIRST_GAP, moved: 'focus' });
      expect(shown()).toEqual(['plus']);
    });

    it('stays by the gap with the focus across a new version, once the frame says where it is there', async () => {
      const { review, posted } = await screenAt();
      report(posted, { block, focused: LIST_GAP, moved: 'focus' });
      await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, `Intro.\n\n${source}`) }));
      expect(shown()).toEqual([]);
      report(posted, { block, focused: gapAt(LIST_GAP.offset + 8, 140) });
      expect(shown()).toEqual(['plus']);
    });
  });

  it('opens the block holding the selection or caret on E in the doc, and the selection’s on E in the page', async () => {
    const { posted } = await screenAt();
    frameE(posted, source.indexOf('two'));
    expect(field(posted)).toMatchObject({ text: '- two', block: 'list item' });
    fromFrame({ kind: 'edit-cancel', id: field(posted)!.id });

    pageE();
    expect(field(posted)).toBeUndefined();
    // Made from the end of the heading's text.
    select(posted, source.indexOf('\n\nFirst'), FIRST + 3);
    pageE(document.body, { ctrlKey: true });
    const box = document.body.appendChild(document.createElement('textarea'));
    onTestFinished(() => box.remove());
    pageE(box);
    expect(field(posted)).toBeUndefined();
    pageE();
    expect(field(posted)).toMatchObject({ text: 'First.' });
  });

  it('takes nothing about a render the page has moved on from, nor past the doc’s end', async () => {
    const { review, posted } = await screenAt();
    hover(posted, FIRST, seqOf(posted) - 1);
    hover(posted, source.length + 1);
    fromFrame({ kind: 'edit', seq: seqOf(posted) - 1, offset: FIRST });
    frameE(posted, source.length + 1);
    expect(pencil()).not.toBeInTheDocument();
    expect(field(posted)).toBeUndefined();

    hover(posted, FIRST);
    expect(pencil()).toBeInTheDocument();
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, `Intro.\n\n${source}`) }));
    expect(pencil()).not.toBeInTheDocument();
  });

  // Neither the pencil, the "+" nor E, whatever the frame says.
  const opensNothing = (posted: unknown[]) => {
    hover(posted, FIRST);
    expect(pencil()).not.toBeInTheDocument();
    const gap = { offset: FIRST, middle: 52, top: 44, bottom: 60 };
    fromFrame({ kind: 'hover', seq: seqOf(posted), block: null, gap, focused: gap, moved: 'mouse' });
    expect(plus()).not.toBeInTheDocument();
    frameE(posted, FIRST);
    select(posted, FIRST, FIRST + 3);
    pageE();
    expect(field(posted)).toBeUndefined();
  };

  it('isn’t offered where the instance takes no edits', async () => {
    const { posted } = await screenAt({ takesEdits: false });
    opensNothing(posted);
  });

  const viewAs = (name: 'Rendered' | 'Source') => act(() => screen.getByRole('button', { name }).click());
  // Whether the frame was last told the doc takes edits, which its gaps' buttons go by.
  const editsOn = (posted: unknown[]) => (posted as { kind: string; on?: boolean }[]).filter((m) => m.kind === 'edits').at(-1)?.on;

  it('offers the pencil and E in the source view as in the rendered one', async () => {
    const { posted } = await screenAt();
    viewAs('Source');
    expect(lastRender(posted)).toMatchObject({ view: 'source' });
    expect(editsOn(posted)).toBe(true);
    hover(posted, FIRST);
    expect(pencil()).toHaveAccessibleName('Edit paragraph');
    act(() => pencil()!.click());
    expect(field(posted)).toMatchObject({ text: 'First.', block: 'paragraph' });
    fromFrame({ kind: 'edit-cancel', id: field(posted)!.id });

    frameE(posted, source.indexOf('two'));
    expect(field(posted)).toMatchObject({ text: '- two', block: 'list item' });
    fromFrame({ kind: 'edit-cancel', id: field(posted)!.id });
    select(posted, FIRST, FIRST + 3);
    pageE();
    expect(field(posted)).toMatchObject({ text: 'First.' });
  });

  it('offers Edit from a phone’s tap in the source view, named for the block', async () => {
    phone();
    const { posted } = await screenAt();
    // The switch is in ⋯ on a phone, and the header's too in jsdom.
    viewAs('Source');
    select(posted, source.indexOf('two'), source.indexOf('two') + 3);
    act(() => screen.getByRole('button', { name: 'Edit options' }).click());
    act(() => screen.getByRole('menuitem', { name: 'Edit list item' }).click());
    expect(field(posted)).toMatchObject({ text: '- two', block: 'list item' });
  });

  it('keeps the field open, with its draft, as the views are switched', async () => {
    const { posted } = await screenAt();
    frameE(posted, FIRST);
    const { id } = field(posted)!;
    fromFrame({ kind: 'edit-draft', id, text: 'First, typed.' });
    for (const [name, view] of [
      ['Source', 'source'],
      ['Rendered', 'rendered'],
    ] as const) {
      viewAs(name);
      expect(lastRender(posted)).toMatchObject({ view });
      expect(field(posted)).toMatchObject({ id, start: FIRST, draft: 'First, typed.' });
    }
  });

  it('isn’t offered while Show changes is on, its highlights hidden or not, in either view', async () => {
    phone();
    const { posted } = await editableScreen([], { doc: doc(2n, source), takesEdits: true }, { lastShown: doc(1n, '# Spec\n\nOther.\n\n- one\n- two\n') });
    fromChip('Show the 1 change since you last looked');
    const nothing = () => {
      opensNothing(posted);
      // Nor the gaps' buttons, which the frame has where the doc takes edits, nor a tap's Edit.
      expect(editsOn(posted)).toBeFalsy();
      expect(screen.queryByRole('button', { name: 'Edit options' })).not.toBeInTheDocument();
    };
    nothing();
    viewAs('Source');
    nothing();
    act(() => screen.getByRole('button', { name: 'Hide highlights' }).click());
    nothing();
    act(() => screen.getByRole('button', { name: 'Done' }).click());
    // Back on the doc, the selection the changes had is offered its Edit.
    hover(posted, FIRST);
    expect(screen.getByRole('button', { name: 'Edit paragraph' })).toBeInTheDocument();
    select(posted, FIRST, FIRST + 3);
    expect(screen.getByRole('button', { name: 'Edit options' })).toBeInTheDocument();
    expect(editsOn(posted)).toBe(true);
  });

  it('keeps a field already open as Show changes turns on', async () => {
    const { posted } = await editableScreen([], { doc: doc(2n, source), takesEdits: true }, { lastShown: doc(1n, '# Spec\n\nOther.\n\n- one\n- two\n') });
    frameE(posted, FIRST);
    fromChip('Show the 1 change since you last looked');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(editsOn(posted)).toBe(true);
    expect((posted as { kind: string }[]).map((m) => m.kind)).not.toContain('edit-close');
  });

  it('isn’t offered on an older version', async () => {
    const { review, posted } = await screenAt();
    fromChip('All versions');
    const listing = await nextCall(review, 'listVersions');
    await settle(() => listing.answer([1n, 2n].map((number) => ({ number, recordedAt: new Date(0), author: { by: 'file' as const } }))));
    act(() => within(screen.getByRole('complementary', { name: 'Versions' })).getByRole('button', { name: /^v1/ }).click());
    const get = await nextCall(review, 'getVersion');
    await settle(() => get.answer(doc(1n, source)));
    expect(screen.getByRole('region', { name: 'Version' })).toBeInTheDocument();
    opensNothing(posted);
  });

  it('isn’t offered on a linked doc', async () => {
    const { review } = await screenAt();
    fromFrame({ kind: 'link', href: 'plan.md' });
    const opening = await nextCall(review, 'openFile');
    await settle(() => opening.answer({ kind: 'markdown', path: 'docs/specs/plan.md', content: source, sharedDoc: false, fragment: '', line: 0 }));
    opensNothing(frameReady());
  });
});

describe('closing the field', () => {
  it('with Cancel discards the text, and with Escape keeps it for the block opened again', async () => {
    const { posted, setProps } = await editing();
    const id = () => field(posted)!.id;
    fromFrame({ kind: 'edit-draft', id: id(), text: 'Second, typed.' });
    const again = reopened(posted, setProps);
    expect(again).toMatchObject({ draft: 'Second, typed.' });
    expect(again?.state).toBeUndefined();

    fromFrame({ kind: 'edit-cancel', id: id() });
    expect(field(posted)).toBeUndefined();
    act(() => setProps({ editAt: { offset: SECOND.start } }));
    expect(field(posted)).toMatchObject({ draft: 'Second.' });
  });
});

describe('an edit not saved', () => {
  const typed: EditDraft = { baseVersion: 2n, range: SECOND, oldText: 'Second.', text: 'Second, typed.', block: 'paragraph' };
  const FIRST = v2.indexOf('First.');

  it('is kept as the owner types, until saved or cancelled', async () => {
    const { review, posted, setProps } = await editing();
    const draft = (text: string) => fromFrame({ kind: 'edit-draft', id: field(posted)!.id, text });
    draft('Second, typed.');
    await waitFor(() => expect(review.savedDrafts.edit).toEqual(typed));
    draft('Second.');
    expect(review.savedDrafts.edit).toBeUndefined();

    draft('Second, typed.');
    fromFrame({ kind: 'edit-cancel', id: field(posted)!.id });
    expect(review.savedDrafts.edit).toBeUndefined();

    act(() => setProps({ editAt: { offset: SECOND.start + 1 } }));
    draft('Second, typed.');
    save(posted, 'Second, typed.');
    const call = await nextCall(review, 'editDoc');
    expect(review.savedDrafts.edit).toEqual(typed);
    await settle(() => call.answer());
    expect(review.savedDrafts.edit).toBeUndefined();
  });

  // The screen with typed kept, at number's content, its base fetched from the instance.
  const kept = (number: bigint, content: string, edit: EditDraft = typed) =>
    editableScreen([], { doc: doc(number, content), takesEdits: true }, { drafts: { replies: {}, comments: {}, edit }, versions: [doc(2n, v2)] });

  it('doesn’t give way to a block opened before it was read', async () => {
    const { review, posted, setProps } = liveScreen([], { doc: doc(2n, v2), takesEdits: true }, { drafts: { replies: {}, comments: {}, edit: typed } });
    setProps({ editAt: { offset: FIRST } });
    expect(field(posted)).toBeUndefined();
    await settle(() => {});
    expect(field(posted)).toMatchObject({ ...SECOND, draft: 'Second, typed.' });
    expect(review.savedDrafts.edit).toEqual(typed);
  });

  it('opens without taking the keyboard, which it takes once the owner opens it', async () => {
    const { posted, setProps } = await kept(2n, v2);
    expect(field(posted)).toMatchObject({ unfocused: true });
    expect(reopened(posted, setProps)).not.toHaveProperty('unfocused');
  });

  it('made on a version newer than the page’s waits for it, as one made in another tab', async () => {
    const edit = { ...typed, baseVersion: 3n, range: { start: v3.indexOf('Second.'), end: v3.indexOf('Second.') + 'Second.'.length } };
    const { review, posted } = await kept(2n, v2, edit);
    expect(review.waiting('getVersion')).toEqual([]);
    expect(field(posted)).toBeUndefined();
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, v3) }));
    expect(field(posted)).toMatchObject({ ...edit.range, draft: 'Second, typed.' });
  });

  it('whose version can’t be fetched says so, and is tried again with the toast or any block', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { review, posted, setProps } = await kept(3n, v3);
    const failure = () => screen.queryByRole('button', { name: 'Your unsaved edit couldn’t be opened. Try again' });
    const fail = async () => {
      const get = await nextCall(review, 'getVersion');
      await settle(() => get.refuse(ErrorCode.INTERNAL, 'busy'));
      expect(failure()).toBeInTheDocument();
      expect(review.waiting('getVersion')).toEqual([]);
    };
    await fail();
    await settle(() => failure()!.click());
    await fail();
    act(() => setProps({ editAt: { offset: v3.indexOf('First') } }));
    const get = await nextCall(review, 'getVersion');
    await settle(() => get.answer());
    expect(field(posted)).toMatchObject({ start: v3.indexOf('Second.'), draft: 'Second, typed.' });
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it('whose block a version deleted is in it again once a later version puts it back', async () => {
    const { review, posted } = await editing();
    fromFrame({ kind: 'edit-draft', id: field(posted)!.id, text: 'Second, typed.' });
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec\n\nFirst.\n') }));
    expect(field(posted)).toMatchObject({ text: '', state: 'removed' });
    await settle(() => review.event({ kind: 'docChanged', doc: doc(4n, v3) }));
    expect(field(posted)).toMatchObject({ start: v3.indexOf('Second.'), text: 'Second.', draft: 'Second, typed.' });
    expect(field(posted)?.state).toBeUndefined();
  });

  it('whose list item a newer version deleted saves as new text between the items it was between', async () => {
    const list = '# Spec\n\n- a\n- b\n- c\n\nEnd.\n';
    const without = list.replace('- b\n', '');
    const item: EditDraft = { baseVersion: 2n, range: { start: list.indexOf('- b'), end: list.indexOf('- b') + 3 }, oldText: '- b', text: '- b mine', block: 'list item' };
    const { review, posted } = await editableScreen(
      [],
      { doc: doc(3n, without), takesEdits: true },
      { drafts: { replies: {}, comments: {}, edit: item }, versions: [doc(2n, list)] },
    );
    const get = await nextCall(review, 'getVersion');
    await settle(() => get.answer());
    expect(field(posted)).toMatchObject({ start: without.indexOf('- c'), end: without.indexOf('- c'), state: 'removed' });
    save(posted, '- b mine');
    expect(applied(without, (await nextCall(review, 'editDoc')).args[0] as Edit)).toBe('# Spec\n\n- a\n- b mine\n- c\n\nEnd.\n');
  });

  it('reopens in its block after a reload on the same version, and saves on its base', async () => {
    const { review, posted } = await kept(2n, v2);
    expect(field(posted)).toMatchObject({ ...SECOND, text: 'Second.', draft: 'Second, typed.' });
    expect(review.waiting('getVersion')).toEqual([]);
    save(posted, 'Second, typed.');
    expect((await nextCall(review, 'editDoc')).args[0]).toEqual({ baseVersion: 2n, range: SECOND, oldText: 'Second.', newText: 'Second, typed.' } satisfies Edit);
  });

  it('reopens where its block is after a reload on a newer version, fetching its base to map it, and saves on its base', async () => {
    const { review, posted, setProps } = liveScreen([], { doc: doc(3n, v3), takesEdits: true }, { drafts: { replies: {}, comments: {}, edit: typed }, versions: [doc(2n, v2)] });
    const get = await nextCall(review, 'getVersion');
    expect(get.args).toEqual([2n]);
    // Nothing else opens in its place meanwhile.
    act(() => setProps({ editAt: { offset: v3.indexOf('First') } }));
    expect(field(posted)).toBeUndefined();
    await settle(() => get.answer());
    expect(field(posted)).toMatchObject({ start: v3.indexOf('Second.'), end: v3.indexOf('Second.') + 'Second.'.length, draft: 'Second, typed.' });
    expect(field(posted)?.state).toBeUndefined();
    save(posted, 'Second, typed.');
    expect((await nextCall(review, 'editDoc')).args[0]).toEqual({ baseVersion: 2n, range: SECOND, oldText: 'Second.', newText: 'Second, typed.' } satisfies Edit);
  });

  it('whose block a newer version deleted reopens where it was, saying so, and saves as new text there', async () => {
    const without = '# Spec\n\nFirst.\n';
    const { review, posted } = liveScreen([], { doc: doc(3n, without), takesEdits: true }, { drafts: { replies: {}, comments: {}, edit: typed }, versions: [doc(2n, v2)] });
    const get = await nextCall(review, 'getVersion');
    await settle(() => get.answer());
    expect(field(posted)).toMatchObject({ start: without.length, end: without.length, text: '', draft: 'Second, typed.', state: 'removed' });
    save(posted, 'Second, typed.');
    expect((await nextCall(review, 'editDoc')).args[0]).toEqual({
      baseVersion: 3n,
      range: { start: without.indexOf('First.') + 'First.'.length, end: without.indexOf('First.') + 'First.'.length },
      oldText: '',
      newText: '\n\nSecond, typed.',
    } satisfies Edit);
  });
});

describe('opening another block over an edit', () => {
  const FIRST = v2.indexOf('First.');
  const warning = () => screen.queryByRole('dialog', { name: 'Your edit has unsaved changes' });
  const choose = (name: string) => act(() => within(warning()!).getByRole('button', { name }).click());
  // Where the page asked the frame to show the field in view, by the field's id.
  const reveals = (posted: unknown[]) => (posted as { kind: string; id: number }[]).filter((m) => m.kind === 'edit-reveal').map((m) => m.id);
  const DRAFT = 'Second, typed.';
  // The frame's answer when the page asks for the open field's last words, text if it hadn't reported them.
  const answerFlush = (posted: unknown[], text?: string, long = false) => {
    const { id } = field(posted)!;
    expect((posted as { kind: string }[]).at(-1)).toMatchObject({ kind: 'edit-flush', id });
    if (text !== undefined) fromFrame({ kind: 'edit-draft', id, text });
    fromFrame({ kind: 'edit-flushed', id, long });
  };

  // "Second." with unsaved changes, put away with Escape unless open, and "First." asked for.
  async function asked({ open = false } = {}) {
    const screenOf = await editing();
    const { posted, setProps } = screenOf;
    fromFrame({ kind: 'edit-draft', id: field(posted)!.id, text: DRAFT });
    if (!open) fromFrame({ kind: 'edit-escape', id: field(posted)!.id });
    act(() => setProps({ editAt: { offset: FIRST } }));
    if (open) answerFlush(posted);
    expect(warning()).toBeInTheDocument();
    if (open) expect(field(posted)).toMatchObject(SECOND);
    else expect(field(posted)).toBeUndefined();
    return screenOf;
  }

  // Each way to ask for another block, on a desktop and on a phone, and what then opens.
  const ways: [string, boolean, (posted: unknown[]) => void, object][] = [
    [
      'the pencil',
      false,
      (posted) => {
        fromFrame({ kind: 'hover', seq: seqOf(posted), block: { offset: FIRST, rect: { top: 60, left: 0, width: 600, height: 27 } }, gap: null, focused: null, moved: 'mouse' });
        act(() => screen.getByRole('button', { name: 'Edit paragraph' }).click());
      },
      { text: 'First.' },
    ],
    ['E', false, (posted) => fromFrame({ kind: 'edit', seq: seqOf(posted), offset: FIRST }), { text: 'First.' }],
    ['a gap’s Add here', false, (posted) => fromFrame({ kind: 'add', seq: seqOf(posted), offset: FIRST }), { start: FIRST - 2, end: FIRST - 2, text: '' }],
    ...(['Edit paragraph', 'Add after'] as const).map((name): (typeof ways)[number] => [
      `a phone’s ${name}`,
      true,
      (posted) => {
        tap(posted, FIRST, FIRST + 6);
        act(() => screen.getByRole('button', { name: 'Edit options' }).click());
        act(() => screen.getByRole('menuitem', { name }).click());
      },
      name === 'Add after' ? { start: FIRST + 6, end: FIRST + 6, text: '' } : { text: 'First.' },
    ]),
  ];
  describe.each(ways)('with %s', (_, onPhone, ask, opens) => {
    it.each([true, false])('asks what to do with its changes first, its field open: %s', async (open) => {
      if (onPhone) phone();
      const { posted } = await editing();
      const { id } = field(posted)!;
      fromFrame({ kind: 'edit-draft', id, text: DRAFT });
      if (!open) fromFrame({ kind: 'edit-escape', id });
      ask(posted);
      if (open) answerFlush(posted);
      expect(warning()).toBeInTheDocument();
      expect(field(posted)?.id).toBe(open ? id : undefined);
      choose('Discard');
      expect(warning()).not.toBeInTheDocument();
      expect(field(posted)).toMatchObject(opens);
      expect(field(posted)!.id).not.toBe(id);
    });

    it('opens it at once when nothing changed', async () => {
      if (onPhone) phone();
      const { posted } = await editing();
      ask(posted);
      answerFlush(posted);
      expect(warning()).not.toBeInTheDocument();
      expect(field(posted)).toMatchObject(opens);
    });
  });

  it('asks about words typed right before the other block was asked for', async () => {
    const { posted, setProps } = await editing();
    act(() => setProps({ editAt: { offset: FIRST } }));
    expect(field(posted)).toMatchObject(SECOND);
    answerFlush(posted, DRAFT);
    choose('Accept');
    expect(posted).not.toContainEqual(expect.objectContaining({ kind: 'edit-close' }));
  });

  it('shows the field rather than the other block when its text is too long to save', async () => {
    const { posted, setProps } = await editing();
    act(() => setProps({ editAt: { offset: FIRST } }));
    answerFlush(posted, undefined, true);
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)).toMatchObject(SECOND);
    expect(reveals(posted)).toEqual([field(posted)!.id]);
  });

  it('opens its own block’s field again, with no question', async () => {
    const { posted, setProps } = await editing();
    fromFrame({ kind: 'edit-draft', id: field(posted)!.id, text: DRAFT });
    expect(reopened(posted, setProps)).toMatchObject({ draft: DRAFT });
    expect(warning()).not.toBeInTheDocument();
  });

  it.each([true, false])('Continue shows the edit’s field, in view, the other block not opening, its field open: %s', async (open) => {
    const { review, posted } = await asked({ open });
    choose('Continue');
    expect(warning()).not.toBeInTheDocument();
    if (!open) expect(field(posted)).toMatchObject({ ...SECOND, draft: DRAFT });
    expect(field(posted)).not.toHaveProperty('unfocused');
    expect(reveals(posted)).toEqual([field(posted)!.id]);
    expect(review.savedDrafts.edit).toMatchObject({ text: DRAFT });
  });

  it('Discard drops the draft, as Cancel does', async () => {
    const { review, posted } = await asked();
    choose('Discard');
    expect(field(posted)).toMatchObject({ text: 'First.' });
    expect(review.savedDrafts.edit).toBeUndefined();
    expect(review.waiting('editDoc')).toEqual([]);
  });

  it.each([true, false])('dismissed, keeps the draft and opens nothing, its field open: %s', async (open) => {
    const { review, posted, setProps } = await asked({ open });
    act(() => void fireEvent(warning()!, new Event('cancel', { cancelable: true })));
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)?.id).toBe(open ? 1 : undefined);
    expect(review.savedDrafts.edit).toMatchObject({ text: DRAFT });
    act(() => setProps({ editAt: { offset: FIRST } }));
    if (open) answerFlush(posted);
    act(() => warning()!.click());
    expect(warning()).not.toBeInTheDocument();
    expect(reveals(posted)).toEqual([]);
  });

  const v3mine = '# Spec\n\nFirst.\n\nSecond, typed.\n';
  // Accept pressed, its save waiting for the instance's answer.
  async function accepted(o?: { open?: boolean }) {
    const screenOf = await asked(o);
    choose('Accept');
    const call = await nextCall(screenOf.review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 2n, range: SECOND, oldText: 'Second.', newText: DRAFT } satisfies Edit);
    expect(within(warning()!).getByRole('button', { name: 'Saving…' })).toBeDisabled();
    return { ...screenOf, call };
  }

  it.each([true, false])('Accept saves it and then opens the other block, its field open: %s', async (open) => {
    const { review, posted, call } = await accepted({ open });
    await settle(() => call.answer({ kind: 'saved', version: owners(3n, v3mine) }, { event: false }));
    // Until the page shows the version the save made.
    expect(warning()).toBeInTheDocument();
    await settle(() => review.event({ kind: 'docChanged', doc: owners(3n, v3mine) }));
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)).toMatchObject({ start: FIRST, text: 'First.', draft: 'First.' });
    expect(field(posted)!.id).not.toBe(1);
    expect(review.savedDrafts.edit).toBeUndefined();
  });

  it('Accept opens the other block where it is in the version the save made', async () => {
    const { review, posted, setProps } = await editing();
    fromFrame({ kind: 'edit-escape', id: field(posted)!.id });
    act(() => setProps({ editAt: { offset: FIRST } }));
    act(() => setProps({ editAt: { offset: SECOND.start } }));
    answerFlush(posted, 'First.\n\nMore.');
    choose('Accept');
    const call = await nextCall(review, 'editDoc');
    await settle(() => call.answer());
    expect(field(posted)).toMatchObject({ start: v2.replace('First.', 'First.\n\nMore.').indexOf('Second.'), text: 'Second.' });
  });

  it('Accept opens the other block once the edit went to the agent', async () => {
    const { posted, call } = await accepted();
    await settle(() => call.answer({ kind: 'sentToAgent', thread: 9n }));
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)).toMatchObject({ text: 'First.' });
  });

  it.each([true, false])('Accept shows the edit’s field, in view, with why its save was refused, its field open: %s', async (open) => {
    const { posted, call } = await accepted({ open });
    await settle(() => call.refuse(ErrorCode.INTERNAL, 'busy'));
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)).toMatchObject({ ...SECOND, state: 'refused' });
    expect(reveals(posted)).toEqual([field(posted)!.id]);
  });

  it('Accept shows the edit’s field with a conflict to settle by hand, which Accept saves only as the owner last saw it', async () => {
    const { review, posted, setProps, call } = await accepted();
    await settle(() => call.answer({ kind: 'conflict' }));
    expect(warning()).not.toBeInTheDocument();
    expect(field(posted)).toMatchObject({ ...SECOND, draft: DRAFT, state: 'refused', reason: PASSAGE_CHANGED });
    expect(reveals(posted)).toHaveLength(1);

    const put = () => {
      fromFrame({ kind: 'edit-escape', id: field(posted)!.id });
      act(() => setProps({ editAt: { offset: FIRST } }));
    };
    put();
    // The passage changes again while the field is away.
    const theirs = v2.replace('Second.', 'Second, theirs.');
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, theirs) }));
    choose('Accept');
    expect(review.waiting('editDoc')).toEqual([]);
    expect(field(posted)).toMatchObject({ draft: DRAFT, state: 'refused' });
    put();
    choose('Accept');
    expect((await nextCall(review, 'editDoc')).args[0]).toMatchObject({ baseVersion: 3n, oldText: 'Second, theirs.', newText: DRAFT });
  });

  it('dismissed while Accept saves, opens nothing once saved, and shows the field if it wasn’t', async () => {
    const dismiss = () => act(() => void fireEvent(warning()!, new Event('cancel', { cancelable: true })));
    const saved = await accepted();
    dismiss();
    expect(warning()).not.toBeInTheDocument();
    await settle(() => saved.call.answer());
    expect(field(saved.posted)).toBeUndefined();
    cleanup();

    const refused = await accepted();
    dismiss();
    await settle(() => refused.call.refuse(ErrorCode.INTERNAL, 'busy'));
    expect(field(refused.posted)).toMatchObject({ draft: DRAFT, state: 'refused' });
  });

  it('Accept saves an edit whose block is gone as new text', async () => {
    const { review, posted, setProps } = await editing();
    fromFrame({ kind: 'edit-draft', id: field(posted)!.id, text: DRAFT });
    fromFrame({ kind: 'edit-escape', id: field(posted)!.id });
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec\n\nFirst.\n') }));
    act(() => setProps({ editAt: { offset: FIRST } }));
    choose('Accept');
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toMatchObject({ baseVersion: 3n, oldText: '', newText: `\n\n${DRAFT}` });
    await settle(() => call.answer());
    expect(field(posted)).toMatchObject({ text: 'First.' });
  });

  it('keeps the page’s shortcuts from the keys pressed in the question', async () => {
    await asked();
    const keys = vi.fn();
    window.addEventListener('keydown', keys);
    onTestFinished(() => window.removeEventListener('keydown', keys));
    act(() => void fireEvent.keyDown(within(warning()!).getByRole('button', { name: 'Continue' }), { key: 'j' }));
    expect(keys).not.toHaveBeenCalled();
  });
});
