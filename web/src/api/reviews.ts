// Following a review: its state, then every change as an event in the
// review's revision sequence, and the versions of its files. The Go side is internal/reviews.
import { create } from '@bufbuild/protobuf';
import { anyIs, AnySchema, anyUnpack, timestampDate, type Any } from '@bufbuild/protobuf/wkt';

import { agentName } from '../agentName';
import { AccessAnswered_Answer, AccessAnsweredSchema } from '../protogen/shit/app/v1/access_pb';
import { AppService } from '../protogen/shit/app/v1/api_pb';
import { UnreadEditsChangedSchema, type UnreadEdits as UnreadEditsMessage } from '../protogen/shit/app/v1/edit_pb';
import { ErrorCode, type Event } from '../protogen/shit/app/v1/envelope_pb';
import {
  AgentWarningChangedSchema,
  DocChangedSchema,
  FileChangedSchema,
  ListeningChangedSchema,
  ReviewConnectedSchema,
  ReviewDeletedSchema,
  ReviewEndedSchema,
  type DocVersion as DocVersionMessage,
  type DocVersionInfo as DocVersionInfoMessage,
  type ReviewFile as ReviewFileMessage,
  type ReviewSnapshot as ReviewSnapshotMessage,
  type SubscribeReviewResponse,
} from '../protogen/shit/app/v1/review_pb';
import {
  AsksOwnerChangedSchema,
  GuestAnsweredSchema,
  GuestAskedSchema,
  GuestCommentsSentSchema,
  GuestJoinedSchema,
  GuestRemovedSchema,
  OwnerNameChangedSchema,
  SendsOnArrivalChangedSchema,
  SharingChangedSchema,
  type Sharing as SharingMessage,
} from '../protogen/shit/app/v1/share_pb';
import {
  Author as AuthorMessage,
  CommentAddedSchema,
  CommentPickedUpSchema,
  FileThreadCreatedSchema,
  ThreadCreatedSchema,
  ThreadUpdatedSchema,
  type Passage as PassageMessage,
} from '../protogen/shit/app/v1/thread_pb';
import { declared, NewerAnswerError, NotConnectedError, RequestError, type Client } from './client';
import { accessRequest, type AccessRequest } from './files';
import { asking, guestAnswer, type Asking, type GuestAnswer } from './share';
import {
  author,
  comment,
  device,
  passagePlacement,
  personName,
  resolution,
  thread,
  threadPlacement,
  type Author,
  type Comment,
  type Device,
  type Passage,
  type PassagePlacement,
  type Thread,
  type ThreadPlacement,
} from './threads';

export const SubscribeReview = declared(AppService.method.subscribeReview);
export const UnsubscribeReview = declared(AppService.method.unsubscribeReview);
export const SetReviewVisibility = declared(AppService.method.setReviewVisibility);
export const ListDocVersions = declared(AppService.method.listDocVersions);
export const GetDocVersion = declared(AppService.method.getDocVersion);
export const ListFileVersions = declared(AppService.method.listFileVersions);
export const GetFileVersion = declared(AppService.method.getFileVersion);

export interface DocVersionInfo {
  // Assigned by the instance, in sequence per review, from 1.
  number: bigint;
  // The content's SHA-256, lowercase hex.
  hash: string;
  recordedAt: Date;
  // Unset for the file, whoever wrote it, usually the agent; the owner, with the paired browser they saved
  // from, for an edit.
  author?: { by: Author; device?: Device };
}

export interface DocVersion extends DocVersionInfo {
  // Decoded as UTF-8, with invalid bytes replaced.
  content: string;
  // Where each thread is in this version.
  placements: ThreadPlacement[];
}

