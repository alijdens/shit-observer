import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { commentMessage, fromChip, fromFrame, highlights, liveScreen, phone, threadMessage } from './screenTesting';

const closeVersions = () => act(() => within(screen.getByRole('complementary', { name: 'Versions' })).getByRole('button', { name: 'Close' }).click());

// The keys that step through the threads.
const key = (k: string, over: KeyboardEventInit = {}, target: Element = document.body) => act(() => void fireEvent.keyDown(target, { key: k, ...over }));
const shiftN = (over: KeyboardEventInit = {}) => key('N', { shiftKey: true, ...over });
// The quotes of the open threads' cards, which are the active ones.
const openCards = () => screen.queryAllByRole('article').flatMap((a) => (a.classList.contains('active') ? [a.getAttribute('aria-label')] : []));
const stepper = () => screen.queryByRole('group', { name: 'Unread replies' });
// The owner writes a new comment on the doc's start to end.
const writeOn = (start: number, end: number, text: string) => {
  onTestFinished(() => document.getSelection()!.removeAllRanges());
  fromFrame({ kind: 'selection', seq: 1, selection: { start, end, rect: { top: 10, left: 5, width: 10, height: 16 }, focus: { top: 10, left: 15, width: 0, height: 16 }, handles: [] } });
  act(() => screen.getByRole('button', { name: 'Comment' }).click());
  typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), text);
};
const commentBox = () => within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' });
const pulses = (posted: unknown[]) => posted.filter((m) => (m as { kind: string }).kind === 'pulse').map((m) => (m as { id: string }).id);

