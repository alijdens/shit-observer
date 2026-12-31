// A review no instance is behind, for the review page (ReviewScreen.tsx) to show: the review changed by
// the instance events its caller plays, and this device's state changed by the commands the page calls,
// which wait for the caller to answer them as the instance would. Unit tests and bundled test pages
// render the page from it, so it imports no test framework.
import { RequestError } from '../api/client';
import type { Edit, EditOutcome, SourceRange } from '../api/edits';
import type { FileOutcome } from '../api/files';
import type { LinkedDocOutcome } from '../api/linkedDocs';
import type { DocVersion, DocVersionInfo, ReviewEvent } from '../api/reviews';
import { OWNER_NAME, type BrowserSettings, type Setting } from '../api/settings';
import type { Asking, Guest, OwnersAnswer, Share } from '../api/share';
import { PlacementState, type Anchor, type Author, type Thread, type ThreadPlacement } from '../api/threads';
import { update, type LiveReview, type ReviewStatus, type ReviewView } from '../cache/follow';
import type { CachedReview, Drafts, SeenComments, UndeliveredComment } from '../cache/reviewCache';
import type { AnsweredComment, PendingComment } from '../cache/sentComments';
import type { RenderBlock } from '../frame/messages';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import type { DocVersions } from './docHistory';
import type { DocImages } from './docImages';
import { NoNameError, type DeviceComments, type DeviceReports, type DraftStore, type GuestNaming, type ReviewCommands, type ShareCommands } from './reviewInputs';
import type { ReviewScreenProps } from './ReviewScreen';

// An instance event, its revision the review's next.
export type InstanceEvent = Exclude<ReviewEvent, { kind: 'reviewDeleted' }> extends infer E
  ? E extends unknown
    ? Omit<E, 'revision'>
    : never
  : never;

export type CallMethod =
  | 'createThread'
  | 'createFileThread'
  | 'reply'
  | 'resolve'
  | 'reopen'
  | 'reportRenderProblem'
  | 'resolveDrawn'
  | 'disownReported'
  | 'listVersions'
  | 'getVersion'
  | 'listFileVersions'
  | 'getFileVersion'
  | 'openFile'
  | 'openLinked'
  | 'openImage'
  | 'editDoc'
  | 'tellAgent'
  | 'sendGuestComments'
  | 'getSettings'
  | 'setSetting'
  | 'getShare'
  | 'createShare'
  | 'stopSharing'
  | 'removeGuest'
  | 'answerGuest';

// How the instance answers an EditDoc call: saved as version, or with the edit applied to the latest
// version when unset; sent to the agent as a conflict thread, with the id and anchor given or the next
// id and the edit's range in the latest version; or a conflict the owner settles, at the version and
// range given or the latest version and the edit's range. A call answered with no value is saved.
export type EditAnswer =
  | { kind: 'saved'; version?: DocVersion }
  | { kind: 'sentToAgent'; thread?: bigint; anchor?: Anchor }
  | { kind: 'conflict'; version?: bigint; range?: SourceRange };

// The browser the scripted owner edits from.
export const THIS_DEVICE = { id: 'this-device', description: 'This browser' };

// A command the page called, or a fetch it made, waiting for the caller to settle it.
export interface Call {
  method: CallMethod;
  args: unknown[];
  settled: boolean;
  // Answers as the instance would: a new thread gets its placement and ids, a reply its comment, a
  // resolution its event, a version fetch the version kept, an edit is saved, telling the agent marks the
  // unread edits told, guests' comments sent to the agent no longer wait, a setting is set. value replaces the answer's: the ids of a comment ({ thread,
  // comment }), the versions listed, the version got, a linked doc's outcome, an edit's EditAnswer, the
  // count of edits told, the settings read. With event false, the instance answers and sends no event: the
  // caller plays it.
  answer(value?: unknown, o?: { event?: boolean }): void;
  // The instance refused it: a comment is kept as undelivered.
  refuse(code: ErrorCode, message: string): void;
  // It never reached the instance, such as when this browser couldn't keep it.
  fail(err: Error): void;
}