export interface ReviewSnapshot {
  revision: bigint;
  // The shared doc's path as the owner sees it: from the review's root inside it, ~/… or absolute outside.
  docPath: string;
  // The latest version the instance recorded.
  doc?: DocVersion;
  // Set while the doc can't be read, saying why; doc is then the last version that could.
  unavailable?: string;
  listening: boolean;
  // No agent is connected: the sharing session ended, and no agent took the review up since.
  ended: boolean;
  // This shit keeps an ended review open; a released one
  // leaves it unset, and its ended review is read-only.
  staysOpen: boolean;
  // Set while the agent runs an integration of another version than the instance, saying what to do.
  agentWarning?: string;
  // The agent's name, shown on its comments and activity; unset when the harness gave none.
  agentName?: string;
  // Oldest first, each with its placement in doc.
  threads: Thread[];
  // Unset from a shit that sends none, and in an entry an app cached before it knew them.
  bounds?: ContentBounds;
  // This shit takes the owner's edits and Tell the agent; without it the page
  // offers neither.
  takesEdits: boolean;
  // Unset while there are none.
  unreadEdits?: UnreadEdits;
  // The review's files other than the shared doc, in the order they joined it as the owner opened them;
  // doc, unavailable and threads are the shared doc's alone.
  files: ReviewFile[];
  // Every file's, each where it is in its file's latest version: a comment on any file may link any of
  // them. Empty from a shit that sends none.
  passages: Passage[];
  // This shit shares reviews; without it the page offers no sharing.
  takesShares: boolean;
  // Unset from a shit that sends none.
  sharing?: Sharing;
}

// What every page of the review knows of its sharing. The link and who is let in aren't in it: getShare
// (share.ts) answers them, for the Share dialog alone.
export interface Sharing {
  // Whether the connection is a guest's, rather than one of the owner's browsers.
  guest: boolean;
  shared: boolean;
  // Whether the owner is asked about each guest; when not, whoever has the link gets in. Not told to a guest.
  asksOwner: boolean;
  // Whether guests' comments go to the agent as they arrive, rather than when the owner sends them. Not told to a
  // guest.
  sendsOnArrival: boolean;
  // Unset while the owner has none.
  ownerName?: string;
  // Who waits for the owner's answer, who asked first first; unset while nobody does. Not told to a guest.
  asking?: Asking[];
}

// A file of the review other than the shared doc, without its content, which comes with OpenFile, a
// fileChanged event and getFileVersion.
export interface ReviewFile {
  // As OpenFile answered it, which names it in every request and event about it.
  path: string;
  // Its latest version the instance recorded.
  version?: DocVersionInfo;
  // Set while it can't be read, saying why; version is then the last that could.
  unavailable?: string;
  // Oldest first, each with its placement in version.
  threads: Thread[];
}

// The owner's edits the agent hasn't picked up.
export interface UnreadEdits {
  count: number;
  // The owner told the agent about every one of them; a later edit unsets it.
  told: boolean;
}

// How long what the owner sends may be, in UTF-16 code units, as the instance counts them; 0 when the
// instance gave no bound.
export interface ContentBounds {
  comment: number;
  // A new thread's.
  quote: number;
}

// An event of the review, in its revision sequence. passages is unset when there are none: a new version's
// are all of its file's, and a comment's are those it made, of the file its thread is on.
export type ReviewEvent = { revision: bigint } & (
  | { kind: 'docChanged'; doc: DocVersion; passages?: PassagePlacement[] }
  | { kind: 'docUnavailable'; reason: string }
  | { kind: 'listeningChanged'; listening: boolean }
  // Empty once there is none.
  | { kind: 'agentWarningChanged'; warning: string }
  | { kind: 'reviewEnded' }
  // An agent took the ended review up again; only a shit that sets staysOpen sends it.
  | { kind: 'reviewConnected' }
  // The instance no longer has the review; delivered whatever its revision.
  | { kind: 'reviewDeleted' }
  | { kind: 'threadCreated'; thread: Thread; passages?: PassagePlacement[] }
  // The same of a file other than the shared doc, by its path; the first change of a file says it joined
  // the review. threadUpdated, commentAdded and commentPickedUp name its threads as any.
  | { kind: 'fileChanged'; path: string; doc: DocVersion; passages?: PassagePlacement[] }
  | { kind: 'fileUnavailable'; path: string; reason: string }
  | { kind: 'fileThreadCreated'; path: string; thread: Thread; passages?: PassagePlacement[] }
  // A thread resolved, or reopened when resolved is unset.
  | { kind: 'threadUpdated'; thread: bigint; resolved?: Thread['resolved'] }
  | { kind: 'commentAdded'; comment: Comment; passages?: PassagePlacement[] }
  // The agent picked up these owner comments and edit-conflict threads.
  | { kind: 'commentPickedUp'; comments: bigint[]; threads: bigint[] }
  // These comments of guests were sent to the agent, and no longer wait.
  | { kind: 'guestCommentsSent'; comments: bigint[] }
  // Unset once the owner has none.
  | { kind: 'ownerNameChanged'; name?: string }
  | { kind: 'sharingChanged'; shared: boolean }
  // Someone was let in, or no longer is: getShare answers who is.
  | { kind: 'guestsChanged' }
  // Someone asks to join, or changed the name they wait under: it takes the place of the asking with its id.
  | { kind: 'guestAsked'; asking: Asking }
  // An asking no longer waits; unknown also for one that ended without the owner's answer.
  | { kind: 'guestAnswered'; asking: string; answer: GuestAnswer }
  | { kind: 'asksOwnerChanged'; asksOwner: boolean }
  | { kind: 'sendsOnArrivalChanged'; sendsOnArrival: boolean }
  // Unset once there are none.
  | { kind: 'unreadEditsChanged'; edits?: UnreadEdits }
  // An access request of the review was answered or expired, whichever browser asked.
  | { kind: 'accessAnswered'; id: string; number: number; path: string; answer: AccessAnswer }
  // An event this client doesn't know.
  | { kind: 'other'; payload: Any }
);

