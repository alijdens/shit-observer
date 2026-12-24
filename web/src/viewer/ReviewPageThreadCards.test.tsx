// The threads' wiring to the instance and the browser's cache: what the cards show for a given state is
// ReviewScreen's (ReviewScreenThreadCards.test.tsx, ReviewScreenThreadSheets.test.tsx).
import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { event } from '../api/testing';
import { ReviewCache } from '../cache/reviewCache';
import { Author, PlacementState, ReopenThreadRequestSchema, ThreadUpdatedSchema } from '../protogen/shit/app/v1/thread_pb';
import { commentMessage, fromFrame, live, nextOf, threadMessage, type ThreadInit } from './testing';

describe('resolved threads', () => {
  const resolvedOn = (id: bigint, quote: string, state = PlacementState.UNCHANGED, start = 2n): ThreadInit => {
    const t = threadMessage(id, [commentMessage(id * 10n, Author.OWNER, `About ${quote}`, true, id)], state, quote);
    if (state !== PlacementState.DETACHED) t.placement = { ...t.placement, start, end: start + 1n };
    return { ...t, resolvedBy: Author.AGENT };
  };
  const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
  const articles = () => [...screen.getByRole('complementary', { name: 'Threads beside the doc' }).querySelectorAll('article')].map((a) => a.getAttribute('aria-label'));
  const rect = (top: number) => [{ top, left: 0, width: 100, height: 16 }];
  const open = threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]);

  it('leave the column once the cache has recorded their replies as seen', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const write = ReviewCache.prototype.markSeen;
    const marking = vi.spyOn(ReviewCache.prototype, 'markSeen').mockImplementation(async function (this: ReviewCache, review, thread, comment) {
      await gate;
      return write.call(this, review, thread, comment);
    });
    onTestFinished(() => marking.mockRestore());
    const answered = resolvedOn(11n, '#', PlacementState.UNCHANGED, 8n);
    await live([open, { ...answered, comments: [...answered.comments, commentMessage(111n, Author.AGENT, 'Done it.', false, 11n)] }]);
    fromFrame({ kind: 'positions', seq: 1, positions: [7, 11].map((id) => ({ id: `t${id}`, rects: rect(100 * id) })) });

    act(() => card('#').click());
    act(() => card('Spec').click());
    await act(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
    expect(marking).toHaveBeenCalledWith('r1', 11n, 111n);
    expect(articles()).toEqual(['Thread on “Spec”', 'Thread on “#”']);

    release();
    await waitFor(() => expect(articles()).toEqual(['Thread on “Spec”']));
  });

  it('are reopened through the instance, whose event shows them open', async () => {
    const { instance } = await live([open, resolvedOn(8n, 'Done', PlacementState.UNCHANGED, 4n)]);
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    act(() => screen.getByRole('tab', { name: /^Resolved/ }).click());
    act(() => screen.getByRole('button', { name: /Done/ }).click());

    act(() => within(card('Done')).getByRole('button', { name: 'Reopen' }).click());
    expect(anyUnpack((await nextOf(instance, 'ReopenThread')).request.params!, ReopenThreadRequestSchema)).toMatchObject({ thread: 8n });
    await event(instance, 4n, ThreadUpdatedSchema, { thread: 8n });
    await waitFor(() => expect(card('Done')).not.toHaveClass('resolved'));
  });
});
