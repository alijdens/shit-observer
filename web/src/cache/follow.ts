// Opening a review on this browser: the cached state at once,
// then the instance's, resumed from the cached revision on every connection, and kept in the cache.
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { NotConnectedError, RequestError, type Client } from '../api/client';
import type { AccessRequest } from '../api/files';
import { ReviewSubscription, type AccessAnswer, type DocVersion, type ReviewEvent, type ReviewFile, type ReviewSnapshot } from '../api/reviews';
import { repliedRevision, type PassagePlacement, type Thread } from '../api/threads';
import type { CachedReview, ReviewCache } from './reviewCache';

// opening: connected, waiting for the instance's answer. live: following the instance. offline: no
// connection, so the review is the cached one, if any, until the next connection. deleted: the
// instance no longer has the review. failed: the instance refused the subscription otherwise. newer: the
// instance answered in a way this app doesn't know, so following the review takes a newer app.
export type ReviewStatus = 'opening' | 'live' | 'offline' | 'deleted' | 'failed' | 'newer';

export interface ReviewView {
  // The review as last known: the cached one until the instance answers. Unset when nothing is known,
  // or once deleted.
  review?: CachedReview;
  // The doc version last shown on this browser, which the viewer diffs against.
  lastShown?: DocVersion;
  // The doc came in an event while following, rather than with the state the review opened with or
  // a replay after a reconnect.
  docLive: boolean;
  // The same for the threads' latest change: a thread made or updated, a comment added or picked up.
  threadsLive: boolean;
  status: ReviewStatus;
  // Why it failed.
  error?: Error;
  // The review's access requests, which the instance keeps in its memory and this browser doesn't cache;
  // unset until the instance first answered.
  access?: AccessView;
  // By path, the latest version of each of the review's other files that came in an event while following,
  // with its content, which the cache doesn't keep; unset until one came.
  fileDocs?: Readonly<Record<string, DocVersion>>;
  // By path, whether the file's version in fileDocs came live, as docLive says of the doc's.
  filesLive?: Readonly<Record<string, boolean>>;
  // The numbers of the other files' versions that a later one replaced while following, which review.files no
  // longer names; unset until there is one.
  filesReplaced?: ReadonlySet<bigint>;
  // The same of the shared doc's versions.
  docReplaced?: ReadonlySet<bigint>;
  // By path, lastShown of each of the review's other files that has one; unset while none has.
  filesShown?: Readonly<Record<string, DocVersion>>;
}

// The review's access requests as the follower last heard of them.
export interface AccessView {
  // Waiting for the owner, oldest first.
  waiting: AccessRequest[];
  // How each request the follower heard of ended, by id. One that was waiting and that the instance no
  // longer lists, with no answer heard, reads as expired: it ended while the browser wasn't following,
  // or with a restart.
  answered: Record<string, AccessAnswer>;
}

// Puts item in place of the one same picks, or last when none.
function put<T>(list: T[], item: T, same: (old: T) => boolean): void {
  const i = list.findIndex(same);
  if (i < 0) list.push(item);
  else list[i] = item;
}

// Puts t in place of the thread with its id, and its placement among the doc's, as a snapshot would
// have them. A placement in a version newer than the doc's comes only while resuming, before the
// folded DocChanged that replaces the doc.
function putThread(entry: CachedReview, t: Thread): void {
  put(entry.threads, t, (old) => old.id === t.id);
  if (t.placement && entry.doc) put(entry.doc.placements, t.placement, (p) => p.thread === t.id);
}

// The file of entry at path, other than the shared doc, added when it's new.
function fileAt(entry: CachedReview, path: string): ReviewFile {
  entry.files ??= [];
  let f = entry.files.find((f) => f.path === path);
  if (!f) entry.files.push((f = { path, threads: [] }));
  return f;
}

// Every thread of entry, its other files' included.
function allThreads(entry: CachedReview): Thread[] {
  return [...entry.threads, ...(entry.files ?? []).flatMap((f) => f.threads)];
}

// The path of the file of entry thread is on, undefined for the shared doc.
function pathOf(entry: CachedReview, thread: bigint): string | undefined {
  return entry.files?.find((f) => f.threads.some((t) => t.id === thread))?.path;
}