const utf8 = new TextDecoder();

export function versionInfo(m: DocVersionInfoMessage | undefined): DocVersionInfo {
  const v: DocVersionInfo = { number: m?.number ?? 0n, hash: m?.hash ?? '', recordedAt: m?.recordedAt ? timestampDate(m.recordedAt) : new Date(0) };
  if (m?.author) v.author = { by: author(m.author), ...(m.author === AuthorMessage.OWNER && { device: device(m.device) }) };
  return v;
}

function docVersion(m: DocVersionMessage): DocVersion {
  return {
    ...versionInfo(m.info),
    content: utf8.decode(m.content),
    placements: m.placements.map(threadPlacement),
  };
}

function made(passages: PassageMessage[]): { passages?: PassagePlacement[] } {
  return passages.length ? { passages: passages.map(passagePlacement) } : {};
}

function snapshot(m: ReviewSnapshotMessage): ReviewSnapshot {
  return {
    revision: m.revision,
    docPath: m.docPath,
    doc: m.doc && docVersion(m.doc),
    unavailable: m.unavailable?.reason,
    listening: m.listening,
    ended: m.ended,
    staysOpen: m.staysOpen,
    agentWarning: m.agentWarning || undefined,
    agentName: agentName(m.agentName),
    threads: m.threads.map(thread),
    bounds: m.bounds && { comment: m.bounds.comment, quote: m.bounds.quote },
    takesEdits: m.takesEdits,
    unreadEdits: unreadEdits(m.unreadEdits),
    files: m.files.map(reviewFile),
    passages: [
      ...(m.doc?.passages ?? []).map(passagePlacement),
      ...m.files.flatMap((f) => f.passages.map((p) => ({ ...passagePlacement(p), path: f.path }))),
    ],
    takesShares: m.takesShares,
    sharing: sharing(m.sharing),
  };
}

function sharing(m: SharingMessage | undefined): Sharing | undefined {
  if (!m) return undefined;
  const ownerName = personName(m.ownerName);
  return { guest: m.guest, shared: m.shared, asksOwner: m.asksOwner, sendsOnArrival: m.sendsOnArrival, ...(ownerName && { ownerName }), ...(m.asking.length > 0 && { asking: m.asking.map(asking) }) };
}

function reviewFile(m: ReviewFileMessage): ReviewFile {
  return {
    path: m.path,
    ...(m.version && { version: versionInfo(m.version) }),
    ...(m.unavailable && { unavailable: m.unavailable.reason }),
    threads: m.threads.map(thread),
  };
}

function unreadEdits(m: UnreadEditsMessage | undefined): UnreadEdits | undefined {
  return m?.count ? { count: m.count, told: m.told } : undefined;
}

// Whether the review takes no more comments: it ended, and its shit doesn't keep it open. An entry
// cached before the app knew staysOpen reads as a released shit's until a snapshot says otherwise.
export function readOnly(r: { ended: boolean; staysOpen?: boolean }): boolean {
  return r.ended && !r.staysOpen;
}

