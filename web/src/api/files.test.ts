// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, expect, it } from 'vitest';

import { ErrorCode, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { OpenFileRequestSchema, OpenFileResponseSchema } from '../protogen/shit/app/v1/open_file_pb';
import { lacksMethod } from './client';
import { AccessRequest_Reason, OpenFileRefusal_Reason, openFile } from './files';
import { PlacementState } from './threads';
import { newerMessage, nextRequest, setup } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

// Opens link from docs/spec.md in review r1 and answers it with response, returning what openFile
// resolved with and the request the instance got.
async function open(link: string, response: MessageInitShape<typeof ResponseSchema>, noRequest?: boolean) {
  const { client, connect } = await setup();
  const instance = await connect();
  const opened = openFile(client, 'r1', 'docs/spec.md', link, noRequest);
  // Handled here, so a rejection the test awaits later doesn't count as unhandled meanwhile.
  opened.catch(() => {});
  const { request, delivery } = await nextRequest(instance);
  await instance.send(ResponseSchema, create(ResponseSchema, { ...response, id: request.id }));
  return { opened, request, delivery };
}

const answer = (outcome: MessageInitShape<typeof OpenFileResponseSchema>['outcome']) => ({
  outcome: { case: 'result' as const, value: anyPack(OpenFileResponseSchema, create(OpenFileResponseSchema, { outcome })) },
});

it('asks for the link as a query and resolves with markdown', async () => {
  const content = new Uint8Array([...new TextEncoder().encode('# Ñandú '), 0xff]);
  const { opened, request, delivery } = await open(
    '../README.md#intro',
    answer({ case: 'markdown', value: { path: 'README.md', content, sharedDoc: false, fragment: 'intro' } }),
  );
  expect(delivery).toBeUndefined();
  expect(request.method).toBe('OpenFile');
  expect(anyUnpack(request.params!, OpenFileRequestSchema)).toMatchObject({ review: 'r1', from: 'docs/spec.md', link: '../README.md#intro', noRequest: false });
  expect(await opened).toEqual({ kind: 'markdown', path: 'README.md', content: '# Ñandú �', sharedDoc: false, fragment: 'intro', line: 0 });
});

it('asks for no access request when told to', async () => {
  const { request } = await open('diagram.png', answer({ case: 'image', value: { path: 'docs/diagram.png', mediaType: 'image/png' } }), true);
  expect(anyUnpack(request.params!, OpenFileRequestSchema)).toMatchObject({ link: 'diagram.png', noRequest: true });
});

it('resolves with text at its line', async () => {
  const { opened } = await open('main.go:42', answer({ case: 'text', value: { path: 'main.go', content: 'package main', line: 42 } }));
  expect(await opened).toEqual({ kind: 'text', path: 'main.go', content: 'package main', line: 42 });
});

it('resolves with the version of a file that joined the review, and its threads’ and passages’ placements in it', async () => {
  const recordedAt = new Date('2026-12-06T10:00:00Z');
  const version = { number: 3n, hash: 'hash3', recordedAt: timestampFromDate(recordedAt) };
  const placements = [{ thread: 7n, version: 3n, state: PlacementState.UNCHANGED, start: 8n, end: 12n }];
  const passages = [{ id: 7n, version: 3n, state: PlacementState.DETACHED, lostAt: 5n }];
  const joined = {
    version: { number: 3n, hash: 'hash3', recordedAt },
    placements: [{ thread: 7n, version: 3n, state: PlacementState.UNCHANGED, start: 8, end: 12 }],
    passages: [{ id: 7n, version: 3n, state: PlacementState.DETACHED, start: 0, end: 0, at: 5 }],
  };
  const text = await open('main.go', answer({ case: 'text', value: { path: 'main.go', content: 'package main', version, placements, passages } }));
  expect(await text.opened).toEqual({ kind: 'text', path: 'main.go', content: 'package main', line: 0, joined });
  const markdown = await open('plan.md', answer({ case: 'markdown', value: { path: 'plan.md', version, placements, passages } }));
  expect(await markdown.opened).toMatchObject({ kind: 'markdown', path: 'plan.md', joined });
});

it('resolves with an image', async () => {
  const content = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const { opened } = await open('diagram.png', answer({ case: 'image', value: { path: 'docs/diagram.png', mediaType: 'image/png', content } }));
  expect(await opened).toEqual({ kind: 'image', path: 'docs/diagram.png', mediaType: 'image/png', content });
});

it('resolves with the refusal, its reason and the file it is about', async () => {
  const { opened } = await open(
    '~/.env',
    answer({ case: 'refusal', value: { reason: OpenFileRefusal_Reason.NEEDS_APPROVAL, message: "~/.env: waits for the owner's approval", path: '~/.env' } }),
  );
  expect(await opened).toEqual({
    kind: 'refused',
    reason: OpenFileRefusal_Reason.NEEDS_APPROVAL,
    message: "~/.env: waits for the owner's approval",
    path: '~/.env',
  });
});

it('resolves with the access request a file that asks waits on', async () => {
  const expiresAt = new Date('2026-12-21T10:10:00Z');
  const value = {
    id: 'a1',
    number: 3,
    path: '.private/notes.md',
    reason: AccessRequest_Reason.MATCHES_ASK,
    pattern: '.*',
    approvalUrl: 'http://127.0.0.1:7331/access/a1',
    expiresAt: timestampFromDate(expiresAt),
  };
  const { opened } = await open('.private/notes.md', answer({ case: 'waiting', value }));
  expect(await opened).toEqual({ kind: 'waiting', request: { ...value, extension: '', expiresAt } });
});

it('rejects with the error of a shit that has no OpenFile', async () => {
  const { opened } = await open('other.md', { outcome: { case: 'error', value: { code: ErrorCode.UNKNOWN_METHOD, message: 'no method "OpenFile"' } } });
  const err = await opened.catch((e: unknown) => e);
  expect(lacksMethod(err)).toBe(true);
});

it('resolves an outcome it doesn’t know, as a newer shit may answer with, as needing a newer app', async () => {
  const { opened } = await open('other.md', { outcome: { case: 'result', value: newerMessage(OpenFileResponseSchema) } });
  expect(await opened).toEqual({ kind: 'newer' });
});
