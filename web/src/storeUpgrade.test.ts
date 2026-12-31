// @vitest-environment node
import 'fake-indexeddb/auto';

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { dump, load, readBack, record, removeDropped, runScenario, type Dropped, type Json, type Recording } from './storeFixture';
import { Steps } from './storeUpgrade';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

// Each release's browser stores, as the last test here records them.
const RECORDINGS = new URL('./testdata/stores/', import.meta.url);

// What a step removes on purpose from the releases recorded before it, newest last. The release notes
// say so too.
const DROPPED: readonly Dropped[] = [];

describe('the browser stores of each release', () => {
  const files = (existsSync(RECORDINGS) ? readdirSync(RECORDINGS) : []).filter((f) => f.endsWith('.json'));

  it('are recorded', () => {
    expect(files).not.toEqual([]);
  });

  for (const file of files) {
    it(`upgrade from ${file} and read back what that release's app read`, async () => {
      const recording: Recording = JSON.parse(readFileSync(new URL(file, RECORDINGS), 'utf8'));
      const fresh = await load(recording.databases);
      const got = await readBack(recording.now, fresh);
      const want = structuredClone(recording.read);
      expect(removeDropped(recording.databases, want, got, DROPPED)).toEqual([]);
      expect(
        got,
        `${file}: ${recording.notes}\nAn upgrade step must convert what it changes. ` +
          "If a field the app reads was renamed or retyped instead, edit the recording's read-back to the new shape, keeping " +
          'its values. A step that removes records on purpose lists them in DROPPED, and the release notes say so.',
      ).toMatchObject(want as object);
    });
  }
});

describe('the scenario the stores are recorded from', () => {
  it('fills every store of every database, so a store added later is recorded too', async () => {
    await runScenario();
    const databases = await dump();
    expect(databases.map((d) => d.name.replace(/[0-9a-f]{130}$/, '<instance key>'))).toEqual([
      'shit-browser',
      'shit-delivery',
      'shit-guest',
      'shit-review-cache-<instance key>',
    ]);
    for (const d of databases) {
      for (const s of d.stores) expect(s.records.length, `${d.name}: ${s.name} has no records: the scenario must fill it`).toBeGreaterThan(0);
    }
  });
});

describe('records a step drops', () => {
  const databases = [{ name: 'shit-browser', version: 2, stores: [] }];
  const drop: Dropped = { database: 'keys', version: 3, why: 'why', paths: () => [['instances', 'a'], ['list', 0], ['list', 2]] };
  const read = (): Json => ({ instances: { a: 1, b: 2 }, list: ['x', 'y', 'z'] });

  it('are removed from what a release recorded before the step read', () => {
    const want = read();
    expect(removeDropped(databases, want, { instances: { b: 2 }, list: ['y'] }, [drop])).toEqual([]);
    expect(want).toEqual({ instances: { b: 2 }, list: ['y'] });
  });

  it('must be gone after the upgrade', () => {
    expect(removeDropped(databases, read(), { instances: { a: 1, b: 2 } }, [drop])).toEqual([
      'instances.a is still there, but the keys step to version 3 removes it: why',
    ]);
  });

  it('are gone when the app reads them as missing', () => {
    expect(removeDropped(databases, read(), { instances: { a: { $: 'undefined' }, b: 2 } }, [drop])).toEqual([]);
  });

  it('are kept for a release recorded at the step or after', () => {
    const want = read();
    expect(removeDropped([{ ...databases[0], version: 3 }], want, read(), [drop])).toEqual([]);
    expect(want).toEqual(read());
  });
});

describe('steps', () => {
  const ran: number[] = [];
  const steps = new Steps(4, [4, 5, 6].map((v) => () => void ran.push(v)));

  beforeEach(() => {
    ran.length = 0;
  });

  it('give the latest version', () => {
    expect(steps.latest).toBe(6);
  });

  it('run in order from the version after the one held', () => {
    steps.run({} as IDBDatabase, {} as IDBTransaction, 4);
    expect(ran).toEqual([5, 6]);
  });

  it('run the first step on an empty database, or one older than the first', () => {
    steps.run({} as IDBDatabase, {} as IDBTransaction, 0);
    expect(ran).toEqual([4, 5, 6]);
    ran.length = 0;
    steps.run({} as IDBDatabase, {} as IDBTransaction, 2);
    expect(ran).toEqual([4, 5, 6]);
  });

  it('stop at the version asked for', () => {
    steps.run({} as IDBDatabase, {} as IDBTransaction, 0, 5);
    expect(ran).toEqual([4, 5]);
  });
});

// Writes the recording of the release SHIT_STORE_FIXTURE names.
it.skipIf(!process.env.SHIT_STORE_FIXTURE)('records the release SHIT_STORE_FIXTURE names', async () => {
  const version = process.env.SHIT_STORE_FIXTURE!;
  const file = new URL(`${version}.json`, RECORDINGS);
  if (existsSync(file)) throw new Error(`${file.pathname} exists: a release's recording never changes`);
  const recording = await record(`The browser stores of ${version}.`, () => new IDBFactory());
  mkdirSync(RECORDINGS, { recursive: true });
  writeFileSync(file, JSON.stringify(recording, null, 2) + '\n');
});