export interface ScriptedState {
  view: ReviewView;
  device: DeviceComments;
  reports: DeviceReports;
}

export interface ScriptedInit {
  // Unset while nothing is known of the review.
  review?: CachedReview;
  // The version last shown on this browser, unset for none; the review's doc when left out.
  lastShown?: DocVersion;
  // The same for the review's other files, by path.
  filesShown?: Record<string, DocVersion>;
  status?: ReviewStatus;
  // The doc's other versions the instance keeps, besides those the review shows.
  versions?: DocVersion[];
  // The instance's settings a browser may change.
  settings?: Setting[];
  // What the instance answers of its sharing: whether it can, or the link and who is in, and who is always let in.
  share?: Share;
  // The name this browser keeps for a guest; null for none.
  guestName?: string | null;
  seen?: SeenComments;
  drafts?: Drafts;
  undelivered?: UndeliveredComment[];
  // Comments this device sent that the instance hasn't acknowledged.
  pending?: PendingComment[];
  // Guests' comments this device sent to the agent, as before a reload.
  guestsSent?: bigint[];
  reports?: DeviceReports;
  // The methods whose calls are answered at once, rather than left to the caller.
  answering?: CallMethod[];
}

const EMPTY_DRAFTS: Drafts = { replies: {}, comments: {} };

const NOTHING: CachedReview = { review: '', revision: 0n, docPath: '', listening: false, ended: false, threads: [], others: [], openedAt: 0 };

const maxOf = (ids: bigint[]) => ids.reduce((a, b) => (a > b ? a : b), 0n);

// The version after latest with edit's range of it replaced, as if nothing changed since its base version:
// the passages after the range move with it, and one it touches is edited.
function applied(latest: DocVersion, { range: { start, end }, newText }: Edit): DocVersion {
  const delta = newText.length - (end - start);
  // A position inside the range stays inside the new text; a passage starting where text is only added moves after it.
  const at = (pos: number, isStart: boolean) =>
    pos < start || (pos === start && !(isStart && start === end)) ? pos : pos >= end ? pos + delta : Math.min(pos, start + newText.length);
  const placements = latest.placements.map((p): ThreadPlacement => {
    if (p.state === PlacementState.DETACHED) return p;
    const moved = { ...p, start: at(p.start, true), end: at(p.end, false) };
    return p.start < end && p.end > start ? { ...moved, state: PlacementState.EDITED } : moved;
  });
  return {
    number: latest.number + 1n,
    hash: '',
    recordedAt: new Date(),
    content: latest.content.slice(0, start) + newText + latest.content.slice(end),
    placements: placements.map((p) => ({ ...p, version: latest.number + 1n })),
  };
}

export class ScriptedReview {
  readonly calls: Call[] = [];
  readonly commands: ReviewCommands;
  readonly versions: DocVersions;
  readonly settings: BrowserSettings;
  readonly share: ShareCommands;
  readonly drafts: DraftStore;
  readonly openFile: (from: string, link: string, noRequest?: boolean) => Promise<FileOutcome>;
  readonly fileVersions: (path: string) => DocVersions;
  readonly openLinked: (path: string) => Promise<LinkedDocOutcome>;
  // What the page gives the screen of a guest, in place of the owner's (ReviewPage.tsx).
  readonly asGuest: Pick<ReviewScreenProps, 'commands' | 'naming' | 'openImage'> & Record<'versions' | 'openFile' | 'fileVersions' | 'openLinked' | 'settings' | 'share', undefined>;
  private live: LiveReview;
  // The other files' latest versions that came in events, by path, and whether each came live.
  private fileDocs?: Record<string, DocVersion>;
  private filesLive?: Record<string, boolean>;
  private filesShown: Record<string, DocVersion>;
  // The other files' versions that came in events, by path and number.
  private keptFiles = new Map<string, Map<bigint, DocVersion>>();
  // Whether anything is known of the review: once deleted, nothing is.
  private known: boolean;
  private status: ReviewStatus;
  private error?: Error;
  private lastShown?: DocVersion;
  private readonly kept = new Map<bigint, DocVersion>();
  private keptSettings: Setting[];
  private keptShare: Share;
  private links = 0;
  private pending: PendingComment[];
  private answered: AnsweredComment[] = [];
  private undelivered: UndeliveredComment[];
  private guestsSent: ReadonlySet<bigint>;
  private seen: SeenComments;
  private reported: DeviceReports;
  private saved: Drafts;
  private deliveries = 0;
  private readonly answering: Set<CallMethod>;
  private readonly listeners = new Set<() => void>();
  private snapshot!: ScriptedState;

