// The browser stores' recorded releases, for the upgrade test:
// what a release's app wrote to IndexedDB in a fixed scenario, dumped as JSON, loaded back
// into an empty IndexedDB, and read through the current app's code.
import { create } from '@bufbuild/protobuf';
import { anyIs, anyPack, StringValueSchema, type Any } from '@bufbuild/protobuf/wkt';

import type { CachedReview } from './cache/reviewCache';
import { ReviewCache } from './cache/reviewCache';
import { toHex } from './channel/bytes';
import { Deliveries } from './channel/delivery';
import { browserKey, exportPublicKey, generateECDHKey, guestOf, keepGuestOf, pinInstance, pinnedInstance } from './channel/keys';
import { initiate, type Session } from './channel/session';
import { pipe, respond } from './channel/testing';
import { DeliveryAckSchema, DeliverySchema } from './protogen/shit/channel/v1/channel_pb';
import { ErrorCode, RequestSchema, ResponseSchema } from './protogen/shit/app/v1/envelope_pb';
import { ReplyRequestSchema, ReplyResponseSchema, PlacementState } from './protogen/shit/app/v1/thread_pb';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// A value JSON can't hold is an object of two keys: "$", which names its type, and "v". No stored
// object has a "$" key, so the two can't be confused.
const TAG = '$';

// Encodes v, a value IndexedDB stores, as JSON. A CryptoKey, which can't be exported, is written as a
// marker with its properties; decode puts a fresh key in its place.
export function encode(v: unknown): Json {
  if (v === undefined) return { [TAG]: 'undefined' };
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`can't encode ${v}`);
    return v;
  }
  if (typeof v === 'bigint') return { [TAG]: 'bigint', v: v.toString() };
  // By type tag, not instanceof: what IndexedDB reads back is cloned by Node's structuredClone, whose
  // objects belong to another realm than the test's under the vm pool (vite.config.ts).
  const type = Object.prototype.toString.call(v);
  if (type === '[object Uint8Array]') return { [TAG]: 'bytes', v: toHex(v as Uint8Array) };
  if (type === '[object Date]') return { [TAG]: 'date', v: (v as Date).toISOString() };
  if (type === '[object CryptoKey]') {
    const k = v as CryptoKey;
    return { [TAG]: 'key', v: { type: k.type, extractable: k.extractable, algorithm: encode(k.algorithm), usages: [...k.usages] } };
  }
  if (Array.isArray(v)) return v.map(encode);
  const proto = Object.getPrototypeOf(v);
  if (type === '[object Object]' && (proto === null || Object.getPrototypeOf(proto) === null)) {
    const out: { [key: string]: Json } = {};
    for (const [k, value] of Object.entries(v)) {
      if (k === TAG) throw new Error(`a stored object has a "${TAG}" key`);
      out[k] = encode(value);
    }
    return out;
  }
  throw new Error(`can't encode ${Object.prototype.toString.call(v)}: tag it in storeFixture.ts`);
}

type KeyMarker = { type: KeyType; extractable: boolean; algorithm: EcKeyGenParams; usages: KeyUsage[] };

function isTagged(j: Json): j is { [TAG]: string; v?: Json } {
  return typeof j === 'object' && j !== null && !Array.isArray(j) && TAG in j;
}

function keyMarker(j: Json | undefined): KeyMarker | undefined {
  return j !== undefined && isTagged(j) && j[TAG] === 'key' ? (decodeSync(j.v!) as KeyMarker) : undefined;
}

// Decodes what encode wrote, but for keys.
function decodeSync(j: Json): unknown {
  if (j === null || typeof j !== 'object') return j;
  if (Array.isArray(j)) return j.map(decodeSync);
  if (isTagged(j)) {
    const v = j.v as string;
    switch (j[TAG]) {
      case 'undefined':
        return undefined;
      case 'bigint':
        return BigInt(v);
      case 'bytes':
        return Uint8Array.from(v.match(/../g) ?? [], (b) => parseInt(b, 16));
      case 'date':
        return new Date(v);
      default:
        throw new Error(`can't decode a ${j[TAG]} here`);
    }
  }
  return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, decodeSync(v)]));
}

