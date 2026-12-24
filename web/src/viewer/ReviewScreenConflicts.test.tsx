// Edit conflicts the owner sees and settles by hand: a conflict thread's card or sheet, and the field of a
// save refused as a conflict.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Edit } from '../api/edits';
import type { EditConflict, SourceHighlight } from '../frame/messages';
import { Author, PlacementState, ThreadKind } from '../protogen/shit/app/v1/thread_pb';
import { PASSAGE_CHANGED } from './docEditor';
import { commentMessage, doc, editableScreen, fromFrame, highlights, media, nextCall, phone, settle, threadMessage } from './screenTesting';

// The owner edited "Second." on v2 into "Second, mine."; the agent's v3 had made it "Second, theirs.".
const v2 = '# Spec\n\nFirst.\n\nSecond.\n';
const v3 = '# Spec\n\nFirst.\n\nSecond, theirs.\n';
const SECOND = { start: v2.indexOf('Second.'), end: v2.indexOf('Second.') + 'Second.'.length };
const THEIRS = { start: v3.indexOf('Second, theirs.'), end: v3.indexOf('Second, theirs.') + 'Second, theirs.'.length };
const TEXTS = { base: 'Second.', mine: 'Second, mine.', theirs: 'Second, theirs.' };
// The agent changed it again while the owner's Keep mine was saving.
const v4 = '# Spec\n\nFirst.\n\nSecond, theirs again.\n';
const AGAIN = { start: v4.indexOf('Second, theirs again.'), end: v4.indexOf('Second, theirs again.') + 'Second, theirs again.'.length };

// Conflict thread 9 on "Second, theirs." in v3, with comments.
function conflictThread(comments: ReturnType<typeof commentMessage>[] = []) {
  const t = threadMessage(9n, comments, PlacementState.UNCHANGED, TEXTS.theirs);
  return {
    ...t,
    kind: ThreadKind.EDIT_CONFLICT,
    anchor: { version: 3n, start: BigInt(THEIRS.start), end: BigInt(THEIRS.end), quote: TEXTS.theirs },
    placement: { ...t.placement, version: 3n, start: BigInt(THEIRS.start), end: BigInt(THEIRS.end) },
    conflict: TEXTS,
    pickedUp: false,
  };
}

const DECLINED = commentMessage(1n, Author.AGENT, 'These contradict: which should the doc say?', false, 9n);

