// What this browser keeps of each review it opened, per instance:
// the latest state and its revision, and the version last shown of each of
// its files, with its content, so a review opens at once, reads while its instance is offline, and the viewer can
// diff against what it last showed without fetching anything; and the owner's comments the instance
// refused, the latest comment the review had when each owner comment was sent, the others' comments
// the reader has seen, the render problems this browser reported, and the owner's drafts. Older versions aren't
// kept. It isn't encrypted at rest.
import type { Any } from '@bufbuild/protobuf/wkt';

import { toHex } from '../channel/bytes';
import type { DocVersion, ReviewFile, ReviewSnapshot } from '../api/reviews';
import type { Anchor, Passage, SentComment } from '../api/threads';
import type { EditDraft } from '../editor/draft';
import type { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { Steps } from '../storeUpgrade';
import { openError } from '../storeVersion';
import type { Part } from '../viewer/replyParts';

// How long an entry is kept without the review being opened. A setting, not a rule.
export const IDLE_LIFETIME_MS = 2 * 24 * 60 * 60 * 1000;

// Each instance's entries live in a database of their own, so no query can mix two instances'
// reviews, and wiping one instance deletes its database whole.
const DATABASE_PREFIX = 'shit-review-cache-';
const REVIEWS = 'reviews';
const REVIEWS_BY_OPENED = 'opened-at';
// The doc version last shown, by review; apart from the state, which every event rewrites.
const SHOWN = 'shown';
// The owner's comments the instance refused, by review, kept with their text until dismissed.
const UNDELIVERED = 'undelivered';
// The latest of the others' comments the reader has seen in each thread, by review.
const SEEN = 'seen';
// By review, the latest comment the review had when each owner comment not yet answered was sent.
const SENT = 'sent';
// By review, the render-problem threads this browser's reports opened or were added to.
const REPORTED = 'reported';
// By review, the replies, new comments and edit the owner is writing and hasn't sent.
const DRAFTS = 'drafts';
const BY_REVIEW = [SHOWN, UNDELIVERED, SEEN, SENT, REPORTED, DRAFTS];
// The version last shown of each of a review's other files, by [review, path].
const SHOWN_FILES = 'shown-files';
const STORES = [REVIEWS, ...BY_REVIEW, SHOWN_FILES];

// Every key of review's in SHOWN_FILES: an array sorts after any string, so [review, []] after every path.
const filesOf = (review: string) => IDBKeyRange.bound([review], [review, []]);

// An owner comment the instance refused, such as one sent after the review ended.
export interface UndeliveredComment {
  delivery: string;
  comment: SentComment;
  code: ErrorCode;
  message: string;
}

// By thread id, the id of the latest of the others' comments the reader has seen in it.
export type SeenComments = Record<string, bigint>;

// By delivery id, the id of the latest comment the review had when the owner comment was sent, 0 for
// none.
export type SentAfter = Record<string, bigint>;

// A render-problem thread this browser reported: the doc version its report was about, and whether the
// report opened it, which makes this browser the one that resolves it when the block draws. The page
// doesn't know its own device id on the instance, so this is how it knows a thread is its own.
export interface ReportedThread {
  version: bigint;
  opened: boolean;
}

// By thread id.
export type ReportedThreads = Record<string, ReportedThread>;

// A new comment the owner is writing on a passage, not sent: of the file at path, when it isn't the shared
// doc's.
export interface CommentDraft {
  anchor: Anchor;
  text: string;
  path?: string;
}

// The owner's unsent replies, as their reply boxes hold them, by thread id, new comments, by an id of
// this browser's, and the edit of the doc not saved. A field an older app ignores, and may drop when it
// rewrites the drafts.
export interface Drafts {
  replies: Record<string, Part[]>;
  comments: Record<string, CommentDraft>;
  edit?: EditDraft;
}

export const NO_DRAFTS: Drafts = { replies: {}, comments: {} };

// Fields an app adds to the review's state are optional here, so an entry an older app cached, or rewrote
// without them, still reads.
export interface CachedReview extends Omit<ReviewSnapshot, 'staysOpen' | 'takesEdits' | 'takesShares' | 'files' | 'passages'> {
  // Unset in an entry an app cached before it knew the field, which resuming replaces with a snapshot.
  staysOpen?: boolean;
  takesEdits?: boolean;
  // Unset in such an entry too, until resuming says.
  takesShares?: boolean;
  files?: ReviewFile[];
  passages?: Passage[];
  review: string;
  // The review's events of kinds this browser doesn't know, in order since the last snapshot, as they
  // came.
  others: Any[];
  // Unix milliseconds.
  openedAt: number;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function completed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function databaseName(instanceKey: Uint8Array): string {
  return DATABASE_PREFIX + toHex(instanceKey);
}

// The cached reviews may be dropped, to be fetched again from the instance, but not the owner's drafts and
// refused comments, which are converted, or copied over when the cache moves to a new database.
// open deletes the drafts of a review with no entry, so a step
// that drops the entries, or a move that copies the drafts without them, keeps that from deleting the drafts.
const STEPS = new Steps(4, [
  // 1.0.0's. A database of an older, unreleased version keeps the stores it had.
  (db) => {
    if (!db.objectStoreNames.contains(REVIEWS)) {
      db.createObjectStore(REVIEWS, { keyPath: 'review' }).createIndex(REVIEWS_BY_OPENED, 'openedAt');
    }
    for (const store of BY_REVIEW) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
  },
  // No app of a kept line opens the cache at 4: this holds only while no release with this step keeps
  // the app of protocol 8, 1.1.x's.
  (db) => void db.createObjectStore(SHOWN_FILES),
]);

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, STEPS.latest);
    req.onupgradeneeded = (e) => STEPS.run(req.result, req.transaction!, e.oldVersion);
    req.onsuccess = () => {
      // Lets a wipe, from this tab or another, delete the database.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(openError(name, req.error));
  });
}

