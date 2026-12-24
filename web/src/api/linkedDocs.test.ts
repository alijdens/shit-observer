// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { anyPack, anyUnpack } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, expect, it } from 'vitest';

import { ErrorCode, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { OpenLinkedDocRequestSchema, OpenLinkedDocResponseSchema } from '../protogen/shit/app/v1/linked_doc_pb';
import { LinkedDocRefusal_Reason, openLinkedDoc } from './linkedDocs';
import { newerMessage, nextRequest, setup } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

// Opens path in review r1 and answers it with response, returning what openLinkedDoc resolved with
// and the request the instance got.
async function open(path: string, response: MessageInitShape<typeof ResponseSchema>) {
  const { client, connect } = await setup();
  const instance = await connect();
  const opened = openLinkedDoc(client, 'r1', path);
  // Handled here, so a rejection the test awaits later doesn't count as unhandled meanwhile.
  opened.catch(() => {});
  const { request, delivery } = await nextRequest(instance);
  await instance.send(ResponseSchema, create(ResponseSchema, { ...response, id: request.id }));
  return { opened, request, delivery };
}

const answer = (outcome: MessageInitShape<typeof OpenLinkedDocResponseSchema>['outcome']) => ({
  outcome: { case: 'result' as const, value: anyPack(OpenLinkedDocResponseSchema, create(OpenLinkedDocResponseSchema, { outcome })) },
});

it('asks for the path as a query and resolves with the doc', async () => {
  const content = new Uint8Array([...new TextEncoder().encode('# Ñandú '), 0xff]);
  const { opened, request, delivery } = await open(
    '../README.md',
    answer({ case: 'doc', value: { path: 'README.md', content, sharedDoc: false } }),
  );
  expect(delivery).toBeUndefined();
  expect(request.method).toBe('OpenLinkedDoc');
  expect(anyUnpack(request.params!, OpenLinkedDocRequestSchema)).toMatchObject({ review: 'r1', path: '../README.md' });
  expect(await opened).toEqual({ kind: 'doc', path: 'README.md', content: '# Ñandú �', sharedDoc: false });
});

it('resolves with the refusal and its reason', async () => {
  const { opened } = await open(
    'leak.md',
    answer({ case: 'refusal', value: { reason: LinkedDocRefusal_Reason.OUTSIDE_ROOT, message: "docs/leak.md: outside the review's directory" } }),
  );
  expect(await opened).toEqual({
    kind: 'refused',
    reason: LinkedDocRefusal_Reason.OUTSIDE_ROOT,
    message: "docs/leak.md: outside the review's directory",
  });
});

it('rejects with the error of an unknown review', async () => {
  const { opened } = await open('other.md', { outcome: { case: 'error', value: { code: ErrorCode.NOT_FOUND, message: 'no review "r1"' } } });
  await expect(opened).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND, message: 'no review "r1"' });
});

it('resolves a response with an outcome it doesn’t know, as a newer shit may answer with, as needing a newer app', async () => {
  // How an outcome case added since decodes here.
  const { opened } = await open('other.md', { outcome: { case: undefined } });
  expect(await opened).toEqual({ kind: 'newer' });
});

it('resolves an outcome it doesn’t know, as a newer shit may answer with, as needing a newer app', async () => {
  const { opened } = await open('other.md', { outcome: { case: 'result', value: newerMessage(OpenLinkedDocResponseSchema) } });
  expect(await opened).toEqual({ kind: 'newer' });
});
