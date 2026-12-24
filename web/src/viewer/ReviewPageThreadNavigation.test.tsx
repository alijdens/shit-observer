// What the page shows of threads for a given state is ReviewScreen's (ReviewScreenThreadList.test.tsx and
// the others): this one depends on when the page reads the comments this device sent.
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { event } from '../api/testing';
import { ReviewCache } from '../cache/reviewCache';
import { typeInBox } from '../commentEditor/testing';
import { Author, CommentAddedSchema, ReplyResponseSchema } from '../protogen/shit/app/v1/thread_pb';
import { acknowledge, commentMessage, live, nextOf, threadMessage } from './testing';

describe('threads', () => {
  it('show a reply once while the instance answers it, whenever the sent comments are read', async () => {
    const { instance } = await live([threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')])]);
    const open = screen.getByRole('article', { name: 'Thread on “Spec”' });
    act(() => open.click());
    const reply = (text: string) => {
      typeInBox(within(open).getByRole('textbox', { name: 'Reply' }), text);
      act(() => within(open).getByRole('button', { name: 'Reply' }).click());
    };
    reply('Well?');
    const first = await nextOf(instance, 'Reply');
    expect(await within(open).findByText('Sending…')).toBeInTheDocument();

    // The next two reads of the sent comments, for the second reply and for the first one's answer,
    // end only when let: the first one began before the answer came.
    const read = ReviewCache.prototype.undelivered;
    const reads = vi.spyOn(ReviewCache.prototype, 'undelivered');
    onTestFinished(() => reads.mockRestore());
    const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    for (const h of held) {
      reads.mockImplementationOnce(async function (this: ReviewCache, review: string) {
        await h.promise;
        return read.call(this, review);
      });
    }
    reply('And?');
    await nextOf(instance, 'Reply');
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    await acknowledge(instance, first, { schema: ReplyResponseSchema, value: { comment: 3n, revision: 4n } });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));

    held[0].resolve();
    expect(await within(open).findByText('And?')).toBeInTheDocument();
    expect(within(open).getAllByText('Well?')).toHaveLength(1);
    held[1].resolve();
    // Sending until the review holds it.
    await act(() => reads.mock.results[1].value as Promise<unknown>);
    expect(within(open).getAllByText('Sending…')).toHaveLength(2);
    expect(within(open).getAllByText('Well?')).toHaveLength(1);
    await event(instance, 4n, CommentAddedSchema, { comment: commentMessage(3n, Author.OWNER, 'Well?') });
    await waitFor(() => expect(within(open).getAllByText('Sending…')).toHaveLength(1));
    expect(within(open).getAllByText('Well?')).toHaveLength(1);
  });
});