export interface ReviewCacheOptions {
  // Unix milliseconds; tests fix it.
  now?: () => number;
  idleLifetimeMs?: number;
}

// One instance's cached reviews.
export class ReviewCache {
  private constructor(
    private readonly db: IDBDatabase,
    private readonly name: string,
    readonly now: () => number,
  ) {}

  // Opens the cache of the instance whose key the browser pinned, and drops the entries not opened for
  // the idle lifetime, and the drafts of reviews with no entry: a save that landed after its review was
  // removed (putDrafts checks nothing).
  static async open(instanceKey: Uint8Array, opts: ReviewCacheOptions = {}): Promise<ReviewCache> {
    const name = databaseName(instanceKey);
    const c = new ReviewCache(await openDatabase(name), name, opts.now ?? Date.now);
    const before = IDBKeyRange.upperBound(c.now() - (opts.idleLifetimeMs ?? IDLE_LIFETIME_MS), true);
    await c.run('readwrite', async (tx) => {
      for (const review of await request(tx.objectStore(REVIEWS).index(REVIEWS_BY_OPENED).getAllKeys(before))) {
        for (const store of [REVIEWS, ...BY_REVIEW]) tx.objectStore(store).delete(review);
        tx.objectStore(SHOWN_FILES).delete(filesOf(review as string));
      }
      const cached = new Set(await request(tx.objectStore(REVIEWS).getAllKeys()));
      for (const review of await request(tx.objectStore(DRAFTS).getAllKeys())) {
        if (!cached.has(review)) tx.objectStore(DRAFTS).delete(review);
      }
    });
    return c;
  }

  close(): void {
    this.db.close();
  }

  // The review as this browser last had it.
  get(review: string): Promise<CachedReview | undefined> {
    return this.run('readonly', (tx) => request(tx.objectStore(REVIEWS).get(review)));
  }

  // The review as this browser last had it, recording that it was opened now, which keeps it for
  // another idle lifetime.
  open(review: string): Promise<CachedReview | undefined> {
    return this.run('readwrite', async (tx) => {
      const entry: CachedReview | undefined = await request(tx.objectStore(REVIEWS).get(review));
      if (!entry) return undefined;
      entry.openedAt = this.now();
      tx.objectStore(REVIEWS).put(entry);
      return entry;
    });
  }

