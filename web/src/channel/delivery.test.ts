// @vitest-environment node
import 'fake-indexeddb/auto';

import { create, toBinary } from '@bufbuild/protobuf';
import { anyIs, anyPack, anyUnpack, AnySchema, StringValueSchema, type Any } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DeliveryAckSchema, DeliverySchema } from '../protogen/shit/channel/v1/channel_pb';
import { raiseVersion } from '../storeTesting';
import { NewerStoreError } from '../storeVersion';
import { Deliveries, HANDLED_LIFETIME_MS, type DeliveryState, type Handler } from './delivery';
import { exportPublicKey, generateECDHKey } from './keys';
import { initiate, RejectedError, type Session } from './session';
import { pipe, respond, toHex } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const text = (value: string) => create(StringValueSchema, { value });
const textOf = (m: Any) => anyUnpack(m, StringValueSchema)!.value;

// A device is its static key.
const newDevice = generateECDHKey;

async function newInstance() {
  const key = await generateECDHKey();
  return { key, pub: await exportPublicKey(key.publicKey) };
}

type Device = CryptoKeyPair;
type Instance = Awaited<ReturnType<typeof newInstance>>;

// Opens a connection from dev to inst, and returns both ends' sessions.
async function connect(dev: Device, inst: Instance): Promise<{ device: Session; instance: Session }> {
  const [deviceEnd, instanceEnd] = pipe();
  const [device, accepted] = await Promise.all([
    initiate(deviceEnd, dev, inst.pub),
    respond(instanceEnd, inst.key, await generateECDHKey()),
  ]);
  return { device, instance: accepted.session };
}

type Received = { delivery: string; text: string } | { ack: string };

// The next delivery or acknowledgement the instance receives.
async function next(instance: Session): Promise<Received> {
  const m = await instance.receive();
  if (anyIs(m, DeliveryAckSchema)) return { ack: anyUnpack(m, DeliveryAckSchema)!.id };
  const d = anyUnpack(m, DeliverySchema)!;
  return { delivery: d.id, text: textOf(d.message!) };
}

// Everything the instance receives until the connection ends.
async function rest(instance: Session): Promise<Received[]> {
  const out: Received[] = [];
  for (;;) {
    try {
      out.push(await next(instance));
    } catch {
      return out;
    }
  }
}

function deliver(instance: Session, id: string, value: string): Promise<void> {
  return instance.send(DeliverySchema, create(DeliverySchema, { id, message: anyPack(StringValueSchema, text(value)) }));
}

function ack(instance: Session, id: string): Promise<void> {
  return instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id }));
}

// Resolves once id becomes state on d.
function until(d: Deliveries, id: string, state: DeliveryState): Promise<void> {
  return new Promise((resolve) => {
    const stop = d.subscribe((got, s) => {
      if (got === id && s === state) {
        stop();
        resolve();
      }
    });
  });
}

const ignore: Handler = () => {};

