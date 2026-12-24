// @vitest-environment node
import 'fake-indexeddb/auto';

import { create } from '@bufbuild/protobuf';
import { anyPack, anyUnpack, Int64ValueSchema, StringValueSchema, type Any } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { DeliveryAckSchema } from '../protogen/shit/channel/v1/channel_pb';
import { ErrorCode, EventSchema, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { command, lacksMethod, NotConnectedError, query, RequestError } from './client';
import { nextRequest, setup } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const echo = query('Echo', StringValueSchema, StringValueSchema);
const add = command('Add', StringValueSchema, StringValueSchema);

const textOf = (a: Any | undefined) => anyUnpack(a!, StringValueSchema)!.value;
const result = (id: string, value: string) =>
  create(ResponseSchema, { id, outcome: { case: 'result', value: anyPack(StringValueSchema, create(StringValueSchema, { value })) } });
const failure = (id: string, code: ErrorCode, message: string) =>
  create(ResponseSchema, { id, outcome: { case: 'error', value: { code, message } } });

describe('a query', () => {
  it('is sent as it is and resolves with its result', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const answer = client.request(echo, { value: 'hi' });
    const { request, delivery } = await nextRequest(instance);
    expect(delivery).toBeUndefined();
    expect(request.method).toBe('Echo');
    expect(textOf(request.params)).toBe('hi');
    await instance.send(ResponseSchema, result(request.id, 'echo hi'));
    expect((await answer).value).toBe('echo hi');
  });

  it('rejects with the error the instance answered', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const unknown = expect(client.request(query('Nope', StringValueSchema, StringValueSchema), {})).rejects.toMatchObject({
      code: ErrorCode.UNKNOWN_METHOD,
    });
    const failed = expect(client.request(echo, {})).rejects.toMatchObject({
      code: ErrorCode.FAILED_PRECONDITION,
      message: 'review r1 ended',
    });
    const [a, b] = [await nextRequest(instance), await nextRequest(instance)];
    await instance.send(ResponseSchema, failure(b.request.id, ErrorCode.FAILED_PRECONDITION, 'review r1 ended'));
    await instance.send(ResponseSchema, failure(a.request.id, ErrorCode.UNKNOWN_METHOD, 'no method "Nope"'));
    await failed;
    await unknown;
  });

  it('rejects a result of another type than the method’s', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const answer = expect(client.request(echo, {})).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    const { request } = await nextRequest(instance);
    await instance.send(
      ResponseSchema,
      create(ResponseSchema, {
        id: request.id,
        outcome: { case: 'result', value: anyPack(Int64ValueSchema, create(Int64ValueSchema, { value: 1n })) },
      }),
    );
    await answer;
  });

  it('fails without a connection, and when the connection ends before its response', async () => {
    const { client, connect, served } = await setup();
    await expect(client.request(echo, {})).rejects.toBeInstanceOf(NotConnectedError);
    const instance = await connect();
    const answer = client.request(echo, {});
    await nextRequest(instance);
    instance.close();
    await served();
    const pending = Symbol('pending');
    await expect(Promise.race([answer, Promise.resolve(pending)])).rejects.toBeInstanceOf(NotConnectedError);
  });
});

describe('connections', () => {
  it('are told to listeners as they start and as the last one ends', async () => {
    const { client, connect, served } = await setup();
    const seen: boolean[] = [];
    const stop = client.onConnection((connected) => seen.push(connected));
    expect(client.connected).toBe(false);
    const first = await connect();
    expect(client.connected).toBe(true);
    // A new connection replaces the first, whose end then changes nothing.
    const firstServed = served();
    const second = await connect();
    first.close();
    await firstServed;
    expect(client.connected).toBe(true);
    second.close();
    await served();
    expect(client.connected).toBe(false);
    expect(seen).toEqual([true, true, false]);
    stop();
    await connect();
    expect(seen).toEqual([true, true, false]);
  });
});

describe('a command', () => {
  it('is delivered and resolves with the response its acknowledgement carries, across a dropped connection', async () => {
    const { client, connect } = await setup();
    let instance = await connect();
    const answer = client.request(add, { value: 'x' });
    const first = await nextRequest(instance);
    expect(first.delivery).toBeDefined();
    expect(first.request.method).toBe('Add');
    instance.close();

    instance = await connect();
    const resent = await nextRequest(instance);
    expect(resent).toEqual(first);
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, {
        id: first.delivery!,
        reply: anyPack(ResponseSchema, result(first.request.id, 'x added')),
      }),
    );
    expect((await answer).value).toBe('x added');
    expect(await client.outbox.pending()).toEqual([]);
  });

  it('rejects with the error its acknowledgement carries', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const answer = expect(client.request(add, {})).rejects.toEqual(new RequestError(ErrorCode.NOT_FOUND, 'no such thread'));
    const { request, delivery } = await nextRequest(instance);
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, {
        id: delivery!,
        reply: anyPack(ResponseSchema, failure(request.id, ErrorCode.NOT_FOUND, 'no such thread')),
      }),
    );
    await answer;
  });

  it('rejects when its acknowledgement carries no response', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const answer = expect(client.request(add, {})).rejects.toMatchObject({ code: ErrorCode.INTERNAL });
    const { delivery } = await nextRequest(instance);
    await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery! }));
    await answer;
  });

  it('resolves in the tab that sent it when another tab’s connection delivered it', async () => {
    const sender = await setup();
    const other = await setup(sender.peers);
    const stored = new Promise<void>((resolve) => sender.client.outbox.subscribe((_, state) => state === 'pending' && resolve()));
    const answer = sender.client.request(add, { value: 'x' });
    await stored;
    const instance = await other.connect();
    const { request, delivery } = await nextRequest(instance);
    const acknowledged = new Promise<void>((resolve) =>
      other.client.outbox.subscribe((id, state) => id === delivery && state === 'acknowledged' && resolve()),
    );
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, result(request.id, 'x added')) }),
    );
    await acknowledged;

    await sender.connect();
    expect((await answer).value).toBe('x added');
  });
});

