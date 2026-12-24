import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { boxMarkdown, typeInBox } from '../commentEditor/testing';
import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import { ScriptedReview } from './scriptedReview';
import { commentMessage, commentOnSpec, fromFrame, liveScreen, nextCall, phone, reviewOf, selectSpec, showScreen, threadMessage } from './screenTesting';

describe('drafts', () => {
  it('on a phone keep a reply with its quotes when Next, Close or a new comment takes its place, with a pencil on its marker', async () => {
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
    const at = (top: number) => [{ top, left: 0, width: 100, height: 16 }];
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 't7', rects: at(100) }, { id: 't8', rects: at(300) }] });
    const marker = () => screen.getAllByRole('button', { name: /^Thread,/ })[0];
    act(() => marker().click());
    const sheet = () => screen.getByRole('dialog', { name: 'Thread' });
    const range = document.createRange();
    range.setStart(within(sheet()).getByText('Speed. It scales too.').firstChild!, 0);
    range.setEnd(within(sheet()).getByText('Speed. It scales too.').firstChild!, 6);
    // Cleared first: without it, Quote showed only after another test had cleared the selection.
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const quote = await within(sheet()).findByRole('button', { name: 'Quote' });
    act(() => quote.click());
    typeInBox(within(sheet()).getByRole('textbox', { name: 'Reply under quote 1' }), 'How much?');
    const kept = () => {
      const card = within(sheet()).getByRole('article', { name: 'Thread on “Spec”' });
      expect(card.querySelector('.reply-quote')).toHaveTextContent('Speed.');
      expect(boxMarkdown(within(card).getByRole('textbox', { name: 'Reply under quote 1' }))).toBe('How much?');
    };

    act(() => within(sheet()).getByRole('button', { name: 'Next' }).click());
    expect(marker()).toHaveAccessibleName(expect.stringMatching(/^Thread, 2 messages.*; your reply is a draft$/));
    expect(marker().querySelector('.draft-badge .pencil')).not.toBeNull();
    expect(screen.getAllByRole('button', { name: /^Thread,/ })[1].querySelector('.draft-badge')).toBeNull();
    act(() => within(sheet()).getByRole('button', { name: 'Previous' }).click());
    kept();

    act(() => within(sheet()).getByRole('button', { name: 'Close' }).click());
    act(() => marker().click());
    kept();

    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    act(() => within(screen.getByRole('dialog', { name: 'New comment' })).getByRole('button', { name: 'Close' }).click());
    act(() => marker().click());
    kept();
  });

  it('keep a reply and a new comment, on their passage, and show those kept at once', async () => {
    const card = () => screen.getByRole('article', { name: 'Thread on “Spec”' });
    const first = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    act(() => card().click());
    typeInBox(within(card()).getByRole('textbox', { name: 'Reply' }), 'Half a reply');
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }), 'Half a comment');
    expect(card().querySelector('.draft-line')).toHaveTextContent('Your reply is a draft');
    expect(card().querySelector('.draft-line .pencil')).not.toBeNull();
    const drafts = first.review.savedDrafts;
    expect(drafts.replies).toEqual({ '7': [{ kind: 'text', text: 'Half a reply' }] });
    expect(Object.values(drafts.comments)).toEqual([{ anchor: { version: 2n, start: 2, end: 6, quote: 'Spec' }, text: 'Half a comment' }]);
    first.unmount();

    const { posted } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])], {}, { drafts, status: 'offline' });
    const unsent = await screen.findByRole('article', { name: 'New comment on “Spec”' });
    expect(unsent).toHaveTextContent('Half a comment');
    expect(unsent.querySelector('.draft-line')).toHaveTextContent('Your comment is a draft');
    expect(card().querySelector('.draft-line')).toHaveTextContent('Your reply is a draft');
    await waitFor(() =>
      expect((posted.findLast((m) => (m as { highlights?: unknown }).highlights) as { highlights: unknown[] }).highlights).toContainEqual(
        expect.objectContaining({ id: unsent.dataset.thread, kind: 'thread', start: 2, end: 6, opens: true }),
      ),
    );

    act(() => card().click());
    expect(boxMarkdown(within(card()).getByRole('textbox', { name: 'Reply' }))).toBe('Half a reply');
    expect(card().querySelector('.draft-line')).toBeNull();
    act(() => unsent.click());
    expect(boxMarkdown(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }))).toBe('Half a comment');
  });

  it('drop a draft once sent, emptied, discarded or its thread resolved', async () => {
    const other = threadMessage(8n, [commentMessage(2n, Author.OWNER, 'And this?', false, 8n)], PlacementState.UNCHANGED, 'Other');
    const { review } = liveScreen([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), other]);
    const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
    const write = (quote: string, text: string) => {
      act(() => card(quote).click());
      typeInBox(within(card(quote)).getByRole('textbox', { name: 'Reply' }), text);
    };
    const comment = () => within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' });
    const drafted = () => [...document.querySelectorAll('.draft-line')].map((l) => l.closest('article')!.getAttribute('aria-label'));

    write('Spec', 'Sent soon');
    write('Other', 'Emptied soon');
    expect(drafted()).toEqual(['Thread on “Spec”']);
    act(() => card('Spec').click());
    act(() => within(card('Spec')).getByRole('button', { name: 'Reply' }).click());
    await nextCall(review, 'reply');
    expect(drafted()).toEqual(['Thread on “Other”']);
    act(() => card('Other').click());
    typeInBox(within(card('Other')).getByRole('textbox', { name: 'Reply' }), '');
    act(() => card('Spec').click());
    expect(drafted()).toEqual([]);

    write('Other', 'Resolved soon');
    act(() => card('Spec').click());
    expect(drafted()).toEqual(['Thread on “Other”']);
    expect(Object.keys(review.savedDrafts.replies)).toEqual(['8']);
    act(() => review.event({ kind: 'threadUpdated', thread: other.id, resolved: { by: 'agent', at: new Date() } }));
    await waitFor(() => expect(drafted()).toEqual([]));

    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(comment(), 'Discarded soon');
    act(() => within(screen.getByRole('form', { name: 'New comment' })).getByRole('button', { name: 'Discard' }).click());
    selectSpec();
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    typeInBox(comment(), 'Emptied soon');
    typeInBox(comment(), ' ');
    fireEvent.keyDown(comment(), { key: 'Escape' });
    commentOnSpec('Sent at once');
    expect(screen.queryByRole('article', { name: 'New comment on “Spec”' })).not.toBeInTheDocument();

    expect(review.savedDrafts).toEqual({ replies: {}, comments: {} });
  });

  it('drop a reply draft once the live threads lack its thread, not while the review is offline', async () => {
    const reply = [{ kind: 'text' as const, text: 'Half a reply' }];
    // As this browser last saw the review, thread 8 already gone.
    const review = new ScriptedReview({
      review: reviewOf([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]),
      status: 'offline',
      drafts: { replies: { '7': reply, '8': reply }, comments: {} },
    });
    showScreen(review);
    const card = () => screen.getByRole('article', { name: 'Thread on “Spec”' });
    // Once the drafts loaded.
    await waitFor(() => expect(card().querySelector('.draft-line')).toHaveTextContent('Your reply is a draft'));
    expect(Object.keys(review.savedDrafts.replies)).toEqual(['7', '8']);

    act(() => review.setStatus('live'));
    await waitFor(() => expect(Object.keys(review.savedDrafts.replies)).toEqual(['7']));
  });

  it('on a phone, reopen a new comment made on an older version without scrolling, its passage not drawn', async () => {
    phone();
    const review = new ScriptedReview({
      review: reviewOf(),
      status: 'offline',
      drafts: { replies: {}, comments: { d1: { anchor: { version: 1n, start: 2, end: 6, quote: 'Spec' }, text: 'Half a comment' } } },
    });
    showScreen(review);
    // The doc scrolled down: a scroll to its top would move it.
    const rect = vi.mocked(Element.prototype.getBoundingClientRect);
    const phoneRect = rect.getMockImplementation()!;
    rect.mockImplementation(function (this: Element) {
      return this.matches('.doc-area') ? new DOMRect(0, -300, 400, 2000) : phoneRect.call(this);
    });
    const scrollTo = vi.spyOn(window, 'scrollTo');

    act(() => screen.getByRole('button', { name: /^Threads/ }).click());
    // Once the drafts loaded.
    const unsent = await within(screen.getByRole('dialog', { name: 'All threads' })).findByRole('button', { name: /Half a comment/ });
    act(() => unsent.click());
    expect(boxMarkdown(within(screen.getByRole('form', { name: 'New comment' })).getByRole('textbox', { name: 'Comment' }))).toBe('Half a comment');
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