// Decodes what encode wrote. Each key marker becomes a fresh key with its properties: a key pair's two
// markers, side by side as privateKey and publicKey, become a fresh pair. Every fresh public key is added
// to fresh, raw.
export async function decode(j: Json, fresh: Uint8Array[]): Promise<unknown> {
  if (j === null || typeof j !== 'object') return j;
  if (Array.isArray(j)) return Promise.all(j.map((v) => decode(v, fresh)));
  const own = keyMarker(j);
  if (own) return (await freshPair(own, fresh))[own.type === 'private' ? 'privateKey' : 'publicKey'];
  if (isTagged(j)) return decodeSync(j);
  const priv = keyMarker(j.privateKey);
  if (priv && keyMarker(j.publicKey)) {
    const pair = await freshPair(priv, fresh);
    const rest = await decode(Object.fromEntries(Object.entries(j).filter(([k]) => k !== 'privateKey' && k !== 'publicKey')), fresh);
    return { ...(rest as object), privateKey: pair.privateKey, publicKey: pair.publicKey };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(j)) out[k] = await decode(v, fresh);
  return out;
}

async function freshPair(m: KeyMarker, fresh: Uint8Array[]): Promise<CryptoKeyPair> {
  const usages = m.type === 'private' ? m.usages : ['deriveBits' as const];
  const pair = (await crypto.subtle.generateKey(m.algorithm, m.type === 'private' && m.extractable, usages)) as CryptoKeyPair;
  fresh.push(await exportPublicKey(pair.publicKey));
  return pair;
}

export interface IndexDump {
  name: string;
  keyPath: Json;
  unique: boolean;
  multiEntry: boolean;
}

export interface StoreDump {
  name: string;
  keyPath: Json;
  autoIncrement: boolean;
  indexes: IndexDump[];
  // In key order. key is left out when the store's key path holds it.
  records: { key?: Json; value: Json }[];
}