// Puts passages, of the file at path or of the shared doc without one, among entry's. A review's passages
// only go with it, so a new version, which carries all of its file's, leaves none behind.
function putPassages(entry: CachedReview, passages: PassagePlacement[] = [], path?: string): void {
  entry.passages ??= [];
  for (const p of passages) put(entry.passages, { ...p, ...(path !== undefined && { path }) }, (old) => old.id === p.id);
}

// Applies e to entry, in place.
function apply(entry: CachedReview, e: Exclude<ReviewEvent, { kind: 'reviewDeleted' }>): void {
  entry.revision = e.revision;
  switch (e.kind) {
    case 'docChanged':
      entry.doc = e.doc;
      entry.unavailable = undefined;
      // Placements that move with the doc come only with it.
      for (const t of entry.threads) t.placement = e.doc.placements.find((p) => p.thread === t.id);
      putPassages(entry, e.passages);
      break;
    case 'fileChanged': {
      const f = fileAt(entry, e.path);
      // The content isn't kept: OpenFile answers with it when the file is opened.
      const { number, hash, recordedAt, author } = e.doc;
      f.version = { number, hash, recordedAt, ...(author && { author }) };
      delete f.unavailable;
      for (const t of f.threads) t.placement = e.doc.placements.find((p) => p.thread === t.id);
      putPassages(entry, e.passages, e.path);
      break;
    }
    case 'fileUnavailable':
      fileAt(entry, e.path).unavailable = e.reason;
      break;
    case 'fileThreadCreated':
      put(fileAt(entry, e.path).threads, e.thread, (old) => old.id === e.thread.id);
      putPassages(entry, e.passages, e.path);
      break;
    case 'docUnavailable':
      entry.unavailable = e.reason;
      break;
    case 'listeningChanged':
      entry.listening = e.listening;
      break;
    case 'agentWarningChanged':
      entry.agentWarning = e.warning || undefined;
      break;
    case 'reviewEnded':
      entry.ended = true;
      break;
    case 'reviewConnected':
      entry.ended = false;
      break;
    case 'threadCreated':
      putThread(entry, e.thread);
      putPassages(entry, e.passages);
      break;
    case 'threadUpdated': {
      const t = allThreads(entry).find((t) => t.id === e.thread);
      if (!t) break;
      if (e.resolved) t.resolved = e.resolved;
      else delete t.resolved;
      break;
    }
    case 'commentAdded':
      allThreads(entry)
        .find((t) => t.id === e.comment.thread)
        ?.comments.push(e.comment);
      putPassages(entry, e.passages, pathOf(entry, e.comment.thread));
      break;
    case 'commentPickedUp':
      for (const t of allThreads(entry)) {
        if (e.threads.includes(t.id)) t.pickedUp = true;
        for (const c of t.comments) if (e.comments.includes(c.id)) c.pickedUp = true;
      }
      break;
    case 'unreadEditsChanged':
      entry.unreadEdits = e.edits;
      break;
    case 'other':
      entry.others.push(e.payload);
      break;
  }
}

// Whether entry holds an author or a thread kind this app read as unknown.
function readsUnknown(entry: CachedReview): boolean {
  return (
    entry.doc?.author?.by === 'unknown' ||
    allThreads(entry).some((t) => t.kind === 'unknown' || t.resolved?.by === 'unknown' || t.comments.some((c) => c.author === 'unknown'))
  );
}

// Whether resuming entry with the events since its revision brings the review up to date. A cached reading
// of unknown keeps no value a newer app could read again, and an entry cached without staysOpen doesn't say
// whether an ended review stays open. Nor does an entry from a shit that took no edits say whether it was
// upgraded since to one that does, as no event says so, nor one cached without files hold the files an
// older app kept as events it didn't know, nor one cached without passages those an older app dropped. Only
// a snapshot has them.
function resumable(entry: CachedReview): boolean {
  return !readsUnknown(entry) && entry.staysOpen !== undefined && !!entry.takesEdits && entry.files !== undefined && entry.passages !== undefined;
}

const THREAD_EVENTS = new Set<ReviewEvent['kind']>(['threadCreated', 'fileThreadCreated', 'threadUpdated', 'commentAdded', 'commentPickedUp']);

