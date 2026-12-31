// A comment's references: markdown links to a thread of its review, to a comment in one, or to a passage of one
// of its files, by a shit: URI. The instance finds the same links in the agent's comments;
// both are held to the shared cases in internal/reviews/testdata/comment-links.json.
import { PlacementState, type Passage, type Thread } from '../api/threads';
import { COMMENT_PARAM, FILE_PARAM, PASSAGE_PARAM, THREAD_PARAM } from '../appPages';
import { placeOf } from '../reviewAddress';
import type { Reader } from './reader';

export type Ref = { kind: 'thread' | 'comment'; id: bigint };

// A link to a passage of a file of the review. A type of its own, so its id is never looked up among the
// comments'.
export type PassageRef = { kind: 'passage'; id: bigint };

// Where a reference leads in the review: the thread, and the comment in it for a reference to one.
export interface RefTarget {
  thread: bigint;
  comment?: bigint;
  // The review's file the thread is on, unset for the shared doc.
  file?: string;
}

// Where a link to a passage leads in the review.
export interface PassageTarget {
  passage: bigint;
  // The review's file it's on, unset for the shared doc.
  file?: string;
  // Its text is gone from that file's latest version.
  gone: boolean;
}

const MAX_ID = 2n ** 64n - 1n;

// What a link to url is: a reference, a link to a passage, a shit: link naming nothing the page knows
// ('malformed'), or no shit: link at all. The scheme matches in any case, as a URI's does; the path exactly.
export function shitLink(url: string): Ref | PassageRef | 'malformed' | undefined {
  if (!/^shit:/i.test(url)) return undefined;
  const m = /^(thread|comment|passage)\/([1-9][0-9]*)$/.exec(url.slice('shit:'.length));
  if (!m) return 'malformed';
  const id = BigInt(m[2]);
  return id <= MAX_ID ? { kind: m[1] as (Ref | PassageRef)['kind'], id } : 'malformed';
}

// Where each reference leads among the review's threads, the shared doc's and those of its other files;
// none for a target not in them.
export function refTargets(threads: readonly Thread[], files: readonly { path: string; threads: readonly Thread[] }[] = []): (ref: Ref) => RefTarget | undefined {
  const all: { t: Thread; file?: string }[] = [...threads.map((t) => ({ t })), ...files.flatMap((f) => f.threads.map((t) => ({ t, file: f.path })))];
  const fileOf = new Map(all.map(({ t, file }) => [t.id, file]));
  const holding = new Map(all.flatMap(({ t }) => t.comments.map((c) => [c.id, t.id] as const)));
  const on = (thread: bigint) => {
    const file = fileOf.get(thread);
    return file === undefined ? {} : { file };
  };
  return (ref) => {
    if (ref.kind === 'thread') return fileOf.has(ref.id) ? { thread: ref.id, ...on(ref.id) } : undefined;
    const thread = holding.get(ref.id);
    return thread === undefined ? undefined : { thread, comment: ref.id, ...on(thread) };
  };
}

// Where a link to the passage id leads, given the review's passages; none for one not in them.
export function passageTargets(passages: readonly Passage[] = []): (id: bigint) => PassageTarget | undefined {
  const byId = new Map(passages.map((p) => [p.id, p]));
  return (id) => {
    const p = byId.get(id);
    return p && { passage: id, ...(p.path !== undefined && { file: p.path }), gone: p.state === PlacementState.DETACHED };
  };
}

// The review page's place that opens target: on its file, at the thread, the comment or the passage.
export function targetPlace(target: RefTarget | PassageTarget): string {
  const { file } = target;
  const query: Record<string, string> =
    'passage' in target
      ? { [PASSAGE_PARAM]: target.passage.toString() }
      : target.comment !== undefined
        ? { [COMMENT_PARAM]: target.comment.toString() }
        : { [THREAD_PARAM]: target.thread.toString() };
  return placeOf(file !== undefined ? { [FILE_PARAM]: file } : {}, query);
}

// The words naming a target, in a link's tooltip.
export function refTitle(target: RefTarget): string {
  return target.comment === undefined ? `Thread ${target.thread}` : `Comment ${target.comment} in thread ${target.thread}`;
}

// The notice for a reference whose target isn't in the review, or not in what a guest gets of it.
export function missingRef(ref: Ref | PassageRef, { guest }: Reader): string {
  return `${KIND_NAMES[ref.kind]} ${ref.id} isn't ${guest ? 'shared with you' : 'in this review'}`;
}

const KIND_NAMES = { thread: 'Thread', comment: 'Comment', passage: 'Passage' };