  // Replaces the review's state.
  async put(entry: CachedReview): Promise<void> {
    await this.run('readwrite', async (tx) => {
      tx.objectStore(REVIEWS).put(entry);
    });
  }

  // The doc version last shown on this browser, with its content, for the viewer to diff against.
  lastShown(review: string): Promise<DocVersion | undefined> {
    return this.run('readonly', (tx) => request(tx.objectStore(SHOWN).get(review)));
  }

  // Records version as the one last shown. A review that isn't cached, such as a deleted one, records
  // nothing.
  markShown(review: string, version: DocVersion): Promise<void> {
    return this.run('readwrite', async (tx) => {
      if ((await request(tx.objectStore(REVIEWS).getKey(review))) === undefined) return;
      tx.objectStore(SHOWN).put(version, review);
    });
  }

  // lastShown for each of the review's other files that has one, by path.
  filesShown(review: string): Promise<Record<string, DocVersion>> {
    return this.run('readonly', async (tx) => {
      const store = tx.objectStore(SHOWN_FILES);
      const [keys, versions] = await Promise.all([request(store.getAllKeys(filesOf(review))), request(store.getAll(filesOf(review)))]);
      return Object.fromEntries(keys.map((k, i) => [(k as [string, string])[1], versions[i] as DocVersion]));
    });
  }

  // markShown for the review's file at path, other than the shared doc.
  markFileShown(review: string, path: string, version: DocVersion): Promise<void> {
    return this.run('readwrite', async (tx) => {
      if ((await request(tx.objectStore(REVIEWS).getKey(review))) === undefined) return;
      tx.objectStore(SHOWN_FILES).put(version, [review, path]);
    });
  }

  // The owner's comments on the review that the instance refused, oldest first.
  async undelivered(review: string): Promise<UndeliveredComment[]> {
    return (await this.run('readonly', (tx) => request(tx.objectStore(UNDELIVERED).get(review)))) ?? [];
  }

  // Keeps a refused comment until dismissed. A review that isn't cached, such as a deleted one, keeps
  // nothing.
  addUndelivered(review: string, c: UndeliveredComment): Promise<void> {
    return this.run('readwrite', async (tx) => {
      if ((await request(tx.objectStore(REVIEWS).getKey(review))) === undefined) return;
      const list: UndeliveredComment[] = (await request(tx.objectStore(UNDELIVERED).get(review))) ?? [];
      if (!list.some((u) => u.delivery === c.delivery)) tx.objectStore(UNDELIVERED).put([...list, c], review);
    });
  }

  dismissUndelivered(review: string, delivery: string): Promise<void> {
    return this.run('readwrite', async (tx) => {
      const list: UndeliveredComment[] = (await request(tx.objectStore(UNDELIVERED).get(review))) ?? [];
      tx.objectStore(UNDELIVERED).put(
        list.filter((u) => u.delivery !== delivery),
        review,
      );
    });
  }

  // The latest of the others' comments the reader has seen in each of the review's threads.
  async seen(review: string): Promise<SeenComments> {
    return (await this.run('readonly', (tx) => request(tx.objectStore(SEEN).get(review)))) ?? {};
  }

  // Records that the reader has seen the others' comments in the thread up to comment, and returns what is
  // seen now. A review that isn't cached records nothing.
  markSeen(review: string, thread: bigint, comment: bigint): Promise<SeenComments> {
    return this.run('readwrite', async (tx) => {
      const seen: SeenComments = (await request(tx.objectStore(SEEN).get(review))) ?? {};
      if ((await request(tx.objectStore(REVIEWS).getKey(review))) === undefined) return seen;
      if ((seen[thread.toString()] ?? 0n) >= comment) return seen;
      const next = { ...seen, [thread.toString()]: comment };
      tx.objectStore(SEEN).put(next, review);
      return next;
    });
  }