describe('threads step with j and k', () => {
  const three = () => [
    threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')], PlacementState.UNCHANGED, 'First'),
    threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Second'),
    threadMessage(9n, [commentMessage(3n, Author.OWNER, 'And that?', false, 9n)], PlacementState.UNCHANGED, 'Third'),
  ];

  it('on a desktop, open the next and previous thread in the doc’s order, stopping at the ends, and with none open the first on j', () => {
    liveScreen(three());
    key('j');
    expect(openCards()).toEqual(['Thread on “First”']);
    key('j');
    expect(openCards()).toEqual(['Thread on “Second”']);
    key('k');
    expect(openCards()).toEqual(['Thread on “First”']);
    key('k');
    expect(openCards()).toEqual(['Thread on “First”']);
  });

  it('on a desktop, pulse the passage j and k open once it’s scrolled to, as on a phone, not one opened by a click', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scrollTo.mockRestore());
    const { posted } = liveScreen(three());
    // t7 in view, t8 below it.
    const at = (revealed?: string) =>
      fromFrame({
        kind: 'positions',
        seq: 1,
        positions: [
          { id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] },
          { id: 't8', rects: [{ top: 2000, left: 0, width: 100, height: 16 }] },
        ],
        revealed,
      });

    at();
    fromFrame({ kind: 'highlight-click', id: 't7' });
    at('t7');
    expect(openCards()).toEqual(['Thread on “First”']);
    expect(pulses(posted)).toEqual([]);

    key('j');
    at('t8');
    expect(openCards()).toEqual(['Thread on “Second”']);
    expect(pulses(posted)).toEqual([]);
    act(() => void window.dispatchEvent(new Event('scrollend')));
    expect(pulses(posted)).toEqual(['t8']);

    key('k');
    at('t7');
    expect(pulses(posted)).toEqual(['t8', 't7']);

    act(() => screen.getByRole('article', { name: 'Thread on “Second”' }).click());
    at('t8');
    act(() => void window.dispatchEvent(new Event('scrollend')));
    expect(openCards()).toEqual(['Thread on “Second”']);
    expect(pulses(posted)).toEqual(['t8', 't7']);
  });

  it('on a desktop, open the last thread on k with none open', () => {
    liveScreen(three());
    key('k');
    expect(openCards()).toEqual(['Thread on “Third”']);
    key('j');
    expect(openCards()).toEqual(['Thread on “Third”']);
  });

  it('step too from the doc’s frame, which keeps its keys from the page', () => {
    liveScreen(three());
    fromFrame({ kind: 'step', to: 'next', unread: false });
    expect(openCards()).toEqual(['Thread on “First”']);
    fromFrame({ kind: 'step', to: 'next', unread: false });
    expect(openCards()).toEqual(['Thread on “Second”']);
    fromFrame({ kind: 'step', to: 'previous', unread: false });
    expect(openCards()).toEqual(['Thread on “First”']);
  });

  it('do nothing while typing, with a modifier held, or under the list or the versions', () => {
    liveScreen(three());
    key('j');
    const reply = within(screen.getByRole('article', { name: 'Thread on “First”' })).getByRole('textbox', { name: 'Reply' });
    key('j', {}, reply);
    expect(openCards()).toEqual(['Thread on “First”']);
    expect(boxMarkdown(reply)).toBe('');

    for (const over of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) key('j', over);
    key('J');
    expect(openCards()).toEqual(['Thread on “First”']);

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    key('j');
    act(() => screen.getByRole('button', { name: /^Threads \(/, pressed: true }).click());
    expect(openCards()).toEqual(['Thread on “First”']);

    fromChip('All versions');
    key('j');
    fromFrame({ kind: 'step', to: 'next', unread: false });
    closeVersions();
    expect(openCards()).toEqual(['Thread on “First”']);
  });

  it('keep a comment being written as a draft, and step onto it in the doc’s order, scrolled to and pulsed, its text back in its box, which leaves the focus be', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scrollTo.mockRestore());
    const { posted } = liveScreen(three());
    writeOn(0, 1, 'Half a thought');
    key('j');
    expect(openCards()).toEqual(['Thread on “First”']);
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'New comment on “#”' })).toHaveTextContent('Half a thought');
    const draftId = (highlights(posted) as { id: string }[]).find((h) => h.id.startsWith('u'))!.id;
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: draftId, rects: [{ top: 2000, left: 0, width: 10, height: 16 }] }] });
    scrollTo.mockClear();

    expect(pulses(posted)).toEqual([]);
    key('k');
    expect(scrollTo).toHaveBeenCalled();
    act(() => void window.dispatchEvent(new Event('scrollend')));
    expect(pulses(posted)).toEqual(['draft']);
    expect(openCards()).toEqual([]);
    expect(boxMarkdown(commentBox())).toBe('Half a thought');
    expect(commentBox()).not.toHaveFocus();
    key('k');
    expect(boxMarkdown(commentBox())).toBe('Half a thought');
    key('j');
    expect(openCards()).toEqual(['Thread on “First”']);
    expect(screen.getByRole('article', { name: 'New comment on “#”' })).toHaveTextContent('Half a thought');
  });

  it('step through drafts on one start by their ends, whichever is being written', () => {
    liveScreen(three());
    writeOn(7, 8, 'On v');
    key('k');
    expect(openCards()).toEqual(['Thread on “Third”']);
    writeOn(7, 9, 'On v2');

    key('k');
    expect(boxMarkdown(commentBox())).toBe('On v');
    key('k');
    expect(openCards()).toEqual(['Thread on “Third”']);
    key('j');
    expect(boxMarkdown(commentBox())).toBe('On v');
    key('j');
    expect(boxMarkdown(commentBox())).toBe('On v2');
  });

  it('on a phone, step through a draft from its sheet, which stays minimized or at full screen as a thread’s does, and pulse its passage', () => {
    phone();
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    onTestFinished(() => scrollTo.mockRestore());
    const { posted } = liveScreen(three());
    writeOn(0, 1, 'Half a thought');
    act(() => within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('button', { name: 'Close' }).click());
    const draftId = (highlights(posted) as { id: string }[]).find((h) => h.id.startsWith('u'))!.id;
    fromFrame({
      kind: 'positions',
      seq: 1,
      positions: [
        { id: draftId, rects: [{ top: 2000, left: 0, width: 10, height: 16 }] },
        { id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] },
      ],
    });
    const sheet = (name: string) => screen.getByRole('dialog', { name });

    for (let i = 0; i < 3; i++) key('k');
    expect(sheet('Thread').querySelector('.cut-quote')).toHaveTextContent('First');
    act(() => within(sheet('Thread')).getByRole('button', { name: 'Minimize' }).click());
    act(() => within(sheet('Thread')).getByRole('button', { name: 'Previous' }).click());
    expect(sheet('New comment')).toHaveClass('minimized');
    act(() => within(sheet('New comment')).getByRole('button', { name: 'Expand' }).click());
    expect(boxMarkdown(commentBox())).toBe('Half a thought');
    expect(commentBox()).not.toHaveFocus();
    expect(within(sheet('New comment')).getByRole('button', { name: 'Previous' })).toBeDisabled();
    act(() => void window.dispatchEvent(new Event('scrollend')));
    expect(pulses(posted)).toEqual(['draft']);

    act(() => within(sheet('New comment')).getByRole('button', { name: 'Full screen' }).click());
    act(() => within(sheet('New comment')).getByRole('button', { name: 'Next' }).click());
    expect(sheet('Thread').querySelector('.cut-quote')).toHaveTextContent('First');
    expect(sheet('Thread')).toHaveClass('full');
    expect(screen.queryByRole('dialog', { name: 'New comment' })).not.toBeInTheDocument();
    act(() => within(sheet('Thread')).getByRole('button', { name: 'Previous' }).click());
    expect(sheet('New comment')).toHaveClass('full');
    act(() => within(sheet('New comment')).getByRole('button', { name: 'Exit full screen' }).click());
    act(() => within(sheet('New comment')).getByRole('button', { name: 'Minimize' }).click());
    act(() => within(sheet('New comment')).getByRole('button', { name: 'Next' }).click());
    expect(sheet('Thread')).toHaveClass('minimized');
    act(() => void window.dispatchEvent(new Event('scrollend')));
  });

  it('on a phone, tell Previous and Next’s keys, which step as the buttons do', () => {
    phone();
    liveScreen(three());
    key('j');
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    expect(sheet().querySelector('.cut-quote')).toHaveTextContent('First');
    const [previous, next] = [within(sheet()).getByRole('button', { name: 'Previous' }), within(sheet()).getByRole('button', { name: 'Next' })];
    expect(previous).toHaveAccessibleDescription('Previous thread (k)');
    expect(previous).toHaveAttribute('aria-keyshortcuts', 'k');
    expect(next).toHaveAccessibleDescription('Next thread (j)');
    expect(next).toHaveAttribute('aria-keyshortcuts', 'j');
    key('j');
    expect(sheet().querySelector('.cut-quote')).toHaveTextContent('Second');
  });
});