const layouts = [
  {
    name: 'on a desktop',
    setup: () => media({ wide: true }),
    card: () => screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' }),
    // Where the thread's own Resolve, Reopen and Reply are.
    actions: () => screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' }),
    closed: () => expect(screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' })).not.toHaveClass('active'),
  },
  {
    name: 'on a phone',
    setup: phone,
    card: () => screen.getByRole('dialog', { name: 'Thread' }),
    actions: () => screen.getByRole('navigation', { name: 'Threads' }),
    closed: () => expect(screen.queryByRole('dialog', { name: 'Thread' })).not.toBeInTheDocument(),
  },
];

// The screen at v3 with conflict thread 9 opened from its passage.
async function opened(comments: ReturnType<typeof commentMessage>[] = [], over: { takesEdits?: boolean; resolvedBy?: Author } = {}) {
  const t = { ...conflictThread(comments), ...(over.resolvedBy && { resolvedBy: over.resolvedBy }) };
  const screenOf = await editableScreen([t], { doc: doc(3n, v3), takesEdits: over.takesEdits ?? true }, { lastShown: doc(3n, v3) });
  fromFrame({ kind: 'highlight-click', id: 't9' });
  return screenOf;
}

const button = (card: HTMLElement, name: string) => within(card).getByRole('button', { name });

describe.each(layouts)('a conflict thread, $name', ({ setup, card, actions, closed }) => {
  it('shows on its passage, hatched, with its pill, both texts, and the agent merging it while unanswered', async () => {
    setup();
    const { posted } = await opened();
    expect(highlights(posted)).toContainEqual(expect.objectContaining({ id: 't9', conflict: true } satisfies Partial<SourceHighlight>));
    const c = card();
    expect(within(c).getByText('Edit conflict')).toBeInTheDocument();
    expect(c).toHaveTextContent('Your edit conflicted with the agent’s; the agent is merging it');
    // Said once, in its own line, with no pen line under it.
    expect(within(c).getAllByText(/merging it/)).toHaveLength(1);
    expect(within(c).getByText('Yours').nextElementSibling).toHaveTextContent('Second, mine.');
    // The passage now, marked with what changed since the owner started.
    const now = within(c).getByLabelText('The passage now, v3, with the changes since you started');
    expect(now).toHaveTextContent('Second, theirs.');
    expect([...now.querySelectorAll('ins')].map((e) => e.textContent)).toEqual([', theirs']);
    expect(now.querySelectorAll('del')).toHaveLength(0);
    // Settled by hand at any time, its own buttons in place of Resolve.
    for (const name of ['Keep mine', 'Take theirs', 'Merge by hand']) expect(button(c, name)).toBeEnabled();
    expect(within(actions()).queryByRole('button', { name: 'Resolve' })).not.toBeInTheDocument();
    // Nothing to answer until the agent replies.
    expect(within(c).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
  });

  it('shows the agent’s reply once it declined, with the reply box', async () => {
    setup();
    await opened([DECLINED]);
    const c = card();
    expect(c).toHaveTextContent('These contradict: which should the doc say?');
    expect(c).not.toHaveTextContent('is merging it');
    expect(within(c).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
    expect(button(c, 'Keep mine')).toBeEnabled();
  });

  it('with Keep mine saves the owner’s text over the passage now, resolving the thread, and closes', async () => {
    setup();
    const { review } = await opened([DECLINED]);
    act(() => button(card(), 'Keep mine').click());
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 3n, range: THEIRS, oldText: TEXTS.theirs, newText: TEXTS.mine, resolves: 9n } satisfies Edit);
    closed();
  });

  it('with Keep mine conflicting again, opens again on the passage as it is now, saying so, and keeps mine over it', async () => {
    setup();
    const { review } = await opened([DECLINED]);
    act(() => button(card(), 'Keep mine').click());
    const call = await nextCall(review, 'editDoc');
    closed();
    await settle(() => review.event({ kind: 'docChanged', doc: doc(4n, v4) }));
    await settle(() => call.answer({ kind: 'conflict', version: 4n, range: AGAIN }));

    const c = card();
    expect(within(c).getByRole('alert')).toHaveTextContent('The passage changed again, so your edit wasn’t saved.');
    expect(within(c).getByText('Yours').nextElementSibling).toHaveTextContent('Second, mine.');
    // Marked with what changed since the passage the owner kept theirs over.
    const now = within(c).getByLabelText('The passage now, v4, with the changes since you started');
    expect([...now.querySelectorAll('ins')].map((e) => e.textContent)).toEqual(['again']);
    act(() => button(c, 'Keep mine').click());
    const again = await nextCall(review, 'editDoc');
    expect(again.args[0]).toEqual({ baseVersion: 4n, range: AGAIN, oldText: 'Second, theirs again.', newText: TEXTS.mine, resolves: 9n } satisfies Edit);
  });

  it('with Take theirs resolves the thread, and closes', async () => {
    setup();
    const { review } = await opened([DECLINED]);
    act(() => button(card(), 'Take theirs').click());
    const call = await nextCall(review, 'resolve');
    expect(call.args).toEqual([9n]);
    expect(review.waiting('editDoc')).toHaveLength(0);
    closed();
  });

  it('with Merge by hand opens a field on the owner’s text under the passage now, which Save saves resolving the thread, and closes', async () => {
    setup();
    const { review } = await opened([DECLINED]);
    act(() => button(card(), 'Merge by hand').click());
    const field = within(card()).getByRole('textbox', { name: 'Your merge, Markdown source' });
    expect(field).toHaveValue(TEXTS.mine);
    expect(field).toHaveFocus();
    expect(within(card()).getByLabelText(/^The passage now/)).toHaveTextContent('Second, theirs.');
    // Merging, the card offers only the merge: no reply box, nor the three ways.
    expect(within(card()).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
    expect(within(card()).queryByRole('button', { name: 'Keep mine' })).not.toBeInTheDocument();

    fireEvent.change(field, { target: { value: 'Second, ours.' } });
    act(() => button(card(), 'Save and resolve').click());
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 3n, range: THEIRS, oldText: TEXTS.theirs, newText: 'Second, ours.', resolves: 9n } satisfies Edit);
    closed();
  });

  it('with Back from Merge by hand offers the three ways again, sending nothing', async () => {
    setup();
    const { review } = await opened([DECLINED]);
    act(() => button(card(), 'Merge by hand').click());
    act(() => button(card(), 'Back').click());
    expect(button(card(), 'Keep mine')).toBeEnabled();
    expect(review.waiting('editDoc')).toHaveLength(0);
  });

  it('once resolved, offers nothing to settle, and its passage isn’t hatched', async () => {
    setup();
    const { posted } = await opened([DECLINED], { resolvedBy: Author.OWNER });
    expect(highlights(posted)).toContainEqual(expect.not.objectContaining({ conflict: true }));
    expect(within(card()).queryByRole('button', { name: 'Keep mine' })).not.toBeInTheDocument();
    expect(within(actions()).getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('where the instance takes no edits, shows both texts and leaves it to Resolve', async () => {
    setup();
    await opened([DECLINED], { takesEdits: false });
    expect(within(card()).getByText('Yours')).toBeInTheDocument();
    expect(within(card()).queryByRole('button', { name: 'Keep mine' })).not.toBeInTheDocument();
    expect(within(actions()).getByRole('button', { name: 'Resolve' })).toBeInTheDocument();
  });
});

describe('a conflict thread on a desktop', () => {
  it('can’t keep mine or merge while another block is open in the doc, but takes theirs', async () => {
    media({ wide: true });
    const { review, setProps } = await opened([DECLINED]);
    act(() => setProps({ editAt: { offset: v3.indexOf('First.') } }));
    const c = screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' });
    expect(button(c, 'Keep mine')).toBeDisabled();
    expect(button(c, 'Merge by hand')).toBeDisabled();
    expect(c).toHaveTextContent('Save or cancel the edit open in the doc to keep yours or merge here.');
    act(() => button(c, 'Take theirs').click());
    expect((await nextCall(review, 'resolve')).args).toEqual([9n]);
  });

  it('can’t keep mine or merge while an edit not saved waits for its version to open again', async () => {
    media({ wide: true });
    const edit = { baseVersion: 2n, range: SECOND, oldText: TEXTS.base, text: 'Second, typed.', block: 'paragraph' as const };
    const { review } = await editableScreen([conflictThread([DECLINED])], { doc: doc(3n, v3), takesEdits: true }, { drafts: { replies: {}, comments: {}, edit } });
    fromFrame({ kind: 'highlight-click', id: 't9' });
    expect(review.waiting('getVersion')).toHaveLength(1);
    const c = screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' });
    expect(button(c, 'Keep mine')).toBeDisabled();
    expect(button(c, 'Merge by hand')).toBeDisabled();
  });

  it('left mid-merge, doesn’t hold back a block opened for editing, and offers the three ways again', async () => {
    media({ wide: true });
    const { posted, setProps } = await opened([DECLINED]);
    const card = () => screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' });
    act(() => button(card(), 'Merge by hand').click());
    act(() => setProps({ editAt: { offset: v3.indexOf('First.') } }));
    expect(field(posted)).toMatchObject({ text: 'First.' });
    fromFrame({ kind: 'highlight-click', id: 't9' });
    expect(within(card()).queryByRole('textbox', { name: 'Your merge, Markdown source' })).not.toBeInTheDocument();
    expect(button(card(), 'Keep mine')).toBeDisabled();
  });

  it('merging by hand, offers no Close, and a click outside, in the doc or Escape leaves it open; back from it, a click outside closes it', async () => {
    media({ wide: true });
    await opened([DECLINED]);
    const card = () => screen.getByRole('article', { name: 'Edit conflict on “Second, theirs.”' });
    const clickOutside = () => {
      fireEvent.pointerDown(document.body);
      fireEvent.click(document.body, { detail: 1 });
    };
    expect(button(card(), 'Close')).toBeInTheDocument();
    act(() => button(card(), 'Merge by hand').click());
    expect(within(card()).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    clickOutside();
    fireEvent.keyDown(window, { key: 'Escape' });
    fromFrame({ kind: 'doc-click' });
    expect(card()).toHaveClass('active');
    expect(within(card()).getByRole('textbox', { name: 'Your merge, Markdown source' })).toBeInTheDocument();

    act(() => button(card(), 'Back').click());
    clickOutside();
    expect(card()).not.toHaveClass('active');
  });
});

interface ShownField {
  id: number;
  start: number;
  end: number;
  text: string;
  draft: string;
  state?: string;
  reason?: string;
  conflict?: EditConflict;
}

// The field the frame was last told to show, with its strip since; undefined once closed.
function field(posted: unknown[]): ShownField | undefined {
  let f: ShownField | undefined;
  for (const m of posted as ({ kind: string; edit?: ShownField; on?: boolean } & Partial<ShownField>)[]) {
    if (m.kind === 'edit-open') f = { ...(m as ShownField) };
    else if (m.kind === 'render') f = m.edit && { ...m.edit };
    else if (m.kind === 'edit-strip' && f) f = { ...f, state: m.state, reason: m.reason, conflict: m.conflict };
    else if (m.kind === 'edit-close' || (m.kind === 'edits' && !m.on)) f = undefined;
  }
  return f;
}

describe.each(layouts)('a save refused as a conflict, the setting off, $name', ({ name, setup }) => {
  // Edit opened on "Second." at v2, saved as "Second, mine.", refused against v3.
  async function refused() {
    setup();
    const screenOf = await editableScreen([], { doc: doc(2n, v2), takesEdits: true }, { lastShown: doc(2n, v2) });
    screenOf.setProps({ editAt: { offset: SECOND.start } });
    const { review, posted } = screenOf;
    fromFrame({ kind: 'edit-save', id: field(posted)!.id, text: TEXTS.mine });
    const call = await nextCall(review, 'editDoc');
    await settle(() => review.event({ kind: 'docChanged', doc: doc(3n, v3) }));
    await settle(() => call.answer({ kind: 'conflict', version: 3n, range: THEIRS }));
    return screenOf;
  }

  it('keeps the field on the owner’s text, with the passage now above it, marked with the changes since they started', async () => {
    const { posted } = await refused();
    expect(field(posted)).toMatchObject({
      ...THEIRS,
      text: TEXTS.theirs,
      draft: TEXTS.mine,
      state: 'refused',
      reason: PASSAGE_CHANGED,
      conflict: { version: 3, now: [{ text: 'Second' }, { text: ', theirs', mark: 'added' }, { text: '.' }], mine: TEXTS.mine },
    });
  });

  it('with Keep mine saves the owner’s text over the passage now, as a plain edit', async () => {
    const { review, posted } = await refused();
    fromFrame({ kind: 'edit-keep-mine', id: field(posted)!.id });
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 3n, range: THEIRS, oldText: TEXTS.theirs, newText: TEXTS.mine } satisfies Edit);
  });

  it('with the field merged by hand and saved, saves its text as a plain edit', async () => {
    const { review, posted } = await refused();
    const { id } = field(posted)!;
    fromFrame({ kind: 'edit-draft', id, text: 'Second, ours.' });
    fromFrame({ kind: 'edit-save', id, text: 'Second, ours.' });
    const call = await nextCall(review, 'editDoc');
    expect(call.args[0]).toEqual({ baseVersion: 3n, range: THEIRS, oldText: TEXTS.theirs, newText: 'Second, ours.' } satisfies Edit);
  });

  it('leaves a phone’s bar its Save without Cancel, which Take theirs replaces, and shows a desktop none', async () => {
    await refused();
    const bar = screen.queryByRole('group', { name: 'Editing' });
    if (name === 'on a desktop') expect(bar).toBeNull();
    else expect(within(bar!).getAllByRole('button').map((b) => b.textContent)).toEqual(['Source', 'Preview', 'Save']);
  });

  it('with Take theirs drops the owner’s text and closes the field, sending nothing', async () => {
    const { review, posted } = await refused();
    fromFrame({ kind: 'edit-take-theirs', id: field(posted)!.id });
    expect(field(posted)).toBeUndefined();
    expect(review.waiting('editDoc')).toHaveLength(0);
    expect(review.waiting('resolve')).toHaveLength(0);
  });
});