export function reviewEvent(e: Event): ReviewEvent {
  const { revision } = e;
  const payload = e.payload ?? create(AnySchema);
  if (anyIs(payload, DocChangedSchema)) {
    const { change } = anyUnpack(payload, DocChangedSchema)!;
    switch (change.case) {
      case 'version':
        return { revision, kind: 'docChanged', doc: docVersion(change.value), ...made(change.value.passages) };
      case 'unavailable':
        return { revision, kind: 'docUnavailable', reason: change.value.reason };
    }
  }
  if (anyIs(payload, FileChangedSchema)) {
    const { path, change } = anyUnpack(payload, FileChangedSchema)!;
    switch (change.case) {
      case 'version':
        return { revision, kind: 'fileChanged', path, doc: docVersion(change.value), ...made(change.value.passages) };
      case 'unavailable':
        return { revision, kind: 'fileUnavailable', path, reason: change.value.reason };
    }
  }
  if (anyIs(payload, FileThreadCreatedSchema)) {
    const { path, thread: t, passages } = anyUnpack(payload, FileThreadCreatedSchema)!;
    if (t) return { revision, kind: 'fileThreadCreated', path, thread: thread(t), ...made(passages) };
  }
  if (anyIs(payload, ListeningChangedSchema)) {
    return { revision, kind: 'listeningChanged', listening: anyUnpack(payload, ListeningChangedSchema)!.listening };
  }
  if (anyIs(payload, AgentWarningChangedSchema)) {
    return { revision, kind: 'agentWarningChanged', warning: anyUnpack(payload, AgentWarningChangedSchema)!.warning };
  }
  if (anyIs(payload, ReviewEndedSchema)) return { revision, kind: 'reviewEnded' };
  if (anyIs(payload, ReviewConnectedSchema)) return { revision, kind: 'reviewConnected' };
  if (anyIs(payload, ReviewDeletedSchema)) return { revision, kind: 'reviewDeleted' };
  if (anyIs(payload, ThreadCreatedSchema)) {
    const { thread: t, passages } = anyUnpack(payload, ThreadCreatedSchema)!;
    if (t) return { revision, kind: 'threadCreated', thread: thread(t), ...made(passages) };
  }
  if (anyIs(payload, ThreadUpdatedSchema)) {
    const u = anyUnpack(payload, ThreadUpdatedSchema)!;
    const resolved = resolution(u.resolvedBy, u.resolvedAt);
    return { revision, kind: 'threadUpdated', thread: u.thread, ...(resolved && { resolved }) };
  }
  if (anyIs(payload, CommentAddedSchema)) {
    const { comment: c, passages } = anyUnpack(payload, CommentAddedSchema)!;
    if (c) return { revision, kind: 'commentAdded', comment: comment(c), ...made(passages) };
  }
  if (anyIs(payload, CommentPickedUpSchema)) {
    const { comments, threads } = anyUnpack(payload, CommentPickedUpSchema)!;
    return { revision, kind: 'commentPickedUp', comments, threads };
  }
  if (anyIs(payload, GuestCommentsSentSchema)) {
    return { revision, kind: 'guestCommentsSent', comments: anyUnpack(payload, GuestCommentsSentSchema)!.comments };
  }
  if (anyIs(payload, OwnerNameChangedSchema)) {
    const name = personName(anyUnpack(payload, OwnerNameChangedSchema)!.name);
    return { revision, kind: 'ownerNameChanged', ...(name && { name }) };
  }
  if (anyIs(payload, SharingChangedSchema)) return { revision, kind: 'sharingChanged', shared: anyUnpack(payload, SharingChangedSchema)!.shared };
  if (anyIs(payload, GuestJoinedSchema) || anyIs(payload, GuestRemovedSchema)) return { revision, kind: 'guestsChanged' };
  if (anyIs(payload, GuestAskedSchema)) {
    const { asking: a } = anyUnpack(payload, GuestAskedSchema)!;
    if (a) return { revision, kind: 'guestAsked', asking: asking(a) };
  }
  if (anyIs(payload, GuestAnsweredSchema)) {
    const { asking, answer } = anyUnpack(payload, GuestAnsweredSchema)!;
    return { revision, kind: 'guestAnswered', asking, answer: guestAnswer(answer) };
  }
  if (anyIs(payload, AsksOwnerChangedSchema)) {
    return { revision, kind: 'asksOwnerChanged', asksOwner: anyUnpack(payload, AsksOwnerChangedSchema)!.asksOwner };
  }
  if (anyIs(payload, SendsOnArrivalChangedSchema)) {
    return { revision, kind: 'sendsOnArrivalChanged', sendsOnArrival: anyUnpack(payload, SendsOnArrivalChangedSchema)!.sendsOnArrival };
  }
  if (anyIs(payload, UnreadEditsChangedSchema)) {
    const edits = unreadEdits(anyUnpack(payload, UnreadEditsChangedSchema)!.edits);
    return { revision, kind: 'unreadEditsChanged', ...(edits && { edits }) };
  }
  if (anyIs(payload, AccessAnsweredSchema)) {
    const { id, number, path, answer } = anyUnpack(payload, AccessAnsweredSchema)!;
    return { revision, kind: 'accessAnswered', id, number, path, answer: accessAnswer(answer) };
  }
  return { revision, kind: 'other', payload };
}