describe('lacksMethod', () => {
  it('tells a query or a command the instance answered as a method it doesn’t have from other errors', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const rejection = (p: Promise<unknown>) => p.then(() => undefined, (err: unknown) => err);
    const asked = rejection(client.request(query('Newer', StringValueSchema, StringValueSchema), {}));
    const sent = rejection(client.request(command('NewerCommand', StringValueSchema, StringValueSchema), {}));
    const refused = rejection(client.request(echo, {}));
    const received = [await nextRequest(instance), await nextRequest(instance), await nextRequest(instance)];
    const [a, b, c] = ['Newer', 'NewerCommand', 'Echo'].map((name) => received.find((r) => r.request.method === name)!);
    await instance.send(ResponseSchema, failure(a.request.id, ErrorCode.UNKNOWN_METHOD, 'no method "Newer"'));
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, {
        id: b.delivery!,
        reply: anyPack(ResponseSchema, failure(b.request.id, ErrorCode.UNKNOWN_METHOD, 'no method "NewerCommand"')),
      }),
    );
    await instance.send(ResponseSchema, failure(c.request.id, ErrorCode.FAILED_PRECONDITION, 'review r1 ended'));
    expect(lacksMethod(await asked)).toBe(true);
    expect(lacksMethod(await sent)).toBe(true);
    expect(lacksMethod(await refused)).toBe(false);
    expect(lacksMethod(new NotConnectedError('not connected to shit'))).toBe(false);
  });
});

describe('the commands sent', () => {
  it('are told to listeners as stored and as answered, and those not acknowledged are listed after a reload', async () => {
    const first = await setup();
    const told: [string, string | undefined][] = [];
    first.client.onCommand((c) => told.push([c.request.method, c.response?.outcome.case]));
    void first.client.request(add, { value: 'x' }).catch(() => {});
    await expect.poll(() => told).toEqual([['Add', undefined]]);
    first.client.close();

    // A reload: the page that sent it is gone, and its outbox still has it.
    const reloaded = await setup(first.peers);
    const [pending] = reloaded.client.pendingCommands();
    expect(pending.request.method).toBe('Add');
    expect(textOf(pending.request.params)).toBe('x');
    const answered = new Promise<string | undefined>((resolve) => reloaded.client.onCommand((c) => resolve(c.response?.outcome.case)));
    const instance = await reloaded.connect();
    const { request, delivery } = await nextRequest(instance);
    expect(delivery).toBe(pending.delivery);
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, failure(request.id, ErrorCode.FAILED_PRECONDITION, 'ended')) }),
    );
    expect(await answered).toBe('error');
    expect(reloaded.client.pendingCommands()).toEqual([]);
  });
});

describe('a command acknowledged', () => {
  it('is told to acknowledging listeners with its response, and kept in the outbox until they finished', async () => {
    const { client, connect, peers } = await setup();
    let listening!: (told: string) => void;
    const listened = new Promise<string>((resolve) => (listening = resolve));
    let release!: () => void;
    client.onAcknowledging(async ({ request, response }) => {
      listening(`${request.method} ${response.outcome.case === 'result' ? textOf(response.outcome.value) : '-'}`);
      await new Promise<void>((resolve) => (release = resolve));
    });
    const answer = client.request(add, { value: 'x' });
    const instance = await connect();
    const { request, delivery } = await nextRequest(instance);
    await instance.send(
      DeliveryAckSchema,
      create(DeliveryAckSchema, { id: delivery!, reply: anyPack(ResponseSchema, result(request.id, 'x added')) }),
    );
    expect(await listened).toBe('Add x added');
    // A reload now finds it still to send.
    const reloaded = await setup(peers);
    expect(reloaded.client.pendingCommands().map((c) => c.delivery)).toEqual([delivery]);
    release();
    expect((await answer).value).toBe('x added');
  });
});

describe('events', () => {
  it('reach the listeners of their scope only', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const got: string[] = [];
    client.subscribe({ kind: { case: 'review', value: 'r1' } }, (e) => got.push(`r1 ${e.revision} ${textOf(e.payload)}`));
    client.subscribe({ kind: { case: 'review', value: 'r2' } }, (e) => got.push(`r2 ${textOf(e.payload)}`));
    const stop = client.subscribe({ kind: { case: 'review', value: 'r1' } }, () => got.push('stopped'));
    stop();

    const event = (review: string, revision: bigint, value: string) =>
      instance.send(
        EventSchema,
        create(EventSchema, {
          scope: { kind: { case: 'review', value: review } },
          revision,
          payload: anyPack(StringValueSchema, create(StringValueSchema, { value })),
        }),
      );
    await event('r1', 7n, 'changed');
    await event('r3', 1n, 'nobody listens');
    await event('r2', 2n, 'changed');
    // Messages are handled in order, so once this answer arrives the events were.
    const answer = client.request(echo, {});
    await instance.send(ResponseSchema, result((await nextRequest(instance)).request.id, 'done'));
    await answer;
    expect(got).toEqual(['r1 7 changed', 'r2 changed']);
  });
});