  constructor(init: ScriptedInit) {
    const review = structuredClone(init.review ?? NOTHING);
    this.known = !!init.review;
    this.live = { review, docLive: false, threadsLive: false };
    this.status = init.status ?? 'live';
    this.lastShown = 'lastShown' in init ? init.lastShown : review.doc;
    this.filesShown = init.filesShown ?? {};
    for (const v of [...(init.versions ?? []), ...(review.doc ? [review.doc] : [])]) this.kept.set(v.number, v);
    this.keptSettings = init.settings ?? [];
    this.keptShare = structuredClone(init.share ?? { state: { kind: 'not_shared' }, always: [] });
    this.pending = init.pending ?? [];
    this.undelivered = init.undelivered ?? [];
    this.guestsSent = new Set(init.guestsSent);
    this.seen = init.seen ?? {};
    this.reported = init.reports ?? { pending: [], threads: {} };
    this.saved = init.drafts ?? EMPTY_DRAFTS;
    this.answering = new Set(init.answering);
    this.commands = {
      createThread: (anchor, text) => this.sent({ review: this.live.review.review, text, kind: 'thread', anchor }, 'createThread', [anchor, text]),
      createFileThread: (path, anchor, text) =>
        this.sent({ review: this.live.review.review, text, kind: 'thread', anchor, path }, 'createFileThread', [path, anchor, text]),
      reply: (thread, text) => this.sent({ review: this.live.review.review, text, kind: 'reply', thread }, 'reply', [thread, text]),
      resolve: (thread) => this.call('resolve', [thread], (_, o) => this.resolution(thread, { by: 'owner', at: new Date() }, o)),
      reopen: (thread) => this.call('reopen', [thread], (_, o) => this.resolution(thread, undefined, o)),
      markShown: (version) => {
        this.lastShown = version;
        this.emit();
      },
      markFileShown: (path, version) => {
        this.filesShown = { ...this.filesShown, [path]: version };
        this.emit();
      },
      reportRenderProblem: (anchor, block, error) => this.report(anchor, block, error),
      resolveDrawn: (thread) =>
        this.call('resolveDrawn', [thread], (_, o) => {
          this.resolution(thread, { by: 'device', at: new Date() }, o);
          this.disown(thread);
        }),
      disownReported: (thread) => this.call('disownReported', [thread], () => this.disown(thread)),
      editDoc: (edit) => this.call('editDoc', [edit], (value, o) => this.edited(edit, value as EditAnswer | undefined, o)),
      tellAgent: () =>
        this.call('tellAgent', [], (value, o) => {
          const { unreadEdits: unread, revision } = this.live.review;
          const untold = unread && !unread.told;
          if (untold && o.event !== false) this.event({ kind: 'unreadEditsChanged', edits: { ...unread, told: true } });
          return { edits: (value as number | undefined) ?? unread?.count ?? 0, revision: untold ? revision + 1n : revision };
        }),
      sendGuestComments: (comments) => {
        // A moment later, as the cache keeps it: until then the page alone shows them on their way.
        void Promise.resolve().then(() => {
          this.guestsSent = new Set([...this.guestsSent, ...comments]);
          this.emit();
        });
        return this.call(
          'sendGuestComments',
          [comments],
          (_, o) => {
            if (o.event !== false) this.event({ kind: 'guestCommentsSent', comments });
          },
          () => {
            this.guestsSent = new Set([...this.guestsSent].filter((id) => !comments.includes(id)));
            this.emit();
          },
        );
      },
    };
    this.versions = {
      list: () =>
        this.call<DocVersionInfo[]>('listVersions', [], (value) => {
          const infos = (value as DocVersionInfo[] | undefined) ?? [...this.kept.values()].sort((a, b) => (a.number < b.number ? -1 : 1));
          return infos.map(({ number, hash, recordedAt, author }) => ({ number, hash, recordedAt, ...(author && { author }) }));
        }),
      get: (n) =>
        this.call<DocVersion>('getVersion', [n], (value) => {
          const v = (value as DocVersion | undefined) ?? this.kept.get(n);
          if (!v) throw new RequestError(ErrorCode.NOT_FOUND, `no version ${n}`);
          return v;
        }),
    };
    this.settings = {
      get: () => this.call<Setting[]>('getSettings', [], (value) => structuredClone((value as Setting[] | undefined) ?? this.keptSettings)),
      set: (name, value) =>
        this.call<void>('setSetting', [name, value], () => {
          if (!this.keptSettings.some((s) => s.name === name)) throw new RequestError(ErrorCode.UNKNOWN_SETTING, `no setting ${name}`);
          this.keptSettings = this.keptSettings.map((s) => (s.name === name ? { name, value } : s));
          if (name === OWNER_NAME) this.event({ kind: 'ownerNameChanged', ...(value && { name: value as string }) });
        }),
    };
    this.share = {
      get: () => this.call<Share>('getShare', [], (value) => structuredClone((value as Share | undefined) ?? this.keptShare)),
      create: () => this.call<void>('createShare', [], () => this.shares()),
      stop: () => this.call<void>('stopSharing', [], () => this.stops()),
      remove: (guest) => this.call<void>('removeGuest', [guest], () => this.removes(guest)),
      answer: (asking, answer) =>
        this.call<void>('answerGuest', [asking, answer], (_, o) => {
          if (o.event !== false) this.answers(asking, answer);
        }),
    };
    this.openFile = (from, link, noRequest) =>
      this.call<FileOutcome>('openFile', noRequest ? [from, link, true] : [from, link], (value) => {
        if (!value) throw new Error(`no file for ${link} in ${from}`);
        return value as FileOutcome;
      });
    this.fileVersions = (path) => ({
      list: () =>
        this.call<DocVersionInfo[]>('listFileVersions', [path], (value) => {
          const kept = [...(this.keptFiles.get(path)?.values() ?? [])].sort((a, b) => (a.number < b.number ? -1 : 1));
          return ((value as DocVersionInfo[] | undefined) ?? kept).map(({ number, hash, recordedAt, author }) => ({ number, hash, recordedAt, ...(author && { author }) }));
        }),
      get: (n) =>
        this.call<DocVersion>('getFileVersion', [path, n], (value) => {
          const v = (value as DocVersion | undefined) ?? this.keptFiles.get(path)?.get(n);
          if (!v) throw new RequestError(ErrorCode.NOT_FOUND, `no version ${n} of ${path}`);
          return v;
        }),
    });
    this.openLinked = (path) =>
      this.call<LinkedDocOutcome>('openLinked', [path], (value) => {
        if (!value) throw new Error(`no linked doc for ${path}`);
        return value as LinkedDocOutcome;
      });
    let name = init.guestName === undefined ? 'Ana' : (init.guestName ?? undefined);
    const naming: GuestNaming = { name: () => name, keep: (n) => void (name = n) };
    const openImage: DocImages['open'] = (_, link) => this.call<FileOutcome>('openImage', [link], (value) => value as FileOutcome);
    const named = (send: () => Promise<void>) => (name === undefined ? Promise.reject(new NoNameError()) : send());
    const { createThread, reply, markShown } = this.commands;
    this.asGuest = {
      commands: { createThread: (anchor, text) => named(() => createThread(anchor, text)), reply: (thread, text) => named(() => reply(thread, text)), markShown },
      naming,
      openImage,
      versions: undefined,
      openFile: undefined,
      fileVersions: undefined,
      openLinked: undefined,
      settings: undefined,
      share: undefined,
    };
    this.drafts = {
      load: () => Promise.resolve(this.saved),
      save: (d) => void (this.saved = d),
    };
    this.refresh();
  }

