// Acknowledged delivery over the channel, the device's side:
// a message that must arrive is kept in IndexedDB until the instance acknowledges it, sent
// again on every new connection until then, and the instance's own deliveries are handled once.
// The Go side is internal/connections.
import { create, fromBinary, toBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { anyIs, anyPack, anyUnpack, AnySchema, type Any } from '@bufbuild/protobuf/wkt';

import { DeliveryAckSchema, DeliverySchema } from '../protogen/shit/channel/v1/channel_pb';
import { Steps } from '../storeUpgrade';
import { NewerStoreError, openError } from '../storeVersion';
import { toHex } from './bytes';
import { RejectedError, type Session } from './session';

export type DeliveryState = 'pending' | 'acknowledged';

// What a handler gets with a delivery: its id, and the readwrite transaction that records it as
// handled, over the handler's stores (DeliveriesOptions.stores). What the handler writes through tx
// commits with that record, or not at all, so it takes effect once. Like any IndexedDB transaction, tx
// commits once the handler waits on anything but its requests: writes after that aren't covered.
export interface Delivered {
  id: string;
  tx: IDBTransaction;
}

// Handles a message the instance sent. A connection's messages are handled one at a time, in order.
// For a delivery, it resolves once what the message carries is persisted; a rejection ends the
// connection without acknowledging it, so the instance sends it again on the next one.
export type Handler = (message: Any, delivery?: Delivered) => Promise<void> | void;

// How long a handled delivery's id is remembered, as on the instance (store.HandledDeliveryLifetime):
// the instance resends on every connection until acknowledged, so only after a device stayed away this
// long could a delivery it handled come again.
export const HANDLED_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

// Matches the instance's bound on the ids it accepts.
const MAX_ID_BYTES = 64;

const DATABASE = 'shit-delivery';
// What the device sent and the instance hasn't acknowledged, keyed by an increasing seq: the order
// they were sent in, across tabs.
const OUTBOX = 'outbox';
const OUTBOX_BY_ID = 'peer-id';
// The instance's deliveries this device handled.
const HANDLED = 'handled';
const HANDLED_BY_TIME = 'handled-at';
// The acknowledgements of deliveries another tab sent, kept until that tab reads them.
const ACKNOWLEDGED = 'acknowledged';
const ACKNOWLEDGED_BY_TIME = 'acknowledged-at';

// What a tab tells the browser's other tabs about one instance's outbox, on a channel per instance.
type Told = { sent: string; message: Uint8Array } | { acknowledged: string; reply?: Uint8Array };

interface OutboxEntry {
  seq?: number;
  // The instance's key, hex: a device paired with several instances keeps each one's apart.
  peer: string;
  id: string;
  // A serialized google.protobuf.Any.
  message: Uint8Array;
}

interface HandledEntry {
  peer: string;
  id: string;
  handledAt: number;
}

interface AcknowledgedEntry {
  peer: string;
  id: string;
  // A serialized google.protobuf.Any, when the acknowledgement carried a reply.
  reply?: Uint8Array;
  acknowledgedAt: number;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Runs fn in a transaction and resolves with its result once both fn and the transaction finished. A
// rejected fn aborts the transaction, unless it committed already.
function transaction<T>(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const tx = db.transaction(stores, mode);
  const committed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  const result = fn(tx).catch((err: unknown) => {
    try {
      tx.abort();
    } catch {
      // Committed already.
    }
    throw err;
  });
  return Promise.all([result, committed]).then(([r]) => r);
}

// The database's version is its schema times SCHEMA_STEP, plus one each time a handler's store was
// added, so a newer app that changes the deliveries' own stores raises it past what this app knows.
// The steps run on the schema. The outbox is converted, never dropped: it
// holds comments not sent yet.
const STEPS = new Steps(1, [
  // 1.0.0's. A database of an older, unreleased version, which had these stores, keeps them.
  (db) => {
    if (db.objectStoreNames.contains(OUTBOX)) return;
    const outbox = db.createObjectStore(OUTBOX, { keyPath: 'seq', autoIncrement: true });
    outbox.createIndex(OUTBOX_BY_ID, ['peer', 'id'], { unique: true });
    const handled = db.createObjectStore(HANDLED, { keyPath: ['peer', 'id'] });
    handled.createIndex(HANDLED_BY_TIME, 'handledAt');
    const acknowledged = db.createObjectStore(ACKNOWLEDGED, { keyPath: ['peer', 'id'] });
    acknowledged.createIndex(ACKNOWLEDGED_BY_TIME, 'acknowledgedAt');
  },
]);
const SCHEMA_VERSION = STEPS.latest;
const SCHEMA_STEP = 1000;

function openDatabase(stores: readonly string[], version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DATABASE, version);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      STEPS.run(db, req.transaction!, Math.floor(e.oldVersion / SCHEMA_STEP), Math.floor(db.version / SCHEMA_STEP));
      for (const name of stores) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
    };
    req.onsuccess = () => {
      const db = req.result;
      const schema = Math.floor(db.version / SCHEMA_STEP);
      if (schema > SCHEMA_VERSION) {
        db.close();
        reject(new NewerStoreError(DATABASE));
        return;
      }
      if (schema < SCHEMA_VERSION || stores.some((name) => !db.objectStoreNames.contains(name))) {
        db.close();
        openDatabase(stores, Math.max(db.version + 1, SCHEMA_VERSION * SCHEMA_STEP)).then(resolve, reject);
        return;
      }
      // Lets another tab upgrade the database.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => {
      // Another tab raised the version since this one read it: read it again.
      if (version !== undefined && req.error?.name === 'VersionError') openDatabase(stores).then(resolve, reject);
      else reject(openError(DATABASE, req.error));
    };
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

export interface DeliveriesOptions {
  // Unix milliseconds; tests fix it.
  now?: () => number;
  // The object stores, with out-of-line keys, that the handler writes a delivery's effects to through
  // Delivered.tx. They live in the deliveries' database, shared by every instance's Deliveries.
  stores?: readonly string[];
}

// The deliveries between this device and one instance, across reloads and tabs.
// Told that the delivery id became state; reply is what the instance answered, when it acknowledged
// one that carried an answer.
export type DeliveryListener = (id: string, state: DeliveryState, reply?: Any) => void;

export class Deliveries {
  private readonly listeners = new Set<DeliveryListener>();
  private readonly elsewhereListeners = new Set<(id: string, message: Any) => void>();
  private readonly acknowledgingListeners = new Set<(id: string, reply?: Any) => Promise<void>>();
  // The ids this object sent that it hasn't seen acknowledged.
  private readonly waiting = new Set<string>();
  // Resolved, and replaced, whenever a delivery is added, by this object or another tab.
  private added = deferred();
  private readonly tabs: BroadcastChannel;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly peer: string,
    private readonly handle: Handler,
    private readonly now: () => number,
    private readonly stores: readonly string[],
  ) {
    this.tabs = new BroadcastChannel(`${DATABASE}/${peer}`);
    this.tabs.onmessage = (e: MessageEvent<Told>) => this.told(e.data);
  }

  // Opens the deliveries to and from the instance whose key the device pinned, and forgets the handled
  // ids, and the acknowledgements no tab read, older than HANDLED_LIFETIME_MS.
  static async open(instanceKey: Uint8Array, handle: Handler, opts: DeliveriesOptions = {}): Promise<Deliveries> {
    const stores = opts.stores ?? [];
    if ([OUTBOX, HANDLED, ACKNOWLEDGED].some((name) => stores.includes(name))) {
      throw new Error(`the store names ${OUTBOX}, ${HANDLED} and ${ACKNOWLEDGED} are taken`);
    }
    const d = new Deliveries(await openDatabase(stores), toHex(instanceKey), handle, opts.now ?? Date.now, stores);
    await transaction(d.db, [HANDLED, ACKNOWLEDGED], 'readwrite', async (tx) => {
      const before = IDBKeyRange.upperBound(d.now() - HANDLED_LIFETIME_MS, true);
      for (const [name, index] of [
        [HANDLED, HANDLED_BY_TIME],
        [ACKNOWLEDGED, ACKNOWLEDGED_BY_TIME],
      ]) {
        const store = tx.objectStore(name);
        for (const key of await request(store.index(index).getAllKeys(before))) store.delete(key);
      }
    });
    return d;
  }

  close(): void {
    this.tabs.close();
    this.db.close();
  }

  // Keeps message until the instance acknowledges it, sends it on the connections being served, this
  // tab's and the browser's other tabs', and on every later one until then, and returns its delivery
  // id. It resolves once the message is stored, so a reload or a closed tab doesn't lose it.
  async send<Desc extends DescMessage>(schema: Desc, message: MessageShape<Desc>): Promise<string> {
    const entry: OutboxEntry = {
      peer: this.peer,
      id: crypto.randomUUID(),
      message: toBinary(AnySchema, anyPack(schema, message)),
    };
    await transaction(this.db, [OUTBOX], 'readwrite', (tx) => request(tx.objectStore(OUTBOX).add(entry)));
    this.waiting.add(entry.id);
    this.notify(entry.id, 'pending');
    this.tell({ sent: entry.id, message: entry.message });
    this.wake();
    return entry.id;
  }

  // A delivery id this device sent is pending until the instance acknowledges it.
  async state(id: string): Promise<DeliveryState> {
    const key = await transaction(this.db, [OUTBOX], 'readonly', (tx) =>
      request(tx.objectStore(OUTBOX).index(OUTBOX_BY_ID).getKey([this.peer, id])),
    );
    return key === undefined ? 'acknowledged' : 'pending';
  }

  // The ids of the deliveries the instance hasn't acknowledged, in the order they were sent.
  async pending(): Promise<string[]> {
    return (await this.pendingMessages()).map((e) => e.id);
  }

  // The deliveries the instance hasn't acknowledged, with their messages, in the order they were sent.
  async pendingMessages(): Promise<{ id: string; message: Any }[]> {
    return (await this.outboxAfter(0)).map((e) => ({ id: e.id, message: fromBinary(AnySchema, e.message) }));
  }

  // Calls listener whenever a delivery this object sent becomes pending, and whenever one this device
  // sent is acknowledged, on a connection this object serves or another tab's, with its reply: twice
  // when connections of two tabs took it at once. Returns a function that stops it.
  subscribe(listener: DeliveryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Calls listener with each delivery another tab of the browser sends, and its message, until the
  // returned function is called.
  onSentElsewhere(listener: (id: string, message: Any) => void): () => void {
    this.elsewhereListeners.add(listener);
    return () => this.elsewhereListeners.delete(listener);
  }

  // Calls listener with every acknowledgement a connection this object serves receives, and its reply,
  // and waits on it before the delivery leaves the outbox, so what it stores of the reply outlives a page
  // closed in between. A rejection is logged. Returns a function that stops it.
  onAcknowledging(listener: (id: string, reply?: Any) => Promise<void>): () => void {
    this.acknowledgingListeners.add(listener);
    return () => this.acknowledgingListeners.delete(listener);
  }

  // Carries deliveries over session until it ends, and returns why: it sends every pending delivery,
  // then each new one, in order, and passes what the instance sends to the handler, acknowledging a
  // delivery once handled, or at once if it was already.
  async serve(session: Session): Promise<Error> {
    let failure: Error | undefined;
    const fail = (err: unknown) => {
      failure ??= err instanceof Error ? err : new Error(String(err));
      session.close();
    };
    await Promise.all([this.push(session).catch(fail), this.receive(session).catch(fail)]);
    return failure ?? (await session.closed);
  }

  private async push(session: Session): Promise<void> {
    let after = 0;
    for (;;) {
      const added = this.added.promise;
      const entries = await this.outboxAfter(after);
      // After the outbox: a delivery this object sent is either still there, and sent below, or its
      // acknowledgement is stored already, since the other tab deleted it in the same transaction.
      await this.collect();
      for (const e of entries) {
        const message = fromBinary(AnySchema, e.message);
        if (session.state !== 'open') return;
        // A send that fails ends the session, which the race below sees.
        await session.send(DeliverySchema, create(DeliverySchema, { id: e.id, message })).catch(() => {});
        after = e.seq!;
      }
      const more = await Promise.race([added.then(() => true), session.closed.then(() => false)]);
      if (!more) return;
    }
  }

  private async receive(session: Session): Promise<void> {
    for (;;) {
      let m: Any;
      try {
        m = await session.receive();
      } catch {
        return;
      }
      if (anyIs(m, DeliverySchema)) {
        await this.receiveDelivery(session, anyUnpack(m, DeliverySchema)!);
      } else if (anyIs(m, DeliveryAckSchema)) {
        const ack = anyUnpack(m, DeliveryAckSchema)!;
        await this.acknowledged(ack.id, ack.reply);
      } else {
        await this.handle(m);
      }
    }
  }

  private async receiveDelivery(session: Session, d: { id: string; message?: Any }): Promise<void> {
    const size = new TextEncoder().encode(d.id).length;
    if (size === 0 || size > MAX_ID_BYTES || !d.message) {
      throw new RejectedError(`a delivery needs an id of 1 to ${MAX_ID_BYTES} bytes and a message`);
    }
    const message = d.message;
    const entry = (): HandledEntry => ({ peer: this.peer, id: d.id, handledAt: this.now() });
    const recorded = await transaction(this.db, [HANDLED, ...this.stores], 'readwrite', async (tx) => {
      const handled = tx.objectStore(HANDLED);
      if ((await request(handled.getKey([this.peer, d.id]))) !== undefined) return true;
      await this.handle(message, { id: d.id, tx });
      try {
        handled.put(entry());
        return true;
      } catch (err) {
        if ((err as { name?: unknown }).name !== 'TransactionInactiveError') throw err;
        return false;
      }
    });
    if (!recorded) {
      // The handler waited on something else, so tx committed before the record: what the handler did
      // after that is handled again if the page closes before this one commits.
      await transaction(this.db, [HANDLED], 'readwrite', (tx) => request(tx.objectStore(HANDLED).put(entry())));
    }
    await session.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: d.id }));
  }

  private async acknowledged(id: string, reply?: Any): Promise<void> {
    await Promise.all(
      [...this.acknowledgingListeners].map((l) =>
        l(id, reply).catch((err: unknown) => console.error('acknowledgement listener failed', err)),
      ),
    );
    const mine = this.waiting.delete(id);
    const found = await transaction(this.db, [OUTBOX, ACKNOWLEDGED], 'readwrite', async (tx) => {
      const outbox = tx.objectStore(OUTBOX);
      const acknowledged = tx.objectStore(ACKNOWLEDGED);
      const key = await request(outbox.index(OUTBOX_BY_ID).getKey([this.peer, id]));
      // Another tab's connection may have taken it too.
      if (mine) acknowledged.delete([this.peer, id]);
      if (key === undefined) return false;
      outbox.delete(key);
      if (!mine) {
        const entry: AcknowledgedEntry = { peer: this.peer, id, acknowledgedAt: this.now() };
        if (reply) entry.reply = toBinary(AnySchema, reply);
        acknowledged.put(entry);
      }
      return true;
    });
    if (mine || found) this.notify(id, 'acknowledged', reply);
    if (found) this.tell({ acknowledged: id, reply: reply && toBinary(AnySchema, reply) });
  }

  private told(m: Told): void {
    if ('sent' in m) {
      const message = fromBinary(AnySchema, m.message);
      for (const l of [...this.elsewhereListeners]) l(m.sent, message);
      // Sent on this tab's connection too, in case the sender's closes first.
      this.wake();
    } else if (this.waiting.has(m.acknowledged)) {
      // The tab whose connection took it stored the acknowledgement for this one.
      this.collect().catch((err: unknown) => console.error('reading an acknowledgement failed', err));
    } else {
      this.notify(m.acknowledged, 'acknowledged', m.reply && fromBinary(AnySchema, m.reply));
    }
  }

  private tell(m: Told): void {
    this.tabs.postMessage(m);
  }

  private wake(): void {
    const added = this.added;
    this.added = deferred();
    added.resolve();
  }

  // Passes on the deliveries this object sent that another tab's connection saw acknowledged.
  private async collect(): Promise<void> {
    if (this.waiting.size === 0) return;
    const ids = [...this.waiting];
    const acks = await transaction(this.db, [ACKNOWLEDGED], 'readwrite', async (tx) => {
      const store = tx.objectStore(ACKNOWLEDGED);
      const found: AcknowledgedEntry[] = [];
      for (const id of ids) {
        const e = (await request(store.get([this.peer, id]))) as AcknowledgedEntry | undefined;
        if (!e) continue;
        store.delete([this.peer, id]);
        found.push(e);
      }
      return found;
    });
    for (const e of acks) {
      if (this.waiting.delete(e.id)) this.notify(e.id, 'acknowledged', e.reply && fromBinary(AnySchema, e.reply));
    }
  }

  private async outboxAfter(after: number): Promise<OutboxEntry[]> {
    const all = await transaction(this.db, [OUTBOX], 'readonly', (tx) =>
      request(tx.objectStore(OUTBOX).getAll(IDBKeyRange.lowerBound(after, true)) as IDBRequest<OutboxEntry[]>),
    );
    return all.filter((e) => e.peer === this.peer);
  }

  private notify(id: string, state: DeliveryState, reply?: Any): void {
    for (const l of this.listeners) l(id, state, reply);
  }
}
