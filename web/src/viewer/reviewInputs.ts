// What the review page (ReviewScreen.tsx) takes from outside: the instance's, in the app (ReviewPage.tsx),
// or a script's.
import type { Edit, EditOutcome } from '../api/edits';
import type { DocVersion } from '../api/reviews';
import type { Asking, OwnersAnswer, Share } from '../api/share';
import type { Anchor } from '../api/threads';
import type { Drafts, ReportedThreads, SeenComments, UndeliveredComment } from '../cache/reviewCache';
import type { RenderBlock } from '../frame/messages';
import type { AnsweredComment, PendingComment } from '../cache/sentComments';

// A guest's comment wasn't sent: this browser has no name to send it under.
export class NoNameError extends Error {
  name = 'NoNameError';
}

// What a comment that wasn't kept to be sent says, by why it wasn't.
export const notSent = (err: unknown): string =>
  err instanceof NoNameError ? 'Not sent: it needs your name. Give one, then send it again.' : 'Not sent: this browser couldn’t keep your comment. Try again.';

// What the reader does to the review: a guest's page has createThread, reply and markShown alone. Each rejects with a
// RequestError when the instance refused it, with a NoNameError when a guest has to give a name first, and with another
// error when it couldn't be kept to be sent.
export interface ReviewCommands {
  createThread(anchor: Anchor, text: string): Promise<void>;
  // createThread on the file of the review at path, other than the shared doc; without it, no other file
  // takes comments.
  createFileThread?(path: string, anchor: Anchor, text: string): Promise<void>;
  reply(thread: bigint, text: string): Promise<void>;
  // Without them, no thread offers it.
  resolve?(thread: bigint): Promise<void>;
  reopen?(thread: bigint): Promise<void>;
  // Records version as the one last shown on this browser.
  markShown(version: DocVersion): void;
  // markShown for the file of the review at path, other than the shared doc.
  markFileShown?(path: string, version: DocVersion): void;
  // Sends a block this browser couldn't draw to the agent, and resolves with the id of the thread the
  // report opened or was added to; without it, no block offers it.
  reportRenderProblem?(anchor: Anchor, block: RenderBlock, error: string): Promise<bigint>;
  // Resolves a render problem this browser's report opened, as the device, because its block draws
  // here now.
  resolveDrawn?(thread: bigint): Promise<void>;
  // Takes back this browser's claim to resolve a thread its report opened, once resolved, so it never
  // resolves it again.
  disownReported?(thread: bigint): Promise<void>;
  // Saves the owner's edit of the shared doc, and resolves with what the instance made of it. Only for a
  // review whose instance takes edits.
  editDoc?(edit: Edit): Promise<EditOutcome>;
  // Wakes the agent about the edits it hasn't picked up, and resolves with how many it told it about and the
  // review's revision then.
  tellAgent?(): Promise<{ edits: number; revision: bigint }>;
  // Sends these comments of guests, on any file, which wait for the owner, to the agent; without it, the page
  // offers no way to.
  sendGuestComments?(comments: bigint[]): Promise<void>;
}

// What the owner does about sharing the review, while the instance can be reached: nothing of it is kept to be sent
// later. Each rejects as api/share.ts's functions do.
export interface ShareCommands {
  get(): Promise<Share>;
  create(): Promise<void>;
  stop(): Promise<void>;
  // guest: a Guest's id.
  remove(guest: string): Promise<void>;
  answer(asking: Asking, answer: OwnersAnswer): Promise<void>;
}

// The name a guest comments under, which this browser keeps for every review shared with it.
export interface GuestNaming {
  // Undefined while it has none.
  name(): string | undefined;
  keep(name: string): void;
}

// The render problems this browser sent to the review: those the instance hasn't acknowledged, by
// anchor, and the threads its reports opened or were added to.
export interface DeviceReports {
  pending: Anchor[];
  threads: ReportedThreads;
}

// The owner's drafts on the review, kept on this browser.
export interface DraftStore {
  load(): Promise<Drafts>;
  // Keeps drafts as the review's, a moment later.
  save(drafts: Drafts): void;
}

// The reader's comments this device sent to the review, and the others' comments the reader saw there.
export interface DeviceComments {
  pending: PendingComment[];
  answered: AnsweredComment[];
  undelivered: UndeliveredComment[];
  // The guests' comments this device sent to the agent, by id, which the review may still have as waiting.
  guestsSent: ReadonlySet<bigint>;
  seen: SeenComments;
  // Records comment as the latest of the others' comments the reader saw in thread.
  markSeen(thread: bigint, comment: bigint): void;
  dismissUndelivered(u: UndeliveredComment): void;
}
