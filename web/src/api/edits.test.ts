// @vitest-environment node
import 'fake-indexeddb/auto';

import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { EditDocRequestSchema, EditDocResponseSchema, TellAgentRequestSchema, TellAgentResponseSchema } from '../protogen/shit/app/v1/edit_pb';
import { editDoc, tellAgent, type Edit } from './edits';
import { acknowledge, setup } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const edit: Edit = { baseVersion: 10n, range: { start: 4, end: 9 }, oldText: 'little', newText: '**no**' };

describe('editDoc', () => {
  it('sends the edit as a command', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const saved = editDoc(client, 'r1', { ...edit, resolves: 7n });
    const request = await acknowledge(instance, 'EditDoc', EditDocResponseSchema, { outcome: { case: 'saved', value: { version: 13n } }, revision: 4n });
    expect(anyUnpack(request.params!, EditDocRequestSchema)).toMatchObject({
      review: 'r1',
      baseVersion: 10n,
      range: { start: 4n, end: 9n },
      oldText: 'little',
      newText: '**no**',
      resolves: 7n,
    });
    expect(await saved).toEqual({ outcome: { kind: 'saved', version: 13n }, revision: 4n });
  });

  it('settles no conflict thread unless told to', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const saved = editDoc(client, 'r1', edit);
    const request = await acknowledge(instance, 'EditDoc', EditDocResponseSchema, { outcome: { case: 'saved', value: { version: 13n } }, revision: 4n });
    expect(anyUnpack(request.params!, EditDocRequestSchema)!.resolves).toBeUndefined();
    await saved;
  });

  it.each([
    ['sent to the agent', { case: 'sentToAgent', value: { thread: 7n } }, { kind: 'sentToAgent', thread: 7n }],
    ['a conflict', { case: 'conflict', value: { version: 12n, range: { start: 6n, end: 14n } } }, { kind: 'conflict', version: 12n, range: { start: 6, end: 14 } }],
    ['an outcome this app doesn’t know', { case: undefined }, { kind: 'newer' }],
  ] as const)('reads %s', async (_, outcome, want) => {
    const { client, connect } = await setup();
    const instance = await connect();
    const answered = editDoc(client, 'r1', edit);
    await acknowledge(instance, 'EditDoc', EditDocResponseSchema, { outcome, revision: 5n });
    expect(await answered).toEqual({ outcome: want, revision: 5n });
  });
});

it('tells the agent', async () => {
  const { client, connect } = await setup();
  const instance = await connect();
  const told = tellAgent(client, 'r1');
  const request = await acknowledge(instance, 'TellAgent', TellAgentResponseSchema, { edits: 2, revision: 6n });
  expect(anyUnpack(request.params!, TellAgentRequestSchema)).toMatchObject({ review: 'r1' });
  expect(await told).toEqual({ edits: 2, revision: 6n });
});