describe('the open thread’s card goes to its passage', () => {
  it('not while the thread waits to be placed: it has no button, and g does nothing', () => {
    const [first, second] = [7n, 8n].map((id) => threadMessage(id, [commentMessage(id, Author.OWNER, 'Why?', false, id)], PlacementState.UNCHANGED, id === 7n ? 'First' : 'Second'));
    const { posted } = liveScreen([first, { ...second, placement: { ...second.placement, version: 1n } }]);
    const open = (name: string) => {
      act(() => screen.getByRole('article', { name }).click());
      expect(openCards()).toEqual([name]);
      return within(screen.getByRole('article', { name })).queryByRole('button', { name: 'Go to passage' });
    };
    // What g asks of the frame: to show the passage.
    const asked = () => {
      const before = posted.length;
      key('g');
      return posted.slice(before);
    };

    expect(open('Thread on “First”')).toBeInTheDocument();
    expect(asked()).not.toEqual([]);
    expect(open('Thread on “Second”')).not.toBeInTheDocument();
    expect(asked()).toEqual([]);
  });
});

describe('threads step through unseen replies with n and Shift+n', () => {
  // Spec and Done have agent replies not opened yet, Other none; all three on one passage, in this order.
  const threeThreads = () => [
    threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?', true), commentMessage(2n, Author.AGENT, 'Speed.')]),
    threadMessage(8n, [commentMessage(3n, Author.OWNER, 'And this?', true, 8n)], PlacementState.UNCHANGED, 'Other'),
    { ...threadMessage(9n, [commentMessage(4n, Author.OWNER, 'Settled?', true, 9n), commentMessage(5n, Author.AGENT, 'Yes.', false, 9n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
  ];

  it('n opens the next thread with an unseen reply as the stepper’s › does, past those with none, the first with none open', () => {
    liveScreen(threeThreads());
    key('n');
    expect(openCards()).toEqual(['Thread on “Spec”']);
    key('n');
    expect(openCards()).toEqual(['Thread on “Done”']);
  });

  it('wrap around: Shift+n before the first opens the last, n after the last the first', async () => {
    const last = threadMessage(10n, [commentMessage(6n, Author.OWNER, 'More?', true, 10n), commentMessage(7n, Author.AGENT, 'No.', false, 10n)], PlacementState.UNCHANGED, 'Last');
    liveScreen([...threeThreads(), last]);
    key('n');
    expect(openCards()).toEqual(['Thread on “Spec”']);
    shiftN();
    expect(openCards()).toEqual(['Thread on “Last”']);
    // Spec's reply seen, Done is the first left.
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Thread on “Spec”' })).queryByText('New')).not.toBeInTheDocument());
    key('n');
    expect(openCards()).toEqual(['Thread on “Done”']);
  });

  it('Shift+n opens the previous one as the stepper’s ‹ does, the last with none open', () => {
    liveScreen(threeThreads());
    shiftN();
    expect(openCards()).toEqual(['Thread on “Done”']);
    shiftN();
    expect(openCards()).toEqual(['Thread on “Spec”']);
  });

  it('step too from the doc’s frame', async () => {
    liveScreen(threeThreads());
    fromFrame({ kind: 'step', to: 'previous', unread: true });
    expect(openCards()).toEqual(['Thread on “Done”']);
    // Once Done's reply is seen, Spec is the only one left to step to.
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Thread on “Done”' })).queryByText('New')).not.toBeInTheDocument());
    fromFrame({ kind: 'step', to: 'previous', unread: true });
    expect(openCards()).toEqual(['Thread on “Spec”']);
    fromFrame({ kind: 'step', to: 'next', unread: true });
    expect(openCards()).toEqual(['Thread on “Spec”']);
  });

  it('do nothing while typing, with another modifier held, under the list or the versions, or with nothing unseen', async () => {
    liveScreen(threeThreads());
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    // Between Spec and Done, which have unseen replies.
    act(() => card('Other').click());
    const reply = within(card('Other')).getByRole('textbox', { name: 'Reply' });
    key('n', {}, reply);
    key('N', { shiftKey: true }, reply);
    expect(openCards()).toEqual(['Thread on “Other”']);

    for (const over of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      key('n', over);
      shiftN(over);
    }
    key('N');
    expect(openCards()).toEqual(['Thread on “Other”']);

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    key('n');
    shiftN();
    act(() => screen.getByRole('button', { name: /^Threads \(/, pressed: true }).click());
    expect(openCards()).toEqual(['Thread on “Other”']);

    fromChip('All versions');
    key('n');
    fromFrame({ kind: 'step', to: 'next', unread: true });
    closeVersions();
    expect(openCards()).toEqual(['Thread on “Other”']);

    // Each read, and none left unseen.
    expect(stepper()).toBeInTheDocument();
    act(() => card('Spec').click());
    act(() => card('Done').click());
    act(() => card('Other').click());
    await waitFor(() => expect(stepper()).not.toBeInTheDocument());
    key('n');
    shiftN();
    expect(openCards()).toEqual(['Thread on “Other”']);
  });

  it('keep a comment being written as a draft', () => {
    liveScreen(threeThreads());
    onTestFinished(() => document.getSelection()!.removeAllRanges());
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 0, end: 1, rect: { top: 10, left: 5, width: 10, height: 16 }, focus: { top: 10, left: 15, width: 0, height: 16 }, handles: [] } });
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a thought');
    key('n');
    expect(openCards()).toEqual(['Thread on “Spec”']);
    expect(screen.queryByRole('form', { name: 'New comment' })).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'New comment on “#”' })).toHaveTextContent('Half a thought');
  });

  it('on a desktop, tell the arrows’ keys in their tooltips and in hints on them', () => {
    liveScreen(threeThreads());
    const [previous, next] = [within(stepper()!).getByRole('button', { name: 'Previous unread' }), within(stepper()!).getByRole('button', { name: 'Next unread' })];
    expect(previous).toHaveAccessibleDescription('Previous unread (Shift+n)');
    expect(previous).toHaveAttribute('aria-keyshortcuts', 'Shift+N');
    expect(next).toHaveAccessibleDescription('Next unread (n)');
    expect(next).toHaveAttribute('aria-keyshortcuts', 'n');
    expect(Array.from(stepper()!.querySelectorAll('.key-hint'), (h) => h.textContent)).toEqual(['⇧N', 'N']);
  });

  it('on a phone, tell › ’s in the tooltip alone, on the one button there', () => {
    phone();
    liveScreen(threeThreads());
    expect(stepper()).not.toBeInTheDocument();
    const unread = screen.getByRole('button', { name: /unread/i });
    expect(unread).toHaveTextContent(/^Unread 2 ›$/);
    expect(unread).toHaveAccessibleDescription('Next unread (n)');
    expect(unread).toHaveAttribute('aria-keyshortcuts', 'n');
    expect(unread.querySelectorAll('.key-hint')).toHaveLength(0);
  });

  describe('on a phone', () => {
    const sheet = (name = 'Thread') => screen.getByRole('dialog', { name });
    const press = (name: string, on?: string) => act(() => within(sheet(on)).getByRole('button', { name }).click());
    const select = (start: number, end: number) =>
      fromFrame({ kind: 'selection', seq: 1, selection: { start, end, rect: { top: 10, left: 5, width: 10, height: 16 }, focus: { top: 10, left: 15, width: 0, height: 16 }, handles: [] } });
    const ways = {
      Unread: () => act(() => screen.getByRole('button', { name: /^Unread/ }).click()),
      n: () => key('n'),
      'Shift+n': () => shiftN(),
    };
    // How the open thread's sheet, which has nothing unseen, rests before the step.
    const rests: Record<string, { rest: () => void; minimized?: boolean; full?: boolean }> = {
      'at the open height': { rest: () => {} },
      'at full screen': { rest: () => press('Full screen'), full: true },
      minimized: { rest: () => press('Minimize'), minimized: true },
      'minimized by a selection': { rest: () => select(2, 6), minimized: true },
      // Which alone minimizes it from there, but for typing in an edit.
      'minimized by a selection from full screen': {
        rest: () => {
          press('Full screen');
          select(2, 6);
        },
        minimized: true,
      },
    };
    const cases = Object.keys(rests).flatMap((at) => Object.keys(ways).map((by) => ({ at, by: by as keyof typeof ways })));

    it.each(cases)('$by from a sheet $at opens the thread to be read', ({ at, by }) => {
      phone();
      liveScreen(threeThreads());
      fromFrame({ kind: 'highlight-click', id: 't8' });
      const { rest, minimized = false, full = false } = rests[at];
      rest();
      expect(sheet().classList.contains('minimized')).toBe(minimized);

      ways[by]();

      expect(sheet().querySelector('.cut-quote')).toHaveTextContent(by === 'Shift+n' ? 'Spec' : 'Done');
      expect(sheet()).not.toHaveClass('minimized');
      expect(sheet().classList.contains('full')).toBe(full);
    });

    it('open a thread from a new comment’s minimized sheet at the open height, the comment staying a draft', () => {
      phone();
      liveScreen(threeThreads());
      writeOn(0, 1, 'Half a thought');
      press('Full screen', 'New comment');
      select(2, 6);
      expect(sheet('New comment')).toHaveClass('minimized');

      ways.Unread();

      expect(sheet().querySelector('.cut-quote')).toHaveTextContent('Spec');
      expect(sheet()).not.toHaveClass('minimized');
      expect(sheet()).not.toHaveClass('full');
      expect(screen.queryByRole('dialog', { name: 'New comment' })).not.toBeInTheDocument();
      act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
      expect(within(sheet('All threads')).getByRole('button', { name: /Your comment is a draft/ })).toBeInTheDocument();
    });
  });
});
