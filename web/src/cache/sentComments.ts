// The owner's comments this device sent: those the instance
// hasn't acknowledged, which the client's outbox keeps across reloads and resends; the ids the instance
// answered with, which the review's events bring the comment under; and those it refused, kept in the
// review cache with their text until the owner dismisses them. And the guests' comments this device sent to the
// agent, which wait until then.
import type { Client, SentCommand } from '../api/client';
import { sentGuestComments } from '../api/share';
import { sentComment, sentCommentOutcome, type SentComment } from '../api/threads';
import type { ReviewCache } from './reviewCache';

export interface PendingComment {
  delivery: string;
  comment: SentComment;
  // The latest comment the review had when it was sent; unset when that wasn't recorded, such as when
  // the page closed first.
  after?: bigint;
}

// A comment the instance acknowledged while this page knew it was sent: as sent, with the ids the reply
// names.
export interface AnsweredComment {
  delivery: string;
  comment: SentComment;
  thread: bigint;
  id: bigint;
}

// Follows the comments sent to one instance until closed, whichever review they are on: an
// acknowledgement can come while another review is shown.
export class SentComments {
  private readonly answered = new Map<string, AnsweredComment>();
  private readonly toldAgent: { review: string; comments: bigint[] }[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly stop: () => void;
  // Settles once what came in so far is recorded.
  private recording: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: Client,
    private readonly cache: ReviewCache,
  ) {
    this.stop = client.onCommand((c) => {
      // Called before the instance can have the comment, so it records only the comments before it; a
      // tab told of another's comment later would record too many.
      const comment = sentComment(c.request);
      const guests = sentGuestComments(c.request);
      if (guests && c.response?.outcome.case === 'result') this.toldAgent.push(guests);
      const outcome = comment && c.response && sentCommentOutcome(c.response);
      // Taken at once: the client no longer counts the comment as pending.
      if (comment && outcome && !('refused' in outcome)) {
        const thread = comment.kind === 'reply' ? comment.thread : (outcome.thread ?? 0n);
        this.answered.set(c.delivery, { delivery: c.delivery, comment, thread, id: outcome.comment });
      }
      const marked =
        comment && !c.response && !c.elsewhere
          ? cache.markSent(comment.review, c.delivery).catch((err: unknown) => console.error('recording a sent comment failed', err))
          : undefined;
      this.recording = this.recording.then(() => marked).then(() => this.record(c));
    });
  }

  close(): void {
    this.stop();
  }

  // The comments on review the instance hasn't acknowledged, in the order they were sent.
  async pending(review: string): Promise<PendingComment[]> {
    const commands = this.client.pendingCommands();
    const after = await this.cache.sentAfter(review);
    return commands.flatMap(({ delivery, request }) => {
      const comment = sentComment(request);
      return comment?.review === review ? [{ delivery, comment, after: after[delivery] }] : [];
    });
  }

  // The comments on review the instance acknowledged, in the order it did.
  answeredFor(review: string): AnsweredComment[] {
    return [...this.answered.values()].filter((a) => a.comment.review === review);
  }

  // The guests' comments on review this device sent to the agent, by id: those the instance hasn't acknowledged, and
  // those it did while this page knew, whose event may still be to come.
  guestsSent(review: string): ReadonlySet<bigint> {
    const sent = [...this.client.pendingCommands().flatMap(({ request }) => sentGuestComments(request) ?? []), ...this.toldAgent];
    return new Set(sent.flatMap((s) => (s.review === review ? s.comments : [])));
  }

  // Calls listener whenever a comment, or guests' comments, are sent, answered or refused, once that is recorded,
  // until the returned function is called.
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async record(c: SentCommand): Promise<void> {
    const comment = sentComment(c.request);
    if (!comment) {
      if (sentGuestComments(c.request)) this.changed();
      return;
    }
    const outcome = c.response && sentCommentOutcome(c.response);
    if (outcome && 'refused' in outcome) {
      const { code, message } = outcome.refused;
      await this.cache
        .addUndelivered(comment.review, { delivery: c.delivery, comment, code, message })
        .catch((err: unknown) => console.error('keeping a refused comment failed', err));
    }
    if (outcome) await this.cache.forgetSent(comment.review, c.delivery).catch((err: unknown) => console.error('forgetting a sent comment failed', err));
    this.changed();
  }

  private changed(): void {
    for (const l of [...this.listeners]) l();
  }
}