// A review's state, and whether its doc and its threads last changed live (ReviewView).
export interface LiveReview {
  review: CachedReview;
  docLive: boolean;
  threadsLive: boolean;
  filesReplaced?: ReadonlySet<bigint>;
  docReplaced?: ReadonlySet<bigint>;
}

// Applies e, which arrived live or was replayed, to r, in place: how the follower's view changes with
// an event, for any source of events to produce the same view.
export function update(r: LiveReview, e: Exclude<ReviewEvent, { kind: 'reviewDeleted' }>, live: boolean): void {
  if (e.kind === 'fileChanged') {
    const replaced = r.review.files?.find((f) => f.path === e.path)?.version;
    if (replaced) r.filesReplaced = new Set(r.filesReplaced).add(replaced.number);
  }
  if (e.kind === 'docChanged' && r.review.doc) r.docReplaced = new Set(r.docReplaced).add(r.review.doc.number);
  apply(r.review, e);
  if (e.kind === 'docChanged') r.docLive = live;
  else if (THREAD_EVENTS.has(e.kind)) r.threadsLive = live;
}

export interface FollowOptions {
  // How long the review may stay behind the revision a command's reply names before the follower asks
  // for the events after its own; tests shorten it.
  catchUpMs?: number;
}

// Follows one review of one instance until closed, calling onChange with every new view.
export class ReviewFollower {
  private entry?: CachedReview;
  private shown?: DocVersion;
  private docLive = false;
  private threadsLive = false;
  private status: ReviewStatus = 'opening';
  private error?: Error;
  private access?: AccessView;
  // Replaced, never changed in place, so a view can hold it uncopied.
  private fileDocs?: Record<string, DocVersion>;
  private filesLive?: Record<string, boolean>;
  private filesReplaced?: ReadonlySet<bigint>;
  private docReplaced?: ReadonlySet<bigint>;
  // Replaced the same way; unset while no file has one.
  private filesShown?: Record<string, DocVersion>;
  private sub?: ReviewSubscription;
  // Whether the page shows the review, which each subscription starts as.
  private visible = true;
  // Bumped by every connection change, so an answer meant for an earlier one is dropped.
  private generation = 0;
  // The latest revision a command's reply named while the review was behind it.
  private awaited?: bigint;
  private catchUpTimer?: ReturnType<typeof setTimeout>;
  private catchingUp = false;
  private saving: Promise<void> = Promise.resolve();
  private stopConnection: () => void = () => {};
  private stopReplies: () => void = () => {};
  private closed = false;

  private constructor(
    private readonly cache: ReviewCache,
    private readonly client: Client,
    private readonly review: string,
    private readonly onChange: (view: ReviewView) => void,
    private readonly catchUpMs: number,
  ) {}

  // Opens review: onChange gets the cached state before this resolves, then the instance's.
  static async open(
    cache: ReviewCache,
    client: Client,
    review: string,
    onChange: (view: ReviewView) => void,
    { catchUpMs = 2000 }: FollowOptions = {},
  ): Promise<ReviewFollower> {
    const f = new ReviewFollower(cache, client, review, onChange, catchUpMs);
    f.entry = await cache.open(review);
    f.shown = await cache.lastShown(review);
    const filesShown = await cache.filesShown(review);
    if (Object.keys(filesShown).length > 0) f.filesShown = filesShown;
    f.stopConnection = client.onConnection((connected) => (connected ? void f.resume() : f.disconnected()));
    f.stopReplies = client.onCommand((c) => {
      const r = c.response && repliedRevision(c.request, c.response);
      if (r?.review === review) f.replied(r.revision);
    });
    // Either emits the cached state before returning.
    if (client.connected) void f.resume();
    else f.set('offline');
    return f;
  }

  get view(): ReviewView {
    return {
      review: this.entry && structuredClone(this.entry),
      lastShown: this.shown && structuredClone(this.shown),
      docLive: this.docLive,
      threadsLive: this.threadsLive,
      status: this.status,
      error: this.error,
      access: this.access && structuredClone(this.access),
      fileDocs: this.fileDocs,
      filesLive: this.filesLive,
      filesReplaced: this.filesReplaced,
      docReplaced: this.docReplaced,
      filesShown: this.filesShown,
    };
  }

