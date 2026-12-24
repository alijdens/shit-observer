// The render problems this device reported: those the instance hasn't
// acknowledged, which the client's outbox keeps across reloads and resends, and the threads its replies
// name, kept in the review cache, so a block already sent shows so after a reload, and this device knows
// which threads are its own to resolve once their block draws.
import type { Client, SentCommand } from '../api/client';
import { reportOutcome, sentReport, type Anchor } from '../api/threads';
import type { ReportedThreads, ReviewCache } from './reviewCache';

// Follows the reports sent to one instance until closed, whichever review they are on.
export class RenderReports {
  private readonly listeners = new Set<() => void>();
  private readonly stop: () => void;
  private recording: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: Client,
    private readonly cache: ReviewCache,
  ) {
    const stopCommands = client.onCommand((c) => {
      this.recording = this.recording.then(() => this.record(c));
    });
    // Before the outbox forgets the report, so a reload in between still shows its block as sent.
    const stopAcknowledging = client.onAcknowledging((c) => this.keep(c));
    this.stop = () => {
      stopCommands();
      stopAcknowledging();
    };
  }

  close(): void {
    this.stop();
  }

  // The anchors of the reports on review the instance hasn't acknowledged.
  pending(review: string): Anchor[] {
    return this.client.pendingCommands().flatMap(({ request }) => {
      const r = sentReport(request);
      return r?.review === review ? [r.anchor] : [];
    });
  }

  reported(review: string): Promise<ReportedThreads> {
    return this.cache.reported(review);
  }

  // Takes back this device's claim to resolve a thread once resolved, by this device or another author,
  // so it isn't resolved again once reopened. The block still shows as sent.
  async disown(review: string, thread: bigint): Promise<void> {
    await this.cache.disownReported(review, thread);
    this.changed();
  }

  // Calls listener whenever a report is sent or answered, or a thread disowned, once that is
  // recorded, until the returned function is called.
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async record(c: SentCommand): Promise<void> {
    if (!sentReport(c.request)) return;
    // Kept already when this tab's connection took the acknowledgement; not when another tab's did.
    await this.keep(c);
    this.changed();
  }

  // Records the thread the instance's answer to a report names.
  private async keep(c: SentCommand): Promise<void> {
    const report = sentReport(c.request);
    const r = report && c.response && reportOutcome(c.response);
    if (!report || !r) return;
    await this.cache
      .addReported(report.review, r.thread, { version: report.anchor.version, opened: r.opened })
      .catch((err: unknown) => console.error('recording a reported thread failed', err));
  }

  private changed(): void {
    for (const l of [...this.listeners]) l();
  }
}