describe('deliveries from the device', () => {
  it('stay pending until the instance acknowledges them', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const d = await Deliveries.open(inst.pub, ignore);
    const c = await connect(dev, inst);
    void d.serve(c.device);
    const states: [string, DeliveryState][] = [];
    d.subscribe((id, s) => states.push([id, s]));

    const id = await d.send(StringValueSchema, text('a comment'));
    expect(await next(c.instance)).toEqual({ delivery: id, text: 'a comment' });
    expect(await d.state(id)).toBe('pending');
    expect(await d.pending()).toEqual([id]);

    const acknowledged = until(d, id, 'acknowledged');
    await ack(c.instance, id);
    await acknowledged;
    expect(await d.state(id)).toBe('acknowledged');
    expect(await d.pending()).toEqual([]);
    expect(states).toEqual([
      [id, 'pending'],
      [id, 'acknowledged'],
    ]);
  });

  it('pass the reply an acknowledgement carries to listeners, once', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    // Messages are handled in order, so once the marker is, the acknowledgements before it were.
    let markerHandled!: () => void;
    const marker = new Promise<void>((resolve) => (markerHandled = resolve));
    const d = await Deliveries.open(inst.pub, (m) => {
      if (textOf(m) === 'marker') markerHandled();
    });
    const c = await connect(dev, inst);
    void d.serve(c.device);
    const replies: string[] = [];
    d.subscribe((id, s, reply) => replies.push(`${id} ${s} ${reply ? textOf(reply) : '-'}`));
    const id = await d.send(StringValueSchema, text('a command'));
    await next(c.instance);
    const ackWith = (value: string) =>
      c.instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id, reply: anyPack(StringValueSchema, text(value)) }));

    await ackWith('done');
    await ackWith('done again');
    await c.instance.send(StringValueSchema, text('marker'));
    await marker;
    expect(replies).toEqual([`${id} pending -`, `${id} acknowledged done`]);
  });

  it('stay in the outbox until the acknowledging listeners finished, failed or not', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const d = await Deliveries.open(inst.pub, ignore);
    const c = await connect(dev, inst);
    void d.serve(c.device);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let listening!: (reply: string) => void;
    const listened = new Promise<string>((resolve) => (listening = resolve));
    let release!: () => void;
    d.onAcknowledging(async (_, reply) => {
      listening(textOf(reply!));
      await new Promise<void>((resolve) => (release = resolve));
    });
    d.onAcknowledging(() => Promise.reject(new Error('broken')));
    const id = await d.send(StringValueSchema, text('a command'));
    await next(c.instance);

    const acknowledged = until(d, id, 'acknowledged');
    await c.instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id, reply: anyPack(StringValueSchema, text('done')) }));
    expect(await listened).toBe('done');
    // A reload now finds it still to send.
    const reloaded = await Deliveries.open(inst.pub, ignore);
    expect(await reloaded.pending()).toEqual([id]);
    release();
    await acknowledged;
    expect(await reloaded.pending()).toEqual([]);
    expect(errors).toHaveBeenCalledWith('acknowledgement listener failed', new Error('broken'));
    errors.mockRestore();
  });

  it('are resent in order on the next connection after it drops mid-stream', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const d = await Deliveries.open(inst.pub, ignore);
    let c = await connect(dev, inst);
    const served = d.serve(c.device);
    const a = await d.send(StringValueSchema, text('a'));
    const b = await d.send(StringValueSchema, text('b'));
    const cc = await d.send(StringValueSchema, text('c'));
    expect(await next(c.instance)).toEqual({ delivery: a, text: 'a' });
    expect(await next(c.instance)).toEqual({ delivery: b, text: 'b' });
    const acknowledged = until(d, a, 'acknowledged');
    await ack(c.instance, a);
    await acknowledged;
    c.instance.close();
    await served;

    const dd = await d.send(StringValueSchema, text('d'));
    c = await connect(dev, inst);
    void d.serve(c.device);
    expect(await next(c.instance)).toEqual({ delivery: b, text: 'b' });
    expect(await next(c.instance)).toEqual({ delivery: cc, text: 'c' });
    expect(await next(c.instance)).toEqual({ delivery: dd, text: 'd' });
  });

  it('survive a reload', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const before = await Deliveries.open(inst.pub, ignore);
    const c = await connect(dev, inst);
    void before.serve(c.device);
    const a = await before.send(StringValueSchema, text('a'));
    const b = await before.send(StringValueSchema, text('b'));
    c.device.close();
    before.close();

    const after = await Deliveries.open(inst.pub, ignore);
    expect(await after.pending()).toEqual([a, b]);
    const c2 = await connect(dev, inst);
    void after.serve(c2.device);
    expect(await next(c2.instance)).toEqual({ delivery: a, text: 'a' });
    expect(await next(c2.instance)).toEqual({ delivery: b, text: 'b' });
  });

  it('are told to the browser’s other tabs as sent, go out on their connections, and are told acknowledged there', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const [sender, serving, idle] = await Promise.all([1, 2, 3].map(() => Deliveries.open(inst.pub, ignore)));
    const c = await connect(dev, inst);
    void serving.serve(c.device);
    const told = (tab: Deliveries) => new Promise<[string, string]>((resolve) => tab.onSentElsewhere((id, m) => resolve([id, textOf(m)])));
    const tolds = [told(serving), told(idle)];
    const acknowledged = (tab: Deliveries) =>
      new Promise<string>((resolve) => tab.subscribe((id, s, reply) => s === 'acknowledged' && resolve(`${id} ${reply ? textOf(reply) : '-'}`)));
    const acks = [acknowledged(sender), acknowledged(idle)];

    const id = await sender.send(StringValueSchema, text('a comment'));
    expect(await Promise.all(tolds)).toEqual([
      [id, 'a comment'],
      [id, 'a comment'],
    ]);
    expect(await next(c.instance)).toEqual({ delivery: id, text: 'a comment' });
    await c.instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id, reply: anyPack(StringValueSchema, text('done')) }));
    expect(await Promise.all(acks)).toEqual([`${id} done`, `${id} done`]);
    expect(await idle.pending()).toEqual([]);
  });

  it('are kept apart per instance', async () => {
    const [instA, instB] = await Promise.all([newInstance(), newInstance()]);
    const a = await Deliveries.open(instA.pub, ignore);
    const b = await Deliveries.open(instB.pub, ignore);
    const id = await a.send(StringValueSchema, text('for A'));
    expect(await a.pending()).toEqual([id]);
    expect(await b.pending()).toEqual([]);
  });

  it('are kept when a newer app changed their store, which is refused as newer', async () => {
    const inst = await newInstance();
    const before = await Deliveries.open(inst.pub, ignore);
    await before.send(StringValueSchema, text('a comment'));
    before.close();
    await raiseVersion('shit-delivery', 2000);

    await expect(Deliveries.open(inst.pub, ignore)).rejects.toThrow(NewerStoreError);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('shit-delivery');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const kept = await new Promise<number>((resolve, reject) => {
      const req = db.transaction('outbox').objectStore('outbox').count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    expect(kept).toBe(1);
  });

  it('kept before the schema version are still pending once their database moves to it', async () => {
    const inst = await newInstance();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('shit-delivery', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        const outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        outbox.createIndex('peer-id', ['peer', 'id'], { unique: true });
        outbox.add({ peer: toHex(inst.pub), id: 'old', message: toBinary(AnySchema, anyPack(StringValueSchema, text('a comment'))) });
        db.createObjectStore('handled', { keyPath: ['peer', 'id'] }).createIndex('handled-at', 'handledAt');
        db.createObjectStore('acknowledged', { keyPath: ['peer', 'id'] }).createIndex('acknowledged-at', 'acknowledgedAt');
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    const d = await Deliveries.open(inst.pub, ignore);
    expect(d['db'].version).toBe(1000);
    expect(await d.pending()).toEqual(['old']);
  });

  it('open when another tab raised their version past the one they were adding a handler’s store at', async () => {
    const inst = await newInstance();
    (await Deliveries.open(inst.pub, ignore)).close();
    const open = indexedDB.open.bind(indexedDB);
    let raced = false;
    indexedDB.open = (name, version) => {
      if (version !== undefined && !raced) {
        raced = true;
        const other = open(name, version + 1);
        other.onupgradeneeded = () => other.result.createObjectStore('other');
        other.onsuccess = () => other.result.close();
      }
      return open(name, version);
    };

    const d = await Deliveries.open(inst.pub, ignore, { stores: ['replies'] });
    expect(raced).toBe(true);
    expect([...d['db'].objectStoreNames]).toEqual(expect.arrayContaining(['other', 'replies']));
  });
});

describe("the instance's deliveries", () => {
  it('are acknowledged only once handled, and handled once', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const handled: string[] = [];
    const failure = new Error('not persisted');
    const handler: Handler = async (m) => {
      handled.push(textOf(m));
      if (handled.length === 1) throw failure;
    };
    const d = await Deliveries.open(inst.pub, handler);
    let c = await connect(dev, inst);
    const served = d.serve(c.device);
    const received = rest(c.instance);
    await deliver(c.instance, 'x', 'reply');
    expect(await served).toBe(failure);
    expect(await received).toEqual([]);

    c = await connect(dev, inst);
    void d.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    expect(handled).toEqual(['reply', 'reply']);

    d.close();
    const reloaded = await Deliveries.open(inst.pub, handler);
    c = await connect(dev, inst);
    void reloaded.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    expect(handled).toEqual(['reply', 'reply']);
  });

  it("commit what the handler writes through the delivery's transaction with the record that it was handled", async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    // A database a version without the handler's store created.
    (await Deliveries.open(inst.pub, ignore)).close();
    let calls = 0;
    const failure = new Error('failed after writing');
    const handler: Handler = (m, delivery) => {
      calls++;
      delivery!.tx.objectStore('replies').put(textOf(m), delivery!.id);
      if (calls === 1) throw failure;
    };
    const d = await Deliveries.open(inst.pub, handler, { stores: ['replies'] });
    const replies = () =>
      new Promise<unknown[]>((resolve, reject) => {
        const req = d['db'].transaction('replies').objectStore('replies').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

    let c = await connect(dev, inst);
    const served = d.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await served).toBe(failure);
    expect(await replies()).toEqual([]);

    c = await connect(dev, inst);
    void d.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    expect(calls).toBe(2);
    expect(await replies()).toEqual(['reply']);
  });

  it('record a delivery as handled in the same commit as what the handler writes', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    let seen: Promise<{ replies: unknown[]; handled: unknown[] }> | undefined;
    const handler: Handler = (m, delivery) => {
      delivery!.tx.objectStore('replies').put(textOf(m), delivery!.id);
      // IndexedDB runs this read only once tx has finished, and before any transaction opened after it.
      const read = d['db'].transaction(['replies', 'handled']);
      const all = (store: string) =>
        new Promise<unknown[]>((resolve, reject) => {
          const req = read.objectStore(store).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      seen = Promise.all([all('replies'), all('handled')]).then(([replies, handled]) => ({ replies, handled }));
    };
    const d = await Deliveries.open(inst.pub, handler, { stores: ['replies'] });
    const c = await connect(dev, inst);
    void d.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    const { replies, handled } = await seen!;
    expect(replies).toEqual(['reply']);
    expect(handled).toEqual([expect.objectContaining({ id: 'x' })]);
  });

  it('are handled once when the handler waits on something besides the transaction', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const handled: string[] = [];
    const d = await Deliveries.open(inst.pub, async (m) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      handled.push(textOf(m));
    });
    const c = await connect(dev, inst);
    void d.serve(c.device);
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    await deliver(c.instance, 'x', 'reply');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    expect(handled).toEqual(['reply']);
  });

  it('are forgotten once handled longer ago than the lifetime', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    let now = 1_000_000;
    const handled: string[] = [];
    const handler: Handler = (m) => void handled.push(textOf(m));
    const run = async (...ids: string[]) => {
      const d = await Deliveries.open(inst.pub, handler, { now: () => now });
      const c = await connect(dev, inst);
      void d.serve(c.device);
      for (const id of ids) {
        await deliver(c.instance, id, id);
        expect(await next(c.instance)).toEqual({ ack: id });
      }
      c.device.close();
      d.close();
    };
    await run('old');
    now += HANDLED_LIFETIME_MS;
    await run('recent');
    now += 1;
    await run('old', 'recent');
    expect(handled).toEqual(['old', 'recent', 'old']);
  });

  it('pass other messages to the handler unacknowledged', async () => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const handled: string[] = [];
    const d = await Deliveries.open(inst.pub, (m) => void handled.push(textOf(m)));
    const c = await connect(dev, inst);
    void d.serve(c.device);
    await c.instance.send(StringValueSchema, text('listening'));
    await deliver(c.instance, 'x', 'tracked');
    expect(await next(c.instance)).toEqual({ ack: 'x' });
    expect(handled).toEqual(['listening', 'tracked']);
  });

  it.each([
    ['no id', { id: '' }],
    ['a long id', { id: 'x'.repeat(65) }],
    ['no message', { id: 'x', message: undefined }],
  ])('with %s end the connection', async (_, fields) => {
    const [dev, inst] = await Promise.all([newDevice(), newInstance()]);
    const d = await Deliveries.open(inst.pub, ignore);
    const c = await connect(dev, inst);
    const served = d.serve(c.device);
    await c.instance.send(
      DeliverySchema,
      create(DeliverySchema, { message: anyPack(StringValueSchema, text('x')), ...fields }),
    );
    expect(await served).toBeInstanceOf(RejectedError);
  });
});