  // The instance answered OpenFile with request, which waits: the follower watches it from now on, so an
  // answer of the instance's that no longer lists it ends it. Called as the reply comes, before any later
  // answer is taken: the instance answers a connection's requests in order, so a later one knows of it.
  asked(request: AccessRequest): void {
    if (this.closed || !this.access || this.access.answered[request.id] || this.access.waiting.some((r) => r.id === request.id)) return;
    this.access.waiting.push(structuredClone(request));
    this.emit();
  }

  // Records version as the one last shown on this browser, once what came before it is cached.
  markShown(version: DocVersion): void {
    if (this.closed || !this.entry) return;
    this.shown = structuredClone(version);
    const shown = this.shown;
    this.persist(() => this.cache.markShown(this.review, shown));
    this.emit();
  }

  // markShown for the review's file at path, other than the shared doc.
  markFileShown(path: string, version: DocVersion): void {
    if (this.closed || !this.entry) return;
    const shown = structuredClone(version);
    this.filesShown = { ...this.filesShown, [path]: shown };
    this.persist(() => this.cache.markFileShown(this.review, path, shown));
    this.emit();
  }

  // Tells the instance whether the page shows the review, now and on every connection after, so it
  // notifies the owner of the agent's activity only while no screen shows it.
  setVisible(visible: boolean): void {
    if (this.closed || visible === this.visible) return;
    this.visible = visible;
    this.reportVisibility(this.sub);
  }

  private reportVisibility(sub: ReviewSubscription | undefined): void {
    sub?.setVisible(this.visible).catch((err: unknown) => console.error('reporting the review visible or hidden failed', err));
  }