export interface DatabaseDump {
  name: string;
  version: number;
  stores: StoreDump[];
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function open(name: string, version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  const req = indexedDB.open(name, version);
  if (upgrade) req.onupgradeneeded = () => upgrade(req.result);
  return request(req);
}

const keyPathJson = (p: string | string[] | null): Json => (Array.isArray(p) ? [...p] : p);

// Every database of the origin, with its stores and records.
export async function dump(): Promise<DatabaseDump[]> {
  const out: DatabaseDump[] = [];
  const names = (await indexedDB.databases()).map((d) => d.name!).sort();
  for (const name of names) {
    const db = await open(name);
    try {
      const stores: StoreDump[] = [];
      for (const storeName of [...db.objectStoreNames].sort()) {
        const s = db.transaction(storeName).objectStore(storeName);
        const [keys, values] = await Promise.all([request(s.getAllKeys()), request(s.getAll())]);
        stores.push({
          name: storeName,
          keyPath: keyPathJson(s.keyPath),
          autoIncrement: s.autoIncrement,
          indexes: [...s.indexNames].sort().map((n) => {
            const i = s.index(n);
            return { name: n, keyPath: keyPathJson(i.keyPath), unique: i.unique, multiEntry: i.multiEntry };
          }),
          records: keys.map((k, i) => (s.keyPath === null ? { key: encode(k), value: encode(values[i]) } : { value: encode(values[i]) })),
        });
      }
      out.push({ name, version: db.version, stores });
    } finally {
      db.close();
    }
  }
  return out;
}

// Writes the databases into an empty IndexedDB, as the release's app left them, with a fresh key in
// place of each recorded one. Returns the fresh public keys, raw.
export async function load(databases: DatabaseDump[]): Promise<Uint8Array[]> {
  const fresh: Uint8Array[] = [];
  for (const d of databases) {
    const records = await Promise.all(
      d.stores.map(async (s) => Promise.all(s.records.map(async (r) => ({ key: r.key === undefined ? undefined : decodeSync(r.key), value: await decode(r.value, fresh) })))),
    );
    const db = await open(d.name, d.version, (db) => {
      for (const s of d.stores) {
        const store = db.createObjectStore(s.name, { keyPath: s.keyPath as string | string[] | null, autoIncrement: s.autoIncrement });
        for (const i of s.indexes) store.createIndex(i.name, i.keyPath as string | string[], { unique: i.unique, multiEntry: i.multiEntry });
      }
    });
    try {
      if (d.stores.length > 0) {
        const tx = db.transaction(d.stores.map((s) => s.name), 'readwrite');
        d.stores.forEach((s, i) => {
          for (const r of records[i]) tx.objectStore(s.name).put(r.value, r.key as IDBValidKey | undefined);
        });
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      }
    } finally {
      db.close();
    }
  }
  return fresh;
}

// The keys of a store, read past the app, which can't list them by design.
async function keysOf(database: string, store: string): Promise<IDBValidKey[]> {
  const db = await open(database);
  try {
    return await request(db.transaction(store).objectStore(store).getAllKeys());
  } finally {
    db.close();
  }
}

// The reviews a cache holds anything of, from the keys of all its stores, so a step that drops the cached
// reviews but keeps their drafts and refused comments reads back as that.
async function reviewsOf(database: string): Promise<string[]> {
  const db = await open(database);
  try {
    const reviews = new Set<string>();
    for (const store of db.objectStoreNames) {
      // A file's is keyed [review, path].
      for (const key of await request(db.transaction(store).objectStore(store).getAllKeys())) reviews.add(Array.isArray(key) ? (key[0] as string) : (key as string));
    }
    return [...reviews].sort();
  } finally {
    db.close();
  }
}

// A session whose sends go nowhere, for the delivery code that only answers on it.
const nowhere = { send: async () => {} } as unknown as Session;

// Everything the app reads from the stores, through its own code, at now. Which instances, deliveries
// and reviews there are comes from the stores' keys, read past the app, which can't list them by design.
// fresh are the keys load put in place of the recorded ones.
export async function readBack(now: number, fresh: Uint8Array[]): Promise<Json> {
  const staticKey = await browserKey();
  const ownPublicKey = await exportPublicKey(staticKey.publicKey);
  const out = {
    staticKey: {
      publicKey: fresh.some((k) => toHex(k) === toHex(ownPublicKey)) ? 'the recorded key' : 'another key',
      privateKey: encode(staticKey.privateKey),
    },
    instances: {} as Record<string, Json>,
    guestOf: {} as Record<string, Json>,
    deliveries: {} as Record<string, Json>,
    reviewCaches: {} as Record<string, Json>,
  };
  // A release before share links has no such database, and to open one would create it empty.
  if ((await indexedDB.databases()).some((d) => d.name === 'shit-guest')) {
    for (const id of await keysOf('shit-guest', 'instances')) out.guestOf[id as string] = encode(await guestOf(id as string));
  }
  for (const id of await keysOf('shit-browser', 'instances')) {
    const instance = (await pinnedInstance(id as string))!;
    out.instances[id as string] = encode(instance);
    const peer = toHex(instance.key);

    let handledAgain = false;
    const d = await Deliveries.open(instance.key, () => void (handledAgain = true), { now: () => now });
    try {
      const pending = await d.pendingMessages();
      const handled: string[] = [];
      for (const [p, deliveryId] of (await keysOf('shit-delivery', 'handled')) as [string, string][]) {
        if (p !== peer) continue;
        handledAgain = false;
        await d['receiveDelivery'](nowhere, { id: deliveryId, message: anyPack(StringValueSchema, create(StringValueSchema)) });
        if (!handledAgain) handled.push(deliveryId);
      }
      const acknowledged: { id: string; reply?: Any }[] = [];
      d.subscribe((ackId, state, reply) => state === 'acknowledged' && acknowledged.push({ id: ackId, reply }));
      for (const [p, ackId] of (await keysOf('shit-delivery', 'acknowledged')) as [string, string][]) {
        if (p === peer) d['waiting'].add(ackId);
      }
      await d['collect']();
      out.deliveries[peer] = encode({ pending, handled, acknowledged });
    } finally {
      d.close();
    }

    const cache = await ReviewCache.open(instance.key, { now: () => now });
    try {
      const reviews: Record<string, unknown> = {};
      for (const review of await reviewsOf(`shit-review-cache-${peer}`)) {
        reviews[review] = {
          entry: await cache.get(review),
          lastShown: await cache.lastShown(review),
          filesShown: await cache.filesShown(review),
          undelivered: await cache.undelivered(review),
          seen: await cache.seen(review),
          sentAfter: await cache.sentAfter(review),
          reported: await cache.reported(review),
          drafts: await cache.drafts(review),
        };
      }
      out.reviewCaches[peer] = encode(reviews);
    } finally {
      cache.close();
    }
  }
  return out;
}

// What the scenario's app wrote, and the time it ran at.
export const SCENARIO_NOW = Date.parse('2026-12-10T12:00:00Z');

const comment = (review: string, thread: bigint, text: string) =>
  create(RequestSchema, {
    id: crypto.randomUUID(),
    method: 'Reply',
    params: anyPack(ReplyRequestSchema, create(ReplyRequestSchema, { review, thread, text })),
  });

function cachedReview(review: string, now: number): CachedReview {
  const recordedAt = new Date('2026-12-10T11:00:00Z');
  return {
    review,
    revision: 12n,
    docPath: 'docs/spec.md',
    doc: {
      number: 3n,
      hash: 'b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c',
      recordedAt,
      content: '# Spec\n\nThe owner reads this.\n',
      placements: [{ thread: 7n, version: 3n, state: PlacementState.MOVED, start: 8, end: 29 }],
      author: { by: 'owner', device: { id: 'device-1', description: 'Chrome on Android' } },
    },
    listening: true,
    ended: false,
    staysOpen: true,
    takesEdits: true,
    unreadEdits: { count: 1, told: true },
    agentName: 'Claude',
    bounds: { comment: 20000, quote: 4000 },
    threads: [
      {
        id: 7n,
        kind: 'comment',
        anchor: { version: 2n, start: 8, end: 29, quote: 'The owner reads this.' },
        placement: { thread: 7n, version: 3n, state: PlacementState.MOVED, start: 8, end: 29 },
        createdAt: recordedAt,
        resolved: { by: 'owner', at: recordedAt },
        comments: [
          { id: 1n, thread: 7n, author: 'owner', text: 'Done?', createdAt: recordedAt, pickedUp: true },
          { id: 2n, thread: 7n, author: 'agent', text: 'Done.', createdAt: recordedAt, pickedUp: false },
        ],
      },
      {
        id: 9n,
        kind: 'render_problem',
        reporter: { id: 'device-1', description: 'Chrome on Android' },
        anchor: { version: 3n, start: 0, end: 6, quote: '# Spec' },
        createdAt: recordedAt,
        comments: [
          {
            id: 3n,
            thread: 9n,
            author: 'device',
            text: 'mermaid failed',
            createdAt: recordedAt,
            pickedUp: false,
            device: { id: 'device-1', description: 'Chrome on Android' },
          },
        ],
      },
      {
        id: 10n,
        kind: 'edit_conflict',
        conflict: { base: 'The owner reads it.', mine: 'The owner reads all of it.', theirs: 'The owner reads this.' },
        pickedUp: true,
        anchor: { version: 3n, start: 8, end: 29, quote: 'The owner reads this.' },
        createdAt: recordedAt,
        comments: [],
      },
    ],
    passages: [
      { id: 1n, version: 3n, state: PlacementState.UNCHANGED, start: 0, end: 6 },
      { id: 2n, version: 4n, state: PlacementState.DETACHED, start: 0, end: 0, at: 8, path: 'docs/plan.md' },
    ],
    others: [anyPack(StringValueSchema, create(StringValueSchema, { value: 'an event of a newer kind' }))],
    openedAt: now,
  };
}

// The scenario a release's stores are recorded from, run by the app's own store code at SCENARIO_NOW: one
// paired instance with its name, another it is a guest of, a comment waiting in the outbox, a handled delivery and an
// acknowledgement no tab read, and a cached review with every store of its cache filled, among them a
// draft and a refused comment.
export async function runScenario(): Promise<void> {
  const now = () => SCENARIO_NOW;
  const browser = await browserKey();
  const instance = await generateECDHKey();
  const instanceKey = await exportPublicKey(instance.publicKey);
  await pinInstance({ key: instanceKey, name: 'laptop' });
  await keepGuestOf(await exportPublicKey((await generateECDHKey()).publicKey));

  // Two tabs: the first sends two comments and closes, and the instance acknowledges the first on the
  // second's connection, which keeps the acknowledgement for the tab that sent it.
  const sender = await Deliveries.open(instanceKey, () => {}, { now });
  const answered = await sender.send(RequestSchema, comment('r1', 7n, 'Done?'));
  await sender.send(RequestSchema, comment('r1', 7n, 'And the tests?'));
  sender.close();
  const other = await Deliveries.open(instanceKey, () => {}, { now });
  const [deviceEnd, instanceEnd] = pipe();
  const [device, accepted] = await Promise.all([initiate(deviceEnd, browser, instanceKey), respond(instanceEnd, instance, await generateECDHKey())]);
  const served = other.serve(device);
  const acknowledged = new Promise<void>((resolve) => other.subscribe((id, state) => id === answered && state === 'acknowledged' && resolve()));
  const reply = create(ResponseSchema, {
    id: 'request-1',
    outcome: { case: 'result', value: anyPack(ReplyResponseSchema, create(ReplyResponseSchema, { comment: 4n, revision: 13n })) },
  });
  await accepted.session.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: answered, reply: anyPack(ResponseSchema, reply) }));
  await acknowledged;
  await accepted.session.send(DeliverySchema, create(DeliverySchema, { id: 'in-1', message: anyPack(StringValueSchema, create(StringValueSchema, { value: 'an event' })) }));
  // The outbox's deliveries come first.
  while (!anyIs(await accepted.session.receive(), DeliveryAckSchema));
  device.close();
  await served;
  other.close();

  const cache = await ReviewCache.open(instanceKey, { now });
  await cache.put(cachedReview('r1', SCENARIO_NOW));
  await cache.markShown('r1', cachedReview('r1', SCENARIO_NOW).doc!);
  await cache.markFileShown('r1', 'docs/plan.md', {
    number: 4n,
    hash: '3a1d4d8c0f5b2e6a7c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d',
    recordedAt: new Date('2026-12-10T11:30:00Z'),
    content: '# Plan\n\nKeep sessions in Redis.\n',
    placements: [{ thread: 11n, version: 4n, state: PlacementState.UNCHANGED, start: 8, end: 31 }],
    author: { by: 'agent' },
  });
  await cache.markSeen('r1', 7n, 2n);
  await cache.markSent('r1', answered);
  await cache.addReported('r1', 9n, { version: 3n, opened: true });
  await cache.addUndelivered('r1', {
    delivery: 'refused-1',
    comment: { kind: 'reply', review: 'r1', thread: 7n, text: 'Too late?' },
    code: ErrorCode.FAILED_PRECONDITION,
    message: 'the review ended',
  });
  await cache.putDrafts('r1', {
    replies: { '7': [{ kind: 'text', text: 'Half a reply ' }, { kind: 'quote', text: 'Done.', comment: '2', start: 0, end: 5 }, { kind: 'text', text: '' }] },
    comments: { c1: { anchor: { version: 3n, start: 0, end: 6, quote: '# Spec' }, text: 'Half a comment' } },
    edit: { baseVersion: 3n, range: { start: 0, end: 6 }, oldText: '# Spec', text: '# Spec, edited', block: 'heading' },
  });
  cache.close();
}