  // What the page shows, the same object until something changes: for useSyncExternalStore.
  get state(): ScriptedState {
    return this.snapshot;
  }

  get view(): ReviewView {
    return this.snapshot.view;
  }

  get review(): CachedReview {
    return this.live.review;
  }

  // The drafts the page last saved.
  get savedDrafts(): Drafts {
    return this.saved;
  }

  // The calls of method not settled yet, oldest first.
  waiting(method?: CallMethod): Call[] {
    return this.calls.filter((c) => !c.settled && (!method || c.method === method));
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  // The instance sends e, live unless replayed after a reconnect.
  event(e: InstanceEvent, live = true): void {
    const revision = this.live.review.revision + 1n;
    // A copy, as the review keeps what an event holds and changes it with later ones.
    const full = structuredClone({ ...e, revision }) as Exclude<ReviewEvent, { kind: 'reviewDeleted' }>;
    if (full.kind === 'docChanged') this.kept.set(full.doc.number, full.doc);
    if (full.kind === 'fileChanged') {
      this.fileDocs = { ...this.fileDocs, [full.path]: structuredClone(full.doc) };
      this.filesLive = { ...this.filesLive, [full.path]: live };
      if (!this.keptFiles.has(full.path)) this.keptFiles.set(full.path, new Map());
      this.keptFiles.get(full.path)!.set(full.doc.number, full.doc);
    }
    update(this.live, full, live);
    this.emit();
  }

  // The review is shared, by whichever device of the owner's, through a link of its own.
  shares(): void {
    const link = `https://app.example/v/8/join#link${++this.links}`;
    this.keptShare = { ...this.keptShare, state: { kind: 'shared', link, since: new Date(), guests: [] } };
    this.event({ kind: 'sharingChanged', shared: true });
  }

  stops(): void {
    this.keptShare = { ...this.keptShare, state: { kind: 'not_shared' } };
    this.event({ kind: 'sharingChanged', shared: false });
  }

  // guest is let into the review.
  joins(guest: Guest): void {
    const { state, always } = this.keptShare;
    this.keptShare = {
      state: state.kind === 'shared' ? { ...state, guests: [...state.guests, guest] } : state,
      always: guest.always ? [...always, guest] : always,
    };
    this.event({ kind: 'guestsChanged' });
  }

  // asking waits for the owner's answer, or takes the place of the one with its id.
  asks(asking: Asking): void {
    this.event({ kind: 'guestAsked', asking });
  }

  // The owner answers asking, on whichever device.
  answers({ id, name }: Asking, answer: OwnersAnswer): void {
    this.event({ kind: 'guestAnswered', asking: id, answer });
    if (answer !== 'denied') this.joins({ id, name, always: answer === 'always', since: new Date() });
  }

  removes(id: string): void {
    const { state, always } = this.keptShare;
    const others = (gs: Guest[]) => gs.filter((g) => g.id !== id);
    this.keptShare = { state: state.kind === 'shared' ? { ...state, guests: others(state.guests) } : state, always: others(always) };
    this.event({ kind: 'guestsChanged' });
  }

  // The review as a subscription's snapshot would replace it.
  replace(review: CachedReview): void {
    this.live = { review: structuredClone(review), docLive: false, threadsLive: false };
    this.known = true;
    if (review.doc) this.kept.set(review.doc.number, review.doc);
    this.emit();
  }

  // The review's status; deleted forgets the review.
  setStatus(status: ReviewStatus, error?: Error): void {
    this.status = status;
    if (status === 'deleted') this.known = false;
    this.error = error;
    this.emit();
  }

  // Another tab of this browser sent comment, which this one shows as sending.
  sentElsewhere(comment: PendingComment['comment']): PendingComment {
    const p = { delivery: `d${++this.deliveries}`, comment, after: this.latestComment() };
    this.pending = [...this.pending, p];
    this.emit();
    return p;
  }

  // Every file's.
  private threads(): Thread[] {
    const { threads, files = [] } = this.live.review;
    return [...threads, ...files.flatMap((f) => f.threads)];
  }

  private latestComment(): bigint {
    return maxOf(this.threads().flatMap((t) => t.comments.map((c) => c.id)));
  }

  private call<T>(method: CallMethod, args: unknown[], answer: (value: unknown, o: { event?: boolean }) => T, onFail?: (err: Error) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const settle = (f: () => void) => {
        if (c.settled) throw new Error(`${method} was settled already`);
        c.settled = true;
        f();
      };
      const c: Call = {
        method,
        args,
        settled: false,
        answer: (value, o = {}) =>
          settle(() => {
            try {
              resolve(answer(value, o));
            } catch (err) {
              reject(err as Error);
            }
          }),
        refuse: (code, message) =>
          settle(() => {
            const err = new RequestError(code, message);
            onFail?.(err);
            reject(err);
          }),
        fail: (err) =>
          settle(() => {
            onFail?.(err);
            reject(err);
          }),
      };
      this.calls.push(c);
      if (this.answering.has(method)) c.answer();
    });
  }

  // A comment sent from this device: pending until the instance answers, undelivered if it refuses.
  private sent(comment: PendingComment['comment'], method: 'createThread' | 'createFileThread' | 'reply', args: unknown[]): Promise<void> {
    const p: PendingComment = { delivery: `d${++this.deliveries}`, comment, after: this.latestComment() };
    this.pending = [...this.pending, p];
    this.emit();
    const drop = () => (this.pending = this.pending.filter((q) => q !== p));
    return this.call(
      method,
      args,
      (value, o) => {
        const ids = (value as { thread?: bigint; comment?: bigint } | undefined) ?? {};
        const thread = comment.kind === 'reply' ? comment.thread : (ids.thread ?? maxOf(this.threads().map((t) => t.id)) + 1n);
        const id = ids.comment ?? this.latestComment() + 1n;
        drop();
        this.answered = [...this.answered, { delivery: p.delivery, comment, thread, id }];
        if (o.event === false) return this.emit();
        const by = this.live.review.sharing?.guest ? { author: 'guest' as Author, own: true, waiting: true } : { author: 'owner' as Author };
        const c = { id, thread, ...by, text: comment.text, createdAt: new Date(), pickedUp: false };
        if (comment.kind === 'reply') return this.event({ kind: 'commentAdded', comment: c });
        const { anchor } = comment;
        const placement = { thread, version: anchor.version, state: PlacementState.UNCHANGED, start: anchor.start, end: anchor.end };
        const t: Thread = { id: thread, kind: 'comment', anchor, placement, createdAt: c.createdAt, comments: [c] };
        if (comment.path === undefined) this.event({ kind: 'threadCreated', thread: t });
        else this.event({ kind: 'fileThreadCreated', path: comment.path, thread: t });
      },
      (err) => {
        drop();
        if (err instanceof RequestError) this.undelivered = [...this.undelivered, { delivery: p.delivery, comment, code: err.code, message: err.message }];
        this.emit();
      },
    );
  }

  private resolution(thread: bigint, resolved: Thread['resolved'], o: { event?: boolean }): void {
    if (o.event !== false) this.event({ kind: 'threadUpdated', thread, ...(resolved && { resolved }) });
  }

  private report(anchor: Anchor, block: RenderBlock, error: string): Promise<bigint> {
    this.reported = { ...this.reported, pending: [...this.reported.pending, anchor] };
    this.emit();
    const drop = () => (this.reported = { ...this.reported, pending: this.reported.pending.filter((a) => a !== anchor) });
    return this.call(
      'reportRenderProblem',
      [anchor, block, error],
      (value, o) => {
        const review = this.live.review;
        const id = (value as bigint | undefined) ?? maxOf(review.threads.map((t) => t.id)) + 1n;
        drop();
        this.reported = { ...this.reported, threads: { ...this.reported.threads, [id.toString()]: { version: anchor.version, opened: true } } };
        if (o.event === false) {
          this.emit();
          return id;
        }
        const device = THIS_DEVICE;
        const at = new Date();
        const c = { id: this.latestComment() + 1n, thread: id, author: 'device' as Author, device, text: error, createdAt: at, pickedUp: false };
        const placement = { thread: id, version: anchor.version, state: PlacementState.UNCHANGED, start: anchor.start, end: anchor.end };
        this.event({ kind: 'threadCreated', thread: { id, kind: 'render_problem', reporter: device, anchor, placement, createdAt: at, comments: [c] } });
        return id;
      },
      () => {
        drop();
        this.emit();
      },
    );
  }

  // The instance's answer to the owner's edit, with the events it sends for it.
  private edited(edit: Edit, answer: EditAnswer = { kind: 'saved' }, o: { event?: boolean }): EditOutcome {
    const review = this.live.review;
    const latest = review.doc;
    if (answer.kind === 'conflict') {
      return { kind: 'conflict', version: answer.version ?? latest?.number ?? 0n, range: answer.range ?? edit.range };
    }
    if (answer.kind === 'sentToAgent') {
      const thread = answer.thread ?? maxOf(review.threads.map((t) => t.id)) + 1n;
      const { start, end } = edit.range;
      const anchor = answer.anchor ?? { version: latest?.number ?? 0n, start, end, quote: latest?.content.slice(start, end) ?? '' };
      if (o.event !== false) {
        const placement = { thread, version: anchor.version, state: PlacementState.UNCHANGED, start: anchor.start, end: anchor.end };
        const conflict = { base: edit.oldText, mine: edit.newText, theirs: anchor.quote };
        this.event({
          kind: 'threadCreated',
          thread: { id: thread, kind: 'edit_conflict', conflict, pickedUp: false, anchor, placement, createdAt: new Date(), comments: [] },
        });
      }
      return { kind: 'sentToAgent', thread };
    }
    if (!answer.version && !latest) throw new RequestError(ErrorCode.FAILED_PRECONDITION, 'the doc has no version to edit');
    const version: DocVersion = {
      author: { by: 'owner', device: THIS_DEVICE },
      ...(answer.version ?? applied(latest!, edit)),
    };
    if (o.event !== false) {
      this.event({ kind: 'docChanged', doc: version });
      if (edit.resolves !== undefined) this.event({ kind: 'threadUpdated', thread: edit.resolves, resolved: { by: 'owner', at: new Date() } });
      this.event({ kind: 'unreadEditsChanged', edits: { count: (review.unreadEdits?.count ?? 0) + 1, told: false } });
    }
    return { kind: 'saved', version: version.number };
  }

  private disown(thread: bigint): void {
    const t = this.reported.threads[thread.toString()];
    if (t) this.reported = { ...this.reported, threads: { ...this.reported.threads, [thread.toString()]: { ...t, opened: false } } };
    this.emit();
  }

  private refresh(): void {
    const { review, docLive, threadsLive, filesReplaced, docReplaced, shareNews } = this.live;
    const view: ReviewView = {
      review: this.known ? structuredClone(review) : undefined,
      lastShown: this.lastShown,
      docLive,
      threadsLive,
      status: this.status,
      error: this.error,
      // No file waits for the owner.
      access: { waiting: [], answered: {} },
      fileDocs: this.fileDocs,
      filesLive: this.filesLive,
      filesReplaced,
      docReplaced,
      filesShown: this.filesShown,
      shareNews,
    };
    const device: DeviceComments = {
      pending: this.pending,
      answered: this.answered,
      undelivered: this.undelivered,
      guestsSent: this.guestsSent,
      seen: this.seen,
      // A moment later, as the cache records it: the page takes what an opened thread shows before.
      markSeen: (thread, comment) =>
        void Promise.resolve().then(() => {
          const key = thread.toString();
          if ((this.seen[key] ?? 0n) >= comment) return;
          this.seen = { ...this.seen, [key]: comment };
          this.emit();
        }),
      dismissUndelivered: (u) => {
        this.undelivered = this.undelivered.filter((d) => d.delivery !== u.delivery);
        this.emit();
      },
    };
    this.snapshot = { view, device, reports: this.reported };
  }

  private emit(): void {
    this.refresh();
    for (const l of this.listeners) l();
  }
}
