import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { ThreadPlacement } from '../api/threads';
import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import type { ScriptedReview } from './scriptedReview';
import { commentMessage, doc, fromFrame, highlights, lastChanges, liveScreen, location, nextCall, phone, settle, threadMessage } from './screenTesting';

describe('threads', () => {
  it('show comment markdown with its HTML as text, and how each passage changed, a detached thread with an unseen reply at the column’s top', () => {
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, '*Because* <b>bold</b><script>window.pwned = 1</script><img src=x onerror="window.pwned = 1">')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'On an edited passage', false, 8n)], PlacementState.EDITED, 'old words'),
      threadMessage(9n, [commentMessage(4n, Author.OWNER, 'On a rewritten passage', false, 9n)], PlacementState.REWRITTEN, 'replaced words'),
      threadMessage(10n, [commentMessage(5n, Author.OWNER, 'On a moved passage', false, 10n)], PlacementState.MOVED, 'moved words'),
      threadMessage(11n, [commentMessage(6n, Author.OWNER, 'On a lost passage', true, 11n), commentMessage(12n, Author.AGENT, 'It went.', false, 11n)], PlacementState.DETACHED, 'lost words'),
    ]);
    const agent = screen.getByText('Because').closest('.comment-text')!;
    expect(agent.querySelector('em')).toHaveTextContent('Because');
    expect(agent).toHaveTextContent('Because <b>bold</b><script>window.pwned = 1</script><img src=x onerror="window.pwned = 1">');
    expect(document.querySelector('.review b, .review script, .review img')).toBeNull();

    const note = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` }).querySelector('.passage-note')!;
    expect(note('old words')).toHaveTextContent(/^Changed since your commentCompare$/);
    expect(note('replaced words')).toHaveTextContent(/^Changed since your commentCompare$/);
    for (const quote of ['Spec', 'moved words']) {
      expect(screen.getByRole('article', { name: `Thread on “${quote}”` }).querySelector('.passage-note, .quote')).toBeNull();
    }
    expect(document.querySelector('.quote')).toBeNull();
    const detached = screen.getByRole('article', { name: 'Thread on “lost words”' });
    expect(detached).toHaveTextContent('Text removed since your comment');
    expect(detached.closest<HTMLElement>('.column-box')!.style.top).toBe('0px');
  });

  describe('Show in doc', () => {
    const v1 = 'One.\n\nKept line.\nThe old words.\n\nThree.\n\nFour.\n';
    const v3 = 'One, new.\n\nKept line.\nThe new words.\n\nThree.\n\nFour, new.\n';
    // Placed from a line the agent left as it was, so only its range's end reaches the change.
    const rewritten = { state: PlacementState.EDITED, start: v3.indexOf('Kept line.'), end: v3.indexOf('The new') + 'The new words.'.length };
    const changeReveals = (posted: unknown[]) =>
      posted.flatMap((m) => ((m as { kind: string }).kind === 'reveal' && (m as { id: string }).id.startsWith('change-') ? [(m as { id: string }).id] : []));
    const bar = () => screen.getByRole('region', { name: 'Changes' });
    const stepTo = (name: string) => act(() => within(bar()).getByRole('button', { name }).click());

    // A thread made on v1, which only the instance has, and the latest version, v3, in which the agent changed
    // three passages: the thread's is the second.
    function changed(latest = v3, placement: Omit<ThreadPlacement, 'thread' | 'version'> = rewritten) {
      const t = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]);
      const start = BigInt(v1.indexOf('The old words.'));
      const page = liveScreen([{ ...t, anchor: { version: 1n, start, end: start + 14n, quote: 'The old words.' } }]);
      act(() => page.review.event({ kind: 'docChanged', doc: doc(3n, latest, [{ thread: 7n, version: 3n, ...placement }]) }));
      expect(screen.getByText('v3')).toBeInTheDocument();
      return page;
    }

    // The page fetches v1, asked for by the comparison.
    async function serveV1(review: ScriptedReview) {
      const call = await nextCall(review, 'getVersion');
      expect(call.args[0]).toBe(1n);
      await settle(() => call.answer(doc(1n, v1)));
      await waitFor(() => expect(bar()).toHaveTextContent('Changes from v1 to v3'));
    }

    it('compares the version commented on with the latest, starting at the passage’s change, the thread still open beside it', async () => {
      const { review, posted } = changed();
      const card = () => screen.getByRole('article', { name: 'Thread on “The old words.”' });
      act(() => card().click());
      act(() => within(card()).getByRole('button', { name: 'Compare' }).click());
      act(() => within(card()).getByRole('button', { name: 'Show in doc' }).click());
      await serveV1(review);

      expect(bar()).toHaveTextContent('2 of 3');
      // Never the first change on the way.
      await waitFor(() => expect(changeReveals(posted)).toEqual(['change-1']));
      expect(lastChanges(posted)).toHaveLength(3);
      expect(card()).toHaveClass('active');
      expect(highlights(posted)).toEqual([expect.objectContaining({ id: 't7', kind: 'open' })]);

      stepTo('Next change');
      expect(bar()).toHaveTextContent('3 of 3');
      stepTo('Previous change');
      stepTo('Previous change');
      expect(bar()).toHaveTextContent('1 of 3');
      await waitFor(() => expect(changeReveals(posted)).toEqual(['change-1', 'change-2', 'change-1', 'change-0']));

      // Asked again, it goes back to the passage's change.
      act(() => within(card()).getByRole('button', { name: 'Show in doc' }).click());
      expect(bar()).toHaveTextContent('2 of 3');

      stepTo('Close');
      expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
      expect(card()).toHaveClass('active');
    });

    it('starts at the change where a removed passage was', async () => {
      const gone = 'One, new.\n\nThree.\n\nFour, new.\n';
      const { review } = changed(gone, { state: PlacementState.DETACHED, start: 0, end: 0, at: gone.indexOf('Three.') });
      act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
      const list = screen.getByRole('complementary', { name: 'All threads' });
      act(() => within(list).getByRole('tab', { name: /^Detached/ }).click());
      act(() => within(list).getByRole('button', { name: /old words/ }).click());
      const card = screen.getByRole('article', { name: 'Thread on “The old words.”' });
      act(() => within(card).getByRole('button', { name: 'View original quote' }).click());
      act(() => within(card).getByRole('button', { name: 'Show in doc' }).click());
      await serveV1(review);
      expect(bar()).toHaveTextContent('2 of 3');
    });

    it('starts at the first change when none holds the passage', async () => {
      const same = v1.replace('One.', 'One, new.').replace('Four.', 'Four, new.');
      const start = same.indexOf('The old words.');
      const { review } = changed(same, { state: PlacementState.EDITED, start, end: start + 14 });
      const card = screen.getByRole('article', { name: 'Thread on “The old words.”' });
      act(() => card.click());
      act(() => within(card).getByRole('button', { name: 'Compare' }).click());
      act(() => within(card).getByRole('button', { name: 'Show in doc' }).click());
      await serveV1(review);
      expect(bar()).toHaveTextContent('1 of 2');
    });

    it('on a phone minimizes the thread’s sheet, the comparison’s navigator in the threads’ bar’s place under it, giving way to an open sheet’s actions', async () => {
      phone();
      const { review } = changed();
      act(() => screen.getByRole('button', { name: 'Threads (1)' }).click());
      act(() => within(screen.getByRole('dialog', { name: 'All threads' })).getByRole('button', { name: /old words/ }).click());
      const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
      act(() => within(sheet()).getByRole('button', { name: 'Compare' }).click());
      expect(sheet()).not.toHaveClass('minimized');
      act(() => within(sheet()).getByRole('button', { name: 'Show in doc' }).click());
      expect(sheet()).toHaveClass('minimized');
      await serveV1(review);
      expect(bar()).toHaveTextContent('2 of 3');
      expect(sheet()).toHaveClass('minimized');
      expect(screen.queryByRole('navigation', { name: 'Threads' })).not.toBeInTheDocument();
      // Drawn over the room the sheet keeps under its header, as the threads' bar is.
      expect(bar().parentElement).toHaveClass('bottom-bar', 'over-sheet');

      act(() => within(sheet()).getByRole('button', { name: 'Expand' }).click());
      expect(screen.queryByRole('region', { name: 'Changes' })).not.toBeInTheDocument();
      expect(within(screen.getByRole('navigation', { name: 'Threads' })).getByRole('button', { name: 'Resolve' })).toBeInTheDocument();
      act(() => within(sheet()).getByRole('button', { name: 'Minimize' }).click());
      expect(bar()).toBeInTheDocument();
    });

    it('hides the threads once a version comes, which makes the comparison one of two older versions', async () => {
      const { review } = changed();
      const card = screen.getByRole('article', { name: 'Thread on “The old words.”' });
      act(() => card.click());
      act(() => within(card).getByRole('button', { name: 'Compare' }).click());
      act(() => within(card).getByRole('button', { name: 'Show in doc' }).click());
      await serveV1(review);
      const column = () => screen.queryByRole('complementary', { name: 'Threads beside the doc' });
      expect(column()).toBeInTheDocument();

      const v4 = `${v3}\nFive.\n`;
      act(() => review.event({ kind: 'docChanged', doc: doc(4n, v4, [{ thread: 7n, version: 4n, ...rewritten }]) }));
      // While v3 is fetched again, the frame keeps its content, which v4's placements aren't for.
      expect((await nextCall(review, 'getVersion')).args[0]).toBe(3n);
      expect(column()).not.toBeInTheDocument();
    });
  });

  it('open a comment’s link to a file as a doc’s, from the file the comment is on, a web link in a new tab, and only show any other', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    const { review } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.AGENT, 'See [the plan](docs/notes/plan.md), [the site](<https://example.com/a b>) or [the archive](ftp://example.com).')]),
    ]);
    act(() => screen.getByText('the archive').click());
    const notice = screen.getByRole('status', { name: 'Link not opened' });
    fireEvent.click(within(notice).getByRole('button', { name: 'Details' }));
    expect(notice).toHaveTextContent('This one goes to ftp://example.com.');
    // The click on the preview's link opened its thread too.
    expect(location()).toBe('/r/r1?thread=7');
    expect(review.calls).toEqual([]);

    act(() => screen.getByRole('link', { name: 'the site' }).click());
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/a%20b', '_blank', 'noopener,noreferrer');
    expect(screen.queryByRole('status', { name: 'Link not opened' })).not.toBeInTheDocument();
    expect(location()).toBe('/r/r1?thread=7');
    expect(review.calls).toEqual([]);

    act(() => screen.getByRole('link', { name: 'the plan' }).click());
    const call = await nextCall(review, 'openFile');
    expect(call.args).toEqual(['docs/specs/spec.md', 'docs/notes/plan.md']);
    await settle(() => call.answer({ kind: 'markdown', path: 'docs/notes/plan.md', content: '# Plan', sharedDoc: false, fragment: '', line: 0 }));
    expect(location()).toBe('/r/r1#file=docs%2Fnotes%2Fplan.md');
    expect(screen.getByText('Read-only')).toBeInTheDocument();
  });

  it('take replies, and resolve and reopen, resolved ones saying who resolved them', async () => {
    const { review } = liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      { ...threadMessage(8n, [commentMessage(2n, Author.OWNER, 'Settled', false, 8n)], PlacementState.UNCHANGED, 'Done'), resolvedBy: Author.AGENT },
    ]);
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    expect(within(open).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
    act(() => open.click());
    typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), 'Well?');
    act(() => within(open).getByRole('button', { name: 'Reply' }).click());
    expect((await nextCall(review, 'reply')).args).toEqual([7n, 'Well?']);
    expect(within(open).getByText('Sending…')).toBeInTheDocument();

    act(() => within(open).getByRole('button', { name: 'Resolve' }).click());
    expect((await nextCall(review, 'resolve')).args).toEqual([7n]);

    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: 'Resolved (1)' }).click());
    act(() => screen.getByRole('button', { name: /Done/ }).click());
    const resolved = screen.getByRole('article', { name: 'Thread on “Done”' });
    expect(resolved).toHaveTextContent('Resolved by the agent');
    act(() => within(resolved).getByRole('button', { name: 'Reopen' }).click());
    expect((await nextCall(review, 'reopen')).args).toEqual([8n]);
  });

  it('take replies quoting passages of an agent comment', async () => {
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed. It scales too.')])]);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
    onTestFinished(() => {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      document.getSelection()!.removeAllRanges();
    });
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    const agentText = within(open).getByText('Speed. It scales too.').firstChild!;
    const quote = async (from: number, to: number) => {
      const range = document.createRange();
      range.setStart(agentText, from);
      range.setEnd(agentText, to);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      const button = await within(open).findByRole('button', { name: 'Quote' });
      act(() => button.click());
    };

    await quote(0, 6);
    typeInBox(within(open).getByRole('textbox', { name: 'Reply under quote 1' }), 'How much?');
    await quote(7, 21);
    typeInBox(within(open).getByRole('textbox', { name: 'Reply under quote 2' }), 'To what?');
    act(() => within(open).getByRole('button', { name: 'Reply' }).click());
    expect((await nextCall(review, 'reply')).args).toEqual([7n, '> Speed.\n\nHow much?\n\n> It scales too.\n\nTo what?']);
  });

  it('on a phone, keep a reply being written to its thread when Next opens another', async () => {
    phone();
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?'), commentMessage(2n, Author.AGENT, 'Speed. It scales too.')]),
      threadMessage(8n, [commentMessage(3n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'),
    ]);
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
    onTestFinished(() => {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect;
      document.getSelection()!.removeAllRanges();
    });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const agentText = within(sheet()).getByText('Speed. It scales too.').firstChild!;
    const range = document.createRange();
    range.setStart(agentText, 0);
    range.setEnd(agentText, 6);
    // Cleared first: without it, Quote showed only after another test had cleared the selection.
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const quote = await within(sheet()).findByRole('button', { name: 'Quote' });
    act(() => quote.click());
    typeInBox(within(sheet()).getByRole('textbox', { name: 'Reply under quote 1' }), 'How much?');

    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    const next = within(sheet()).getByRole('article', { name: 'Thread on “Done”' });
    expect(boxMarkdown(within(next).getByRole('textbox', { name: 'Reply' }))).toBe('');
    expect(within(next).queryByRole('textbox', { name: 'Reply under quote 1' })).not.toBeInTheDocument();
  });

  it('on a phone, show the start of each thread’s passage atop its sheet, following Previous and Next', () => {
    phone();
    liveScreen([
      threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]),
      threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Done'),
    ]);
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: [{ top: 100, left: 0, width: 100, height: 16 }] }] });
    act(() => screen.getByRole('button', { name: /^Thread,/ }).click());
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const quotes = () => Array.from(sheet().querySelectorAll('.cut-quote'), (q) => q.textContent);
    expect(quotes()).toEqual(['Spec']);
    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    expect(quotes()).toEqual(['Done']);
    act(() => within(sheet()).getByRole('button', { name: 'Previous' }).click());
    expect(quotes()).toEqual(['Spec']);
  });
});
