// One file of the review as the page shows it with its threads: the
// shared doc, or another file given its latest version, with that file's threads, the comments this device
// sent on it and the commands that make them. Edits, render problems and telling the agent about edits are
// the shared doc's alone, so another file's commands have none. The thread list holds the other files' too.
import type { DocVersion } from '../api/reviews';
import type { CachedReview } from '../cache/reviewCache';
import type { DeviceComments, ReviewCommands } from './reviewInputs';
import { shownThreads, type ShownThread } from './threadsModel';

// A file of the review other than the shared doc: its path, as OpenFile answered it, and its latest version
// at hand, with its content.
export interface ShownFile {
  path: string;
  doc: DocVersion;
}

// The review with file's version and threads in the shared doc's place.
export function reviewOn(review: CachedReview, file: ShownFile | undefined): CachedReview {
  if (!file) return review;
  const threads = review.files?.find((f) => f.path === file.path)?.threads ?? [];
  return { ...review, docPath: file.path, doc: file.doc, threads };
}

// A file of the review in the thread list:
// its path, unset for the shared doc, and its threads, the comments this device sent on it included.
export interface ListedFile {
  path?: string;
  threads: ShownThread[];
}

// The review's files other than the one shown at path (the shared doc without one), the shared doc first and
// the others in the review's order, each with its threads as the list shows them. The list reads no passage,
// so another file's threads go by their placements in its latest version, without its content. A new comment
// still sending has no thread to open there yet, so it's listed only on its own file, as a draft is.
export function otherFiles(review: CachedReview, path: string | undefined, device: DeviceComments | undefined): ListedFile[] {
  const listed = (on: CachedReview, at: string | undefined): ListedFile => {
    const d = deviceOn(device, at);
    const threads = shownThreads({ review: on, pending: d?.pending ?? [], answered: d?.answered ?? [], guestsSent: d?.guestsSent, seen: d?.seen ?? {} });
    return { ...(at !== undefined && { path: at }), threads: threads.filter((t) => t.id !== undefined) };
  };
  const files = (review.files ?? []).filter((f) => f.path !== path);
  return [
    ...(path === undefined ? [] : [listed(review, undefined)]),
    ...files.map((f) => listed({ ...review, docPath: f.path, doc: f.version && { ...f.version, content: '', placements: [] }, threads: f.threads }, f.path)),
  ];
}

// The commands on the file at path, or on the shared doc without one. Another file takes only comments,
// replies, resolves, reopens and guests' comments sent to the agent, and none without createFileThread.
export function commandsOn(commands: ReviewCommands | undefined, path: string | undefined): ReviewCommands | undefined {
  if (path === undefined || !commands) return commands;
  const { createFileThread, reply, resolve, reopen, sendGuestComments } = commands;
  if (!createFileThread) return undefined;
  return { createThread: (anchor, text) => createFileThread(path, anchor, text), reply, resolve, reopen, sendGuestComments, markShown: () => {} };
}

// The comments this device sent on the file at path, or on the shared doc without one. A reply shows with
// its thread, wherever that is.
export function deviceOn(device: DeviceComments | undefined, path: string | undefined): DeviceComments | undefined {
  if (!device) return device;
  const on = ({ comment: c }: { comment: DeviceComments['pending'][number]['comment'] }) => c.kind === 'reply' || c.path === path;
  return { ...device, pending: device.pending.filter(on), answered: device.answered.filter(on) };
}
