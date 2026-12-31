import { create } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';

import { CannotShare_Reason, GetShareResponseSchema } from '../protogen/shit/app/v1/share_pb';
import type { Client } from './client';
import { getShare } from './share';

const since = new Date('2026-12-29T10:42:00Z');
const at = { seconds: BigInt(since.getTime() / 1000) };

type Answer = Parameters<typeof create<typeof GetShareResponseSchema>>[1];

// What getShare makes of the instance's answer.
const read = (answer: Answer) => getShare({ request: async () => create(GetShareResponseSchema, answer) } as unknown as Client, 'r1');

describe('getShare', () => {
  it('reads the link, and who is in under the names they typed', async () => {
    const ana = { id: 'a1', always: true, name: 'Ana\nLópez', since: at };
    const tomas = { id: 't1', name: 'Tomás', commentedAs: 'Tom', since: at };
    expect(await read({ state: { case: 'shared', value: { link: 'https://x/join#k', since: at, guests: [ana, tomas] } }, always: [ana] })).toEqual({
      state: {
        kind: 'shared',
        link: 'https://x/join#k',
        since,
        guests: [
          { id: 'a1', always: true, name: 'Ana López', since },
          { id: 't1', always: false, name: 'Tomás', commentedAs: 'Tom', since },
        ],
      },
      always: [{ id: 'a1', always: true, name: 'Ana López', since }],
    });
  });

  it('calls a guest whose name shows as nothing a guest', async () => {
    const share = await read({ state: { case: 'notShared', value: {} }, always: [{ id: 'a1', always: true, name: ' \n', since: at }] });
    expect(share).toMatchObject({ state: { kind: 'not_shared' }, always: [{ name: 'Guest' }] });
  });

  it('reads why the review can’t be shared', async () => {
    expect((await read({ state: { case: 'cannotShare', value: { reason: CannotShare_Reason.NO_RELAY } } })).state).toEqual({ kind: 'cannot_share', reason: 'no_relay' });
  });
});