// unknown: an answer a newer shit of the line may send.
export type AccessAnswer = 'approved' | 'denied' | 'expired' | 'unknown';

export function accessAnswer(a: AccessAnswered_Answer): AccessAnswer {
  switch (a) {
    case AccessAnswered_Answer.APPROVED:
      return 'approved';
    case AccessAnswered_Answer.DENIED:
      return 'denied';
    case AccessAnswered_Answer.EXPIRED:
      return 'expired';
    default:
      return 'unknown';
  }
}

// What the instance answered SubscribeReview with: the review's state, or the events missed since the
// revision asked for, each with the review's revision after it, and either with the access requests
// waiting then. The events come with sharing as it is now, and whether this shit shares, since a change of
// either may have none. newer: an answer this app doesn't know, which a newer shit of its line may give;
// following the review then takes a newer app.
export type SubscribeAnswer =
  | { kind: 'snapshot'; snapshot: ReviewSnapshot; revision: bigint; accessRequests: AccessRequest[] }
  | { kind: 'events'; events: ReviewEvent[]; revision: bigint; accessRequests: AccessRequest[]; takesShares: boolean; sharing?: Sharing }
  | { kind: 'newer' };

export function subscribeAnswer(res: SubscribeReviewResponse): SubscribeAnswer {
  switch (res.state.case) {
    case 'snapshot':
      return {
        kind: 'snapshot',
        snapshot: snapshot(res.state.value),
        revision: res.state.value.revision,
        accessRequests: res.state.value.accessRequests.map(accessRequest),
      };
    case 'events':
      return {
        kind: 'events',
        events: res.state.value.events.map(reviewEvent),
        revision: res.state.value.revision,
        accessRequests: res.state.value.accessRequests.map(accessRequest),
        takesShares: res.state.value.takesShares,
        sharing: sharing(res.state.value.sharing),
      };
    default:
      return { kind: 'newer' };
  }
}

// A review this device follows. What the instance answered comes first: a snapshot, or the events
// missed since the revision asked for, then events, which listen delivers in order and once each.
export class ReviewSubscription {
  // The review's state, when the instance's last answer was one: without sinceRevision, or when the
  // events after it were no longer kept.
  snapshot?: ReviewSnapshot;
  // The instance answered in a way this app doesn't know (SubscribeAnswer, or NewerAnswerError): nothing
  // else is set, and no event is delivered.
  newer = false;
  // The events to apply after the snapshot, or after the revision asked for, in order. The doc changes
  // among the events the instance kept are folded into one, for the latest version, followed by
  // docUnavailable when the doc became unreadable after it.
  readonly events: ReviewEvent[] = [];
  // The review's access requests waiting when the instance answered, oldest first; kept in the instance's
  // memory, so not cached with the review. One the page waits on that isn't here ended unheard: answered
  // while it wasn't following, or gone with a restart.
  accessRequests: AccessRequest[] = [];
  // The review's sharing, and whether this shit shares, when the instance answered with events.
  sharing?: Sharing;
  takesShares = false;
  private last = 0n;
  private pending: ReviewEvent[] = [];
  private listener?: (e: ReviewEvent) => void;
  // The events that came while an answer is awaited, which it may cover.
  private held?: Event[];
  private stopListening: () => void = () => {};
  private closed = false;

  private constructor(
    private readonly client: Client,
    private readonly review: string,
  ) {}

  // Subscribes to the review. Rejects with a RequestError (NOT_FOUND for an unknown or deleted review)
  // or NotConnectedError, as any query.
  static async open(client: Client, review: string, sinceRevision?: bigint): Promise<ReviewSubscription> {
    const sub = new ReviewSubscription(client, review);
    sub.stopListening = client.subscribe({ kind: { case: 'review', value: review } }, (e) => {
      if (sub.held) sub.held.push(e);
      else sub.receive(reviewEvent(e));
    });
    try {
      await sub.ask(sinceRevision);
    } catch (err) {
      sub.stopListening();
      throw err;
    }
    if (sub.newer) sub.stopListening();
    return sub;
  }