  // Records the latest comment the review has as the one before the owner comment sent as delivery. It
  // reads the review when called, not when awaited: a write called later, such as the instance's event
  // for that comment, waits for it. A review that isn't cached records nothing.
  markSent(review: string, delivery: string): Promise<void> {
    return this.run('readwrite', async (tx) => {
      const entry: CachedReview | undefined = await request(tx.objectStore(REVIEWS).get(review));
      if (!entry) return;
      let latest = 0n;
      for (const t of entry.threads) for (const c of t.comments) if (c.id > latest) latest = c.id;
      const sent: SentAfter = (await request(tx.objectStore(SENT).get(review))) ?? {};
      tx.objectStore(SENT).put({ ...sent, [delivery]: latest }, review);
    });
  }

  async sentAfter(review: string): Promise<SentAfter> {
    return (await this.run('readonly', (tx) => request(tx.objectStore(SENT).get(review)))) ?? {};
  }

  // Forgets what markSent recorded for delivery, once the instance answered it.
  forgetSent(review: string, delivery: string): Promise<void> {
    return this.run('readwrite', async (tx) => {
      const sent: SentAfter | undefined = await request(tx.objectStore(SENT).get(review));
      if (!sent || !(delivery in sent)) return;
      delete sent[delivery];
      tx.objectStore(SENT).put(sent, review);
    });
  }

  // The render-problem threads this browser reported on the review.
  async reported(review: string): Promise<ReportedThreads> {
    return (await this.run('readonly', (tx) => request(tx.objectStore(REPORTED).get(review)))) ?? {};
  }

  // Records a thread a report of this browser opened or was added to. One recorded as opened stays so.
  // A review that isn't cached records nothing.
  addReported(review: string, thread: bigint, r: ReportedThread): Promise<void> {
    return this.run('readwrite', async (tx) => {
      if ((await request(tx.objectStore(REVIEWS).getKey(review))) === undefined) return;
      const all: ReportedThreads = (await request(tx.objectStore(REPORTED).get(review))) ?? {};
      const was = all[thread.toString()];
      tx.objectStore(REPORTED).put({ ...all, [thread.toString()]: { version: r.version, opened: r.opened || !!was?.opened } }, review);
    });
  }

  // Records a reported thread as no longer this browser's to resolve, once resolved; it stays reported.
  disownReported(review: string, thread: bigint): Promise<void> {
    return this.run('readwrite', async (tx) => {
      const all: ReportedThreads | undefined = await request(tx.objectStore(REPORTED).get(review));
      const was = all?.[thread.toString()];
      if (!all || !was?.opened) return;
      tx.objectStore(REPORTED).put({ ...all, [thread.toString()]: { ...was, opened: false } }, review);
    });
  }

  async drafts(review: string): Promise<Drafts> {
    return (await this.run('readonly', (tx) => request(tx.objectStore(DRAFTS).get(review)))) ?? NO_DRAFTS;
  }

  // Replaces the review's drafts. Committed at once, with nothing read first, so a page closing as it
  // saves them still does: Chrome drops a transaction left open as the page goes.
  putDrafts(review: string, drafts: Drafts): Promise<void> {
    return this.run('readwrite', async (tx) => {
      tx.objectStore(DRAFTS).put(drafts, review);
      tx.commit();
    });
  }

  // Drops the review's entry, as when the instance no longer has the review.
  remove(review: string): Promise<void> {
    return this.run('readwrite', async (tx) => {
      for (const store of [REVIEWS, ...BY_REVIEW]) tx.objectStore(store).delete(review);
      tx.objectStore(SHOWN_FILES).delete(filesOf(review));
    });
  }

  // Deletes this instance's whole partition, as when it no longer accepts this browser. The cache is
  // closed afterwards.
  async wipe(): Promise<void> {
    this.db.close();
    await deleteDatabase(this.name);
  }

  // Runs fn in a transaction over every store and resolves with its result once it committed.
  private async run<T>(mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const tx = this.db.transaction(STORES, mode);
    const done = completed(tx);
    let result: T;
    try {
      result = await fn(tx);
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Committed already.
      }
      await done.catch(() => {});
      throw err;
    }
    await done;
    return result;
  }
}

// Deletes the cache partition of the instance whose key is instanceKey. Other tabs holding it open close
// it, and their later writes fail.
export function wipeInstance(instanceKey: Uint8Array): Promise<void> {
  return deleteDatabase(databaseName(instanceKey));
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
