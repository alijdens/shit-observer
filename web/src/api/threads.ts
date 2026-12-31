// Comment threads on a review's files: the owner's commands, which
// travel as deliveries and take effect once, and the threads, comments and placements the instance sends
// as the review's events.
// The Go side is internal/reviews.
import type { DescMessage } from '@bufbuild/protobuf';
import { anyIs, anyUnpack, timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';

import { AppService } from '../protogen/shit/app/v1/api_pb';
import type { Request, Response } from '../protogen/shit/app/v1/envelope_pb';
import {
  Author as AuthorMessage,
  CreateFileThreadRequestSchema,
  CreateFileThreadResponseSchema,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  PlacementState,
  RenderBlock as RenderBlockMessage,
  ReplyRequestSchema,
  ReplyResponseSchema,
  ReportRenderProblemRequestSchema,
  ReportRenderProblemResponseSchema,
  ThreadKind as ThreadKindMessage,
  type Anchor as AnchorMessage,
  type Comment as CommentMessage,
  type Device as DeviceMessage,
  type Passage as PassageMessage,
  type Thread as ThreadMessage,
  type ThreadPlacement as ThreadPlacementMessage,
} from '../protogen/shit/app/v1/thread_pb';
import { oneLine } from '../agentName';
import type { RenderBlock } from '../frame/messages';
import { declared, RequestError, type Client, type Method } from './client';
import { EditDoc, TellAgent } from './edits';
import { SendGuestComments } from './share';

export { PlacementState };

export const CreateThread = declared(AppService.method.createThread);
export const CreateFileThread = declared(AppService.method.createFileThread);
export const Reply = declared(AppService.method.reply);
export const ReportRenderProblem = declared(AppService.method.reportRenderProblem);
export const ResolveThread = declared(AppService.method.resolveThread);
export const ReopenThread = declared(AppService.method.reopenThread);

// guest: someone the owner let in through the review's share link, never the owner's words.
// device: a device's report of a block it couldn't draw, never
// the owner's words either. unknown, here and in ThreadKind: a value this app doesn't know, which a newer
// shit of its line may send; it is never read as another.
export type Author = 'owner' | 'agent' | 'device' | 'guest' | 'unknown';

// comment: the owner's conversation with the agent. render_problem: devices' reports of a block they
// couldn't draw. edit_conflict: the owner's edit the agent merges, which
// only a shit that takes edits opens.
export type ThreadKind = 'comment' | 'render_problem' | 'edit_conflict' | 'unknown';

// Whether this app knows what a placement state says of its passage.
export function knownPlacement(s: PlacementState): boolean {
  return s !== PlacementState.UNSPECIFIED && PlacementState[s] !== undefined;
}

// A paired browser as it was when it wrote. description says what browser it is ("Chrome on Android");
// the browser wrote it, so it's shown as text.
export interface Device {
  id: string;
  description: string;
}

// The passage a thread was made on. Offsets are UTF-16 code units of the version's markdown source, as
// JavaScript strings count.
export interface Anchor {
  version: bigint;
  start: number;
  end: number;
  // The range's source text, as in the file.
  quote: string;
}

// Where a thread is in one doc version, drawn only on that version.
export interface ThreadPlacement {
  thread: bigint;
  version: bigint;
  state: PlacementState;
  // Both 0 when detached.
  start: number;
  end: number;
  // A detached thread's: the source offset where its passage was lost. It marks no text. Unset for a
  // placed thread, and for one detached since its creation.
  at?: number;
}

// A passage the agent's comments link by its id, which no thread or comment shares its numbering with, and
// where it is in its file's latest version, drawn only on that version.
export interface PassagePlacement {
  id: bigint;
  version: bigint;
  state: PlacementState;
  // Both 0 when detached.
  start: number;
  end: number;
  // As a ThreadPlacement's.
  at?: number;
}

// A review's passage, of the file at path, or of the shared doc when unset.
export interface Passage extends PassagePlacement {
  path?: string;
}

export interface Comment {
  id: bigint;
  thread: bigint;
  author: Author;
  // Plain text, never to be rendered as HTML.
  text: string;
  createdAt: Date;
  // Whether the agent picked up this owner or guest comment, or device report; false for the agent's.
  pickedUp: boolean;
  // A device report's device.
  device?: Device;
  // A guest's: the name it came with, which the guest typed; whether it waits for the owner to send it to the
  // agent, which a guest is told of its own alone; and whether this browser's guest wrote it.
  guestName?: string;
  waiting?: boolean;
  own?: boolean;
  // A guest's whose sending this device heard of: the thread's latest comment then, which no message says.
  sentAfter?: bigint;
}

// The longest name an instance takes of a person.
export const MAX_PERSON_NAME = 60;

// The name of the owner or a guest from what an instance sent, or undefined when there is none.
export const personName = (v: unknown): string | undefined => oneLine(v, MAX_PERSON_NAME);

// The owner's edit that conflicted, as its edit-conflict thread holds it.
export interface EditConflictTexts {
  // The passage as the owner started editing it.
  base: string;
  // The owner's text.
  mine: string;
  // The passage when the edit conflicted.
  theirs: string;
}

export interface Thread {
  id: bigint;
  kind: ThreadKind;
  // A render problem's: the device whose report opened it, the only one that resolves it as the device.
  reporter?: Device;
  // An edit conflict's texts, and whether the agent picked it up, as a comment's pickedUp says, since the
  // thread starts with no comment.
  conflict?: EditConflictTexts;
  pickedUp?: boolean;
  // In a thread the instance never placed, start and end are 0.
  anchor: Anchor;
  // Where the thread is in the review's latest doc version.
  placement?: ThreadPlacement;
  createdAt: Date;
  // Set while resolved.
  resolved?: { by: Author; at: Date };
  // Oldest first.
  comments: Comment[];
}

function date(t: Timestamp | undefined): Date {
  return t ? timestampDate(t) : new Date(0);
}

const AUTHORS: ReadonlyMap<AuthorMessage, Author> = new Map([
  [AuthorMessage.OWNER, 'owner'],
  [AuthorMessage.AGENT, 'agent'],
  [AuthorMessage.DEVICE, 'device'],
  [AuthorMessage.GUEST, 'guest'],
]);

const KINDS: ReadonlyMap<ThreadKindMessage, ThreadKind> = new Map([
  [ThreadKindMessage.COMMENT, 'comment'],
  [ThreadKindMessage.RENDER_PROBLEM, 'render_problem'],
  [ThreadKindMessage.EDIT_CONFLICT, 'edit_conflict'],
]);

export function author(a: AuthorMessage): Author {
  return AUTHORS.get(a) ?? 'unknown';
}

export function device(m: DeviceMessage | undefined): Device | undefined {
  return m && { id: m.id, description: m.description };
}

export function threadPlacement(m: ThreadPlacementMessage): ThreadPlacement {
  const p: ThreadPlacement = { thread: m.thread, version: m.version, state: m.state, start: Number(m.start), end: Number(m.end) };
  if (m.lostAt !== undefined) p.at = Number(m.lostAt);
  return p;
}

export function passagePlacement(m: PassageMessage): PassagePlacement {
  const p: PassagePlacement = { id: m.id, version: m.version, state: m.state, start: Number(m.start), end: Number(m.end) };
  if (m.lostAt !== undefined) p.at = Number(m.lostAt);
  return p;
}

export function comment(m: CommentMessage): Comment {
  const c: Comment = { id: m.id, thread: m.thread, author: author(m.author), text: m.text, createdAt: date(m.createdAt), pickedUp: m.pickedUp };
  if (c.author === 'device') c.device = device(m.device);
  if (c.author === 'guest') {
    c.guestName = personName(m.guestName);
    if (m.waiting) c.waiting = true;
    if (m.own) c.own = true;
  }
  return c;
}

export function thread(m: ThreadMessage): Thread {
  const kind = KINDS.get(m.kind) ?? 'unknown';
  const t: Thread = {
    id: m.id,
    kind,
    ...(kind === 'render_problem' && { reporter: device(m.reporter) }),
    ...(kind === 'edit_conflict' && {
      conflict: { base: m.conflict?.base ?? '', mine: m.conflict?.mine ?? '', theirs: m.conflict?.theirs ?? '' },
      pickedUp: m.pickedUp,
    }),
    anchor: {
      version: m.anchor?.version ?? 0n,
      start: Number(m.anchor?.start ?? 0n),
      end: Number(m.anchor?.end ?? 0n),
      quote: m.anchor?.quote ?? '',
    },
    placement: m.placement && threadPlacement(m.placement),
    createdAt: date(m.createdAt),
    comments: m.comments.map(comment),
  };
  const r = resolution(m.resolvedBy, m.resolvedAt);
  if (r) t.resolved = r;
  return t;
}

// Who resolved a thread and when, or undefined while it is open.
export function resolution(by: AuthorMessage, at: Timestamp | undefined): Thread['resolved'] {
  return by === AuthorMessage.UNSPECIFIED ? undefined : { by: author(by), at: date(at) };
}

// An owner comment as this device sent it: a new thread's first comment, on the file at path when it isn't
// the shared doc, or a reply.
export type SentComment = { review: string; text: string } & ({ kind: 'thread'; anchor: Anchor; path?: string } | { kind: 'reply'; thread: bigint });

function sentAnchor(a: AnchorMessage | undefined): Anchor {
  return { version: a?.version ?? 0n, start: Number(a?.start ?? 0n), end: Number(a?.end ?? 0n), quote: a?.quote ?? '' };
}

// The comment a request carries, or undefined for any other request.
export function sentComment(r: Request): SentComment | undefined {
  if (!r.params) return undefined;
  if (r.method === CreateThread.name && anyIs(r.params, CreateThreadRequestSchema)) {
    const { review, anchor, text } = anyUnpack(r.params, CreateThreadRequestSchema)!;
    return { kind: 'thread', review, text, anchor: sentAnchor(anchor) };
  }
  if (r.method === CreateFileThread.name && anyIs(r.params, CreateFileThreadRequestSchema)) {
    const { review, path, anchor, text } = anyUnpack(r.params, CreateFileThreadRequestSchema)!;
    return { kind: 'thread', review, text, anchor: sentAnchor(anchor), path };
  }
  if (r.method === Reply.name && anyIs(r.params, ReplyRequestSchema)) {
    const { review, thread, text } = anyUnpack(r.params, ReplyRequestSchema)!;
    return { kind: 'reply', review, text, thread };
  }
  return undefined;
}

// The ids of a comment the instance acknowledged, and of its thread when the comment opened it.
export interface Posted {
  comment: bigint;
  thread?: bigint;
}

// What the instance answered a CreateThread, CreateFileThread or Reply with: the ids it made, or why it
// refused.
export function sentCommentOutcome(r: Response): Posted | { refused: RequestError } | undefined {
  if (r.outcome.case === 'error') return { refused: new RequestError(r.outcome.value.code, r.outcome.value.message) };
  const result = r.outcome.case === 'result' ? r.outcome.value : undefined;
  for (const schema of [CreateThreadResponseSchema, CreateFileThreadResponseSchema]) {
    if (!result || !anyIs(result, schema)) continue;
    const { thread, comment } = anyUnpack(result, schema)!;
    return { thread, comment };
  }
  if (result && anyIs(result, ReplyResponseSchema)) return { comment: anyUnpack(result, ReplyResponseSchema)!.comment };
  return undefined;
}

const REVISIONED: readonly Method<DescMessage, DescMessage>[] = [
  CreateThread,
  CreateFileThread,
  Reply,
  ReportRenderProblem,
  ResolveThread,
  ReopenThread,
  EditDoc,
  TellAgent,
  SendGuestComments,
];

// The review a command names and the revision its reply says the review reached, or undefined for a
// refusal or another command.
export function repliedRevision(request: Request, response: Response): { review: string; revision: bigint } | undefined {
  const m = REVISIONED.find((m) => m.name === request.method);
  const result = response.outcome.case === 'result' ? response.outcome.value : undefined;
  if (!m || !request.params || !result || !anyIs(request.params, m.input) || !anyIs(result, m.output)) return undefined;
  const { review } = anyUnpack(request.params, m.input) as unknown as { review: string };
  const { revision } = anyUnpack(result, m.output) as unknown as { revision: bigint };
  return { review, revision };
}

// The commands below resolve once the instance handled them, on this connection or a later one, with the
// ids they made and the review's revision their change landed at, or its current one when they changed
// nothing; the content comes as the review's events. They reject with a RequestError: NOT_FOUND for an
// unknown review or thread, FAILED_PRECONDITION once the review ended, INVALID_ARGUMENT for an empty text
// or quote.

// Starts a thread on a passage with the owner's first comment. The instance places it in the latest
// version: when the quote isn't at its range, at its only occurrence in that version. With neither, as
// for a render problem's report, it creates nothing and rejects with FAILED_PRECONDITION, its message for
// the owner. guestName: the name a guest comments under, which a guest's needs and the owner's has none of; reply's too.
export async function createThread(
  client: Client,
  review: string,
  anchor: Anchor,
  text: string,
  guestName?: string,
): Promise<{ thread: bigint; comment: bigint; revision: bigint }> {
  const { thread, comment, revision } = await client.request(CreateThread, { review, anchor: anchorMessage(anchor), text, guestName });
  return { thread, comment, revision };
}

// createThread on the file of the review at path, as OpenFile answered it, other than the shared doc; the
// anchor's version is one of the file's. Rejects with UNKNOWN_METHOD from a shit older than files of a
// review (lacksMethod).
export async function createFileThread(
  client: Client,
  review: string,
  path: string,
  anchor: Anchor,
  text: string,
): Promise<{ thread: bigint; comment: bigint; revision: bigint }> {
  const { thread, comment, revision } = await client.request(CreateFileThread, { review, path, anchor: anchorMessage(anchor), text });
  return { thread, comment, revision };
}

export async function reply(client: Client, review: string, threadId: bigint, text: string, guestName?: string): Promise<{ comment: bigint; revision: bigint }> {
  const { comment, revision } = await client.request(Reply, { review, thread: threadId, text, guestName });
  return { comment, revision };
}

// Resolves a thread as the owner, or with blockDraws a render problem this device reported as the
// device, because its block now draws here: INVALID_ARGUMENT when another device reported it. Resolves
// with the revision.
export async function resolveThread(client: Client, review: string, threadId: bigint, blockDraws = false): Promise<bigint> {
  return (await client.request(ResolveThread, { review, thread: threadId, blockDraws })).revision;
}

const RENDER_BLOCKS: Record<RenderBlock, RenderBlockMessage> = { mermaid: RenderBlockMessage.MERMAID };

function anchorMessage(a: Anchor) {
  return { version: a.version, start: BigInt(a.start), end: BigInt(a.end), quote: a.quote };
}

// What a render problem's report made: the report, in the render-problem thread it opened or the open one
// on that block it was added to.
export interface Reported {
  thread: bigint;
  comment: bigint;
  // The report opened the thread, so the thread is this device's to resolve once its block draws.
  opened: boolean;
}

// Reports that this device couldn't draw the block anchor names, in the version it drew.
export async function reportRenderProblem(
  client: Client,
  review: string,
  anchor: Anchor,
  block: RenderBlock,
  error: string,
): Promise<Reported & { revision: bigint }> {
  const { thread, comment, opened, revision } = await client.request(ReportRenderProblem, {
    review,
    anchor: anchorMessage(anchor),
    block: RENDER_BLOCKS[block],
    error,
  });
  return { thread, comment, opened, revision };
}

// A render problem as this device sent it.
export interface SentReport {
  review: string;
  anchor: Anchor;
}

// The report a request carries, or undefined for any other request.
export function sentReport(r: Request): SentReport | undefined {
  if (r.method !== ReportRenderProblem.name || !r.params || !anyIs(r.params, ReportRenderProblemRequestSchema)) return undefined;
  const { review, anchor: a } = anyUnpack(r.params, ReportRenderProblemRequestSchema)!;
  return { review, anchor: { version: a?.version ?? 0n, start: Number(a?.start ?? 0n), end: Number(a?.end ?? 0n), quote: a?.quote ?? '' } };
}

// What the instance answered a ReportRenderProblem with, or undefined for any other answer.
export function reportOutcome(r: Response): Reported | undefined {
  const result = r.outcome.case === 'result' ? r.outcome.value : undefined;
  if (!result || !anyIs(result, ReportRenderProblemResponseSchema)) return undefined;
  const { thread, comment, opened } = anyUnpack(result, ReportRenderProblemResponseSchema)!;
  return { thread, comment, opened };
}

// Reopens a thread as the owner, and resolves with the revision.
export async function reopenThread(client: Client, review: string, threadId: bigint): Promise<bigint> {
  return (await client.request(ReopenThread, { review, thread: threadId })).revision;
}