  // Asks the instance again for the events after the last one received, which keeps the subscription:
  // snapshot, newer and events are then its answer, as open sets them, and the events after it wait for
  // listen to be called again. Rejects as open does, after which the subscription is to be closed.
  async catchUp(): Promise<void> {
    this.listener = undefined;
    await this.ask(this.last);
  }

  private async ask(sinceRevision: bigint | undefined): Promise<void> {
    const held: Event[] = [];
    this.held = held;
    let answer: SubscribeAnswer;
    try {
      answer = subscribeAnswer(await this.client.request(SubscribeReview, { review: this.review, sinceRevision }));
    } catch (err) {
      if (!(err instanceof NewerAnswerError)) throw err;
      answer = { kind: 'newer' };
    } finally {
      this.held = undefined;
    }
    this.snapshot = undefined;
    this.sharing = undefined;
    this.events.splice(0);
    if (answer.kind === 'newer') {
      this.newer = true;
      return;
    }
    if (answer.kind === 'snapshot') this.snapshot = answer.snapshot;
    else {
      this.events.push(...answer.events);
      this.sharing = answer.sharing;
      this.takesShares = answer.takesShares;
    }
    this.accessRequests = answer.accessRequests;
    this.last = answer.revision;
    // Those the answer covers are dropped.
    for (const e of held) this.receive(reviewEvent(e), this.events);
  }

  // The revision of the last event received, or of the answer.
  get revision(): bigint {
    return this.last;
  }

  // Calls listener with each event after the answer, starting with those that came meanwhile.
  listen(listener: (e: ReviewEvent) => void): void {
    this.listener = listener;
    for (const e of this.pending.splice(0)) listener(e);
  }

  // Tells the instance whether the page shows the review, so it notifies only while none does.
  // The subscription starts shown. Without a connection there
  // is nothing to tell: the next one subscribes again.
  async setVisible(visible: boolean): Promise<void> {
    if (this.closed) return;
    try {
      await this.client.request(SetReviewVisibility, { review: this.review, visible });
    } catch (err) {
      if (!(err instanceof NotConnectedError)) throw err;
    }
  }

  // Stops the events, and asks the instance to stop sending them if connected.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopListening();
    try {
      await this.client.request(UnsubscribeReview, { review: this.review });
    } catch (err) {
      // Without a connection there is nothing to stop; the instance forgot the review if it's gone.
      if (!(err instanceof NotConnectedError) && !(err instanceof RequestError && err.code === ErrorCode.NOT_FOUND)) throw err;
    }
  }

  private receive(e: ReviewEvent, into?: ReviewEvent[]): void {
    if (e.kind !== 'reviewDeleted') {
      if (e.revision <= this.last) return;
      this.last = e.revision;
    }
    if (into) into.push(e);
    else if (this.listener) this.listener(e);
    else this.pending.push(e);
  }
}

export function subscribeReview(client: Client, review: string, sinceRevision?: bigint): Promise<ReviewSubscription> {
  return ReviewSubscription.open(client, review, sinceRevision);
}

// Every version of the review's shared doc the instance recorded, oldest first.
export async function listDocVersions(client: Client, review: string): Promise<DocVersionInfo[]> {
  const { versions } = await client.request(ListDocVersions, { review });
  return versions.map(versionInfo);
}

// A version of the review's shared doc, with the threads' placements in it. Rejects with NOT_FOUND for
// an unknown review or version.
export async function getDocVersion(client: Client, review: string, version: bigint): Promise<DocVersion> {
  const { version: v } = await client.request(GetDocVersion, { review, version });
  if (!v) throw new RequestError(ErrorCode.INTERNAL, 'GetDocVersion answered without a version');
  return docVersion(v);
}

// listDocVersions for the file of the review at path, other than the shared doc. Rejects with NOT_FOUND
// for an unknown review or file, and UNKNOWN_METHOD from a shit older than files of a review
// (lacksMethod).
export async function listFileVersions(client: Client, review: string, path: string): Promise<DocVersionInfo[]> {
  const { versions } = await client.request(ListFileVersions, { review, path });
  return versions.map(versionInfo);
}

// getDocVersion for the file of the review at path, other than the shared doc. Rejects as listFileVersions
// does, and with NOT_FOUND for a version that isn't the file's.
export async function getFileVersion(client: Client, review: string, path: string, version: bigint): Promise<DocVersion> {
  const { version: v } = await client.request(GetFileVersion, { review, path, version });
  if (!v) throw new RequestError(ErrorCode.INTERNAL, 'GetFileVersion answered without a version');
  return docVersion(v);
}
