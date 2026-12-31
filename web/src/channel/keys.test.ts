// @vitest-environment node
import 'fake-indexeddb/auto';

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { raiseVersion } from '../storeTesting';
import { NewerStoreError } from '../storeVersion';
import { concat } from './bytes';
import {
  browserKey,
  exportPublicKey,
  forgetGuestOf,
  generateECDHKey,
  guestOf,
  instanceId,
  isInstanceId,
  keepGuestOf,
  pinInstance,
  pinnedInstance,
} from './keys';
import { Initiator } from './noise';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

// The same point in SEC1's compressed form, which WebCrypto also takes.
function compress(key: Uint8Array): Uint8Array {
  return concat(new Uint8Array([2 + (key[64] & 1)]), key.subarray(1, 33));
}

describe('ECDH keys', () => {
  it('are generated non-extractable, with their public keys exported as uncompressed points', async () => {
    const pair = await generateECDHKey();
    expect(pair.privateKey.algorithm).toEqual({ name: 'ECDH', namedCurve: 'P-256' });
    expect(pair.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', pair.privateKey)).rejects.toThrow();
    const pub = await exportPublicKey(pair.publicKey);
    expect(pub.length).toBe(65);
    expect(pub[0]).toBe(4);
  });
});

describe('instance ids', () => {
  it('are 22 base64url characters', async () => {
    const id = await instanceId(await exportPublicKey((await generateECDHKey()).publicKey));
    for (const good of [id, 'AZaz09-_AZaz09-_AZaz09']) expect(isInstanceId(good), good).toBe(true);
    for (const bad of ['', id.slice(1), id + 'A', id + '==', '+' + id.slice(1), '/' + id.slice(1), '.' + id.slice(1)]) {
      expect(isInstanceId(bad), bad).toBe(false);
    }
  });
});

describe('the browser key', () => {
  it('is created once and kept in IndexedDB, non-extractable', async () => {
    const first = await browserKey();
    const again = await browserKey();
    expect(await exportPublicKey(again.publicKey)).toEqual(await exportPublicKey(first.publicKey));
    expect(again.privateKey.extractable).toBe(false);
    const other = await generateECDHKey();
    const shared = (priv: CryptoKey, pub: CryptoKey) =>
      crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256).then((b) => new Uint8Array(b));
    expect(await shared(again.privateKey, other.publicKey)).toEqual(await shared(other.privateKey, first.publicKey));
  });

  it('is the same for two tabs creating it at once', async () => {
    const [a, b] = await Promise.all([browserKey(), browserKey()]);
    expect(await exportPublicKey(a.publicKey)).toEqual(await exportPublicKey(b.publicKey));
  });
});

describe('pinned instances', () => {
  const laptop = { key: new Uint8Array(65).fill(4), name: 'laptop' };
  const desktop = { key: new Uint8Array(65).fill(5), name: 'desktop' };

  it('are none until one is pinned', async () => {
    expect(await pinnedInstance(await instanceId(laptop.key))).toBeUndefined();
  });

  it('are kept by id, each beside the others on the origin', async () => {
    await pinInstance(laptop);
    await pinInstance(desktop);
    expect(await pinnedInstance(await instanceId(laptop.key))).toEqual(laptop);
    expect(await pinnedInstance(await instanceId(desktop.key))).toEqual(desktop);
  });

  it('are replaced by pinning the same key again', async () => {
    await pinInstance(laptop);
    await pinInstance({ ...laptop, name: 'renamed' });
    expect(await pinnedInstance(await instanceId(laptop.key))).toEqual({ ...laptop, name: 'renamed' });
  });

  it('kept by an older version are dropped, and the static key kept', async () => {
    const pair = await generateECDHKey();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('shit-browser', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('keys').put(pair, 'static');
        req.result.createObjectStore('instances').put(laptop, 'pinned');
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    expect(await pinnedInstance('pinned')).toBeUndefined();
    expect(await exportPublicKey((await browserKey()).publicKey)).toEqual(await exportPublicKey(pair.publicKey));
  });
});

describe('the instances this browser is a guest of', () => {
  const laptop = { key: new Uint8Array(65).fill(4), name: 'laptop' };
  const shared = new Uint8Array(65).fill(5);

  it('are kept by id beside the pairings, and one is forgotten without the others', async () => {
    const [laptopId, sharedId] = [await instanceId(laptop.key), await instanceId(shared)];
    await pinInstance(laptop);
    await keepGuestOf(laptop.key);
    await keepGuestOf(shared);
    expect(await guestOf(sharedId)).toEqual({ key: shared });
    await forgetGuestOf(laptopId);
    expect(await guestOf(laptopId)).toBeUndefined();
    expect(await guestOf(sharedId)).toEqual({ key: shared });
    expect(await pinnedInstance(laptopId)).toEqual(laptop);
    expect(await pinnedInstance(sharedId)).toBeUndefined();
  });

  it('leave the keys’ store as an older line’s app opens it, which would take a record there for a pairing', async () => {
    await browserKey();
    await keepGuestOf(shared);
    // The version every app since 1.0.0 opens it at.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('shit-browser', 2);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const ids = await new Promise<IDBValidKey[]>((resolve) => {
      const req = db.transaction('instances').objectStore('instances').getAllKeys();
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    expect(ids).toEqual([]);
  });
});

describe('the keys a newer app changed', () => {
  it('are refused as newer, and kept', async () => {
    const key = await exportPublicKey((await browserKey()).publicKey);
    const laptop = { key: new Uint8Array(65).fill(4), name: 'laptop' };
    await pinInstance(laptop);
    await raiseVersion('shit-browser', 3);

    await expect(browserKey()).rejects.toThrow(NewerStoreError);
    await expect(pinnedInstance(await instanceId(laptop.key))).rejects.toThrow(NewerStoreError);
    await expect(pinInstance(laptop)).rejects.toThrow(NewerStoreError);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('shit-browser');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const kept = await new Promise<CryptoKeyPair>((resolve, reject) => {
      const req = db.transaction('keys').objectStore('keys').get('static');
      req.onsuccess = () => resolve(req.result as CryptoKeyPair);
      req.onerror = () => reject(req.error);
    });
    db.close();
    expect(await exportPublicKey(kept.publicKey)).toEqual(key);
  });
});

describe('public keys in another encoding than uncompressed', () => {
  it('are refused as the pinned instance key', async () => {
    const pair = await generateECDHKey();
    const pub = await exportPublicKey(pair.publicKey);
    await expect(Initiator.start(pair, compress(pub))).rejects.toThrow('uncompressed');
  });
});
