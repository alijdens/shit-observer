import { Steps } from '../storeUpgrade';
import { openError } from '../storeVersion';
import { base64url, concat, source, utf8 } from './bytes';

export const PUBLIC_KEY_LENGTH = 65;

const INSTANCE_ID_CONTEXT = utf8('S.H.I.T. instance id\0');

// What names an instance in URLs and at the relay: a hash of its public key, uncompressed.
export async function instanceId(publicKey: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', source(concat(INSTANCE_ID_CONTEXT, publicKey)));
  return base64url(new Uint8Array(h, 0, 16));
}

// Whether s has an instance id's form: 22 base64url characters.
export function isInstanceId(s: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(s);
}

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

// The private key is non-extractable, so nothing running in the page can copy it out, only use it.
export function generateECDHKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
}

export async function exportPublicKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey('raw', key));
}

// WebCrypto also takes compressed points; one encoding per key keeps byte comparisons sound.
function checkUncompressed(raw: Uint8Array): void {
  if (raw.length !== PUBLIC_KEY_LENGTH || raw[0] !== 4) {
    throw new Error(`P-256 public key of ${raw.length} bytes, want ${PUBLIC_KEY_LENGTH} (uncompressed)`);
  }
}

export function importECDHPublicKey(raw: Uint8Array): Promise<CryptoKey> {
  checkUncompressed(raw);
  return crypto.subtle.importKey('raw', source(raw), ECDH, true, []);
}

// An instance this browser paired with, whose key it pinned.
export interface PinnedInstance {
  key: Uint8Array;
  // As the instance named itself: shown as plain text.
  name: string;
}

// CryptoKeys are stored as they are (IndexedDB clones them), which keeps them non-extractable. The
// database is the origin's, so the browser has one static key per origin, and one pinned key per
// instance it paired with on that origin.
const DATABASE = 'shit-browser';
const KEYS = 'keys';
const STATIC_KEY = 'static';
// By instance id.
const INSTANCES = 'instances';

// The keys are converted, never dropped: losing them means pairing again.
const STEPS = new Steps(2, [
  // 1.0.0's. Version 1 kept one instance under a key its id can't be worked out from during an upgrade,
  // and was never released: its browsers pair again.
  (db) => {
    if (!db.objectStoreNames.contains(KEYS)) db.createObjectStore(KEYS);
    if (db.objectStoreNames.contains(INSTANCES)) db.deleteObjectStore(INSTANCES);
    db.createObjectStore(INSTANCES);
  },
]);

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DATABASE, STEPS.latest);
    req.onupgradeneeded = (e) => STEPS.run(req.result, req.transaction!, e.oldVersion);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(openError(DATABASE, req.error));
  });
}

// Runs fn in a transaction over store and resolves with what it set once the transaction completes.
async function inStore<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore, set: (v: T) => void) => void): Promise<T | undefined> {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      let result: T | undefined;
      fn(tx.objectStore(store), (v) => (result = v));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Returns this browser's static ECDH key, the one it handshakes with and instances know it by, creating
// it the first time. The read and the write share a transaction,
// so two tabs creating it at once end up with the same key.
export async function browserKey(): Promise<CryptoKeyPair> {
  const created = await generateECDHKey();
  const kept = await inStore<CryptoKeyPair>(KEYS, 'readwrite', (s, set) => {
    const get = s.get(STATIC_KEY);
    get.onsuccess = () => {
      set(get.result ?? created);
      if (!get.result) s.put(created, STATIC_KEY);
    };
  });
  return kept!;
}

// Pins instance under the id of its key, beside the other instances this browser paired with on this
// origin.
export async function pinInstance(instance: PinnedInstance): Promise<void> {
  const id = await instanceId(instance.key);
  await inStore(INSTANCES, 'readwrite', (s) => s.put(instance, id));
}

// The instance this browser pinned under id, if any.
export async function pinnedInstance(id: string): Promise<PinnedInstance | undefined> {
  return inStore<PinnedInstance>(INSTANCES, 'readonly', (s, set) => {
    const get = s.get(id);
    get.onsuccess = () => set(get.result);
  });
}