const DATABASES = { keys: 'shit-browser', deliveries: 'shit-delivery', 'review cache': 'shit-review-cache-' } as const;

// The version of database a release recorded: for the deliveries, their schema, the thousands.
export function recordedVersion(databases: DatabaseDump[], database: keyof typeof DATABASES): number | undefined {
  const name = DATABASES[database];
  const d = databases.find((d) => (database === 'review cache' ? d.name.startsWith(name) : d.name === name));
  if (!d) return undefined;
  return database === 'deliveries' ? Math.floor(d.version / 1000) : d.version;
}

// Records a step removes on purpose, which the read-back of a release recorded before it still holds.
export interface Dropped {
  database: keyof typeof DATABASES;
  // The version whose step removes them, the schema for the deliveries.
  version: number;
  // Why the step can't convert them, as the release notes say.
  why: string;
  // Where they are in a release's read-back: the keys leading to each.
  paths: (read: Json) => (string | number)[][];
}

// Removes from want, a release's read-back, what drops remove from its databases, and returns an error
// for each of those that got still holds. A dropped item of a list isn't checked here: the list's length
// is.
export function removeDropped(databases: DatabaseDump[], want: Json, got: Json, drops: readonly Dropped[]): string[] {
  const errors: string[] = [];
  for (const drop of drops) {
    const recorded = recordedVersion(databases, drop.database);
    if (recorded === undefined || recorded >= drop.version) continue;
    // From the end, so removing an item of a list doesn't move the next one's index.
    const index = (path: (string | number)[]) => (typeof path.at(-1) === 'number' ? (path.at(-1) as number) : -1);
    const paths = drop.paths(want).sort((a, b) => index(b) - index(a));
    for (const path of paths) {
      const parent = (j: Json) => path.slice(0, -1).reduce<Json | undefined>((at, k) => (at as Record<string | number, Json> | undefined)?.[k], j);
      const last = path.at(-1)!;
      const w = parent(want);
      if (Array.isArray(w)) w.splice(last as number, 1);
      else if (w && typeof w === 'object') delete w[last];
      const g = parent(got);
      // A record the app reads as missing, like a review's dropped entry, reads back as undefined.
      const held = g && typeof g === 'object' && !Array.isArray(g) ? g[last] : undefined;
      if (held !== undefined && !(isTagged(held) && held[TAG] === 'undefined')) {
        errors.push(`${path.join('.')} is still there, but the ${drop.database} step to version ${drop.version} removes it: ${drop.why}`);
      }
    }
  }
  return errors;
}

// A release's recorded stores.
export interface Recording {
  // Read by the test: what the recording stands for.
  notes: string;
  // When the scenario ran, which reading opens the stores at, so nothing recorded is purged as old.
  now: number;
  // As the release's app left them. Never changed after it's recorded.
  databases: DatabaseDump[];
  // What the app read back from them. Edited by hand when a field is renamed or retyped, to its new
  // shape, never its values.
  read: Json;
}

// Runs the scenario in the current IndexedDB, and records what it left and what the app reads back
// from it, loaded into the IndexedDB newFactory returns.
export async function record(notes: string, newFactory: () => IDBFactory): Promise<Recording> {
  await runScenario();
  const databases = await dump();
  globalThis.indexedDB = newFactory();
  const fresh = await load(databases);
  return { notes, now: SCENARIO_NOW, databases, read: await readBack(SCENARIO_NOW, fresh) };
}