  // Stops following, and resolves once what it received is cached.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    this.stopConnection();
    this.stopReplies();
    clearTimeout(this.catchUpTimer);
    this.dropSubscription();
    await this.saving;
  }

  private async resume(): Promise<void> {
    const generation = ++this.generation;
    this.dropSubscription();
    this.set('opening');
    let sub: ReviewSubscription;
    try {
      const since = this.entry && resumable(this.entry) ? this.entry.revision : undefined;
      sub = await ReviewSubscription.open(this.client, this.review, since);
    } catch (err) {
      if (generation === this.generation) this.refused(err);
      return;
    }
    if (generation !== this.generation || sub.newer) {
      void sub.close().catch(() => {});
      if (sub.newer && generation === this.generation) this.set('newer');
      return;
    }
    this.sub = sub;
    if (!this.visible) this.reportVisibility(sub);
    this.follow(sub, generation, false);
  }

  // A command's reply named revision. The tab can get the reply without the event, such as when another
  // tab's connection took the acknowledgement, so a review still behind it after catchUpMs asks for the
  // events after its own revision.
  private replied(revision: bigint): void {
    if (this.closed || !this.entry || revision <= this.entry.revision) return;
    if (this.awaited === undefined || revision > this.awaited) this.awaited = revision;
    this.awaitCatchUp();
  }

  private awaitCatchUp(): void {
    if (this.catchUpTimer !== undefined || this.catchingUp) return;
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = undefined;
      void this.catchUp();
    }, this.catchUpMs);
  }

  // Asks for the events after the review's revision on the subscription it follows, without showing the
  // review as opening. Not live, the next subscription brings them.
  private async catchUp(): Promise<void> {
    const sub = this.sub;
    if (!sub || this.status !== 'live' || this.awaited === undefined || this.entry!.revision >= this.awaited) {
      this.awaited = undefined;
      return;
    }
    const generation = this.generation;
    this.catchingUp = true;
    try {
      await sub.catchUp();
    } catch (err) {
      if (generation !== this.generation) return;
      this.dropSubscription();
      this.refused(err);
      return;
    } finally {
      this.catchingUp = false;
    }
    if (generation !== this.generation) return;
    if (sub.newer) {
      this.dropSubscription();
      this.set('newer');
      return;
    }
    // They happened while the review was shown, so they count as live.
    this.follow(sub, generation, true);
    if (this.entry && this.awaited !== undefined && this.entry.revision < this.awaited) this.awaitCatchUp();
    else this.awaited = undefined;
  }

  // Takes in sub's answer, its events having come live or not, then each event as it comes while
  // generation is the current one.
  private follow(sub: ReviewSubscription, generation: number, live: boolean): void {
    if (sub.snapshot) {
      this.entry = this.fromSnapshot(sub.snapshot);
      this.docLive = false;
      this.threadsLive = false;
    }
    if (!this.entry) {
      this.set('failed', new Error('SubscribeReview answered a subscription without a revision with events'));
      return;
    }
    this.listed(sub.accessRequests);
    for (const e of sub.events) if (!this.take(e, live)) return;
    this.entry!.revision = sub.revision;
    this.save();
    this.set('live');
    sub.listen((e) => {
      if (generation !== this.generation || !this.take(e, true)) return;
      this.save();
      this.emit();
    });
  }

  // The instance refused a subscription, or there was no connection to ask on.
  private refused(err: unknown): void {
    if (err instanceof NotConnectedError) this.set('offline');
    else if (err instanceof RequestError && err.code === ErrorCode.NOT_FOUND) this.deleted();
    else this.set('failed', err instanceof Error ? err : new Error(String(err)));
  }

  // Applies e, which arrived live or was replayed, to the entry; false when it deleted the review.
  private take(e: ReviewEvent, live: boolean): boolean {
    if (e.kind === 'reviewDeleted') {
      this.deleted();
      return false;
    }
    if (e.kind === 'accessAnswered' && this.access) {
      this.access.waiting = this.access.waiting.filter((r) => r.id !== e.id);
      this.access.answered[e.id] = e.answer;
    }
    if (e.kind === 'fileChanged') {
      this.fileDocs = { ...this.fileDocs, [e.path]: structuredClone(e.doc) };
      this.filesLive = { ...this.filesLive, [e.path]: live };
    }
    const r: LiveReview = {
      review: this.entry!,
      docLive: this.docLive,
      threadsLive: this.threadsLive,
      filesReplaced: this.filesReplaced,
      docReplaced: this.docReplaced,
    };
    update(r, e, live);
    ({ docLive: this.docLive, threadsLive: this.threadsLive, filesReplaced: this.filesReplaced, docReplaced: this.docReplaced } = r);
    return true;
  }

  // Takes the requests an answer of the instance's lists as waiting, ahead of the events it brings, which
  // may answer some of those it no longer lists.
  private listed(waiting: AccessRequest[]): void {
    const answered = this.access?.answered ?? {};
    for (const r of this.access?.waiting ?? []) if (!waiting.some((w) => w.id === r.id)) answered[r.id] = 'expired';
    this.access = { waiting: structuredClone(waiting), answered };
  }

  private fromSnapshot(s: ReviewSnapshot): CachedReview {
    return { ...s, review: this.review, others: [], openedAt: this.entry?.openedAt ?? this.cache.now() };
  }

  private disconnected(): void {
    this.generation++;
    this.dropSubscription();
    this.set('offline');
  }

  private deleted(): void {
    this.generation++;
    this.dropSubscription();
    this.entry = undefined;
    this.shown = undefined;
    this.access = undefined;
    this.fileDocs = undefined;
    this.filesLive = undefined;
    this.filesShown = undefined;
    this.persist(() => this.cache.remove(this.review));
    this.set('deleted');
  }

  // Stops the subscription's events at once. The instance's answer to unsubscribing isn't waited for:
  // the session sends in call order, so a subscription opened next goes out after it.
  private dropSubscription(): void {
    const sub = this.sub;
    this.sub = undefined;
    // Without a connection, or for a deleted review, there is nothing to stop.
    sub?.close().catch(() => {});
  }

  private save(): void {
    const entry = structuredClone(this.entry!);
    this.persist(() => this.cache.put(entry));
  }

  // Writes in the order the review changed. A failed write, such as into a wiped partition, leaves the
  // cache behind, which the next resume or snapshot puts right.
  private persist(write: () => Promise<void>): void {
    this.saving = this.saving.then(write).catch((err: unknown) => console.error('caching the review failed', err));
  }

  private set(status: ReviewStatus, error?: Error): void {
    this.status = status;
    this.error = error;
    this.emit();
  }

  private emit(): void {
    if (!this.closed) this.onChange(this.view);
  }
}
