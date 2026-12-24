// What the page offers on the blocks the frame couldn't draw, and which of this browser's render
// problems it resolves because their block draws now. The frame only
// reports; the page decides and sends.
import { PlacementState, type Anchor, type Thread, type ThreadPlacement } from '../api/threads';
import type { BlockProblem, RenderFailure, SourceRange } from '../frame/messages';
import type { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { commandRefusal } from '../refusals';
import type { DeviceReports } from './reviewInputs';

export interface ProblemsInput {
  // The doc version shown, if it's the latest: blocks are sent, and threads drawn, only on that one.
  version?: bigint;
  threads: Thread[];
  // Where the instance placed each thread in the version shown.
  placements: ThreadPlacement[];
  reports: DeviceReports;
  // Sent from this page and not in reports yet, by anchorKey.
  sending: ReadonlySet<string>;
  // The instance's refusal of each report from this page it refused, by anchorKey.
  refused: ReadonlyMap<string, { code: ErrorCode; message: string }>;
  // Reports can be sent: the review is open and the page has a way to send them.
  canSend: boolean;
  // The review ended read-only (readOnly in api/reviews.ts).
  ended: boolean;
}

export function anchorKey(a: Pick<Anchor, 'version' | 'start' | 'end'>): string {
  return `${a.version}:${a.start}:${a.end}`;
}

function overlaps(a: SourceRange, b: SourceRange): boolean {
  return a.start < b.end && b.start < a.end;
}

// Where t is in the version shown, unless it isn't placed there.
function placedAt(t: Thread, input: ProblemsInput): SourceRange | undefined {
  const p = input.placements.find((p) => p.thread === t.id);
  return p && p.version === input.version && p.state !== PlacementState.DETACHED ? p : undefined;
}

// This browser's open render-problem threads placed on a range of the version shown.
function reportedOn(range: SourceRange, input: ProblemsInput): Thread[] {
  return input.threads.filter((t) => {
    if (t.kind !== 'render_problem' || t.resolved || !(t.id.toString() in input.reports.threads)) return false;
    const at = placedAt(t, input);
    return !!at && overlaps(at, range);
  });
}

// Send to agent on each failed block of the latest version this browser hasn't sent, or "Sent to the
// agent" on one it did: sending, or placed under an open render-problem thread its report opened or was
// added to, or why the instance refused this page's report of one, in place of the offer. Nothing on a
// block not in the doc shown, such as one shown as removed, on an older version, or where reports can't be
// sent.
export function blockProblems(failed: RenderFailure[], input: ProblemsInput): BlockProblem[] {
  const out: BlockProblem[] = [];
  const { version } = input;
  if (version === undefined) return out;
  for (const f of failed) {
    if (!f.source) continue;
    const at = { version, ...f.source };
    const sent =
      input.sending.has(anchorKey(at)) ||
      input.reports.pending.some((a) => a.version === version && overlaps(a, at)) ||
      reportedOn(at, input).length > 0;
    const refused = input.refused.get(anchorKey(at));
    if (sent) out.push({ id: f.id, state: 'sent' });
    else if (refused !== undefined) out.push({ id: f.id, state: 'refused', message: commandRefusal(refused, input.ended, 'the review') });
    else if (input.canSend) out.push({ id: f.id, state: 'offer' });
  }
  return out;
}

// The render problems this browser resolves as the device: those its report opened, still open, placed
// in a version later than the one reported on a block that drew there, and on none that failed. Another
// device's success proves nothing, so a thread this browser only added to isn't among them.
export function drawnProblems(drawn: SourceRange[], failed: RenderFailure[], input: ProblemsInput): bigint[] {
  const { version } = input;
  if (version === undefined || !input.canSend) return [];
  return input.threads
    .filter((t) => {
      const mine = input.reports.threads[t.id.toString()];
      const at = t.kind === 'render_problem' && !t.resolved && mine?.opened && mine.version < version ? placedAt(t, input) : undefined;
      return !!at && drawn.some((d) => overlaps(d, at)) && !failed.some((f) => f.source && overlaps(f.source, at));
    })
    .map((t) => t.id);
}

// The threads this browser's report opened that are resolved, whoever resolved them, which it disowns:
// one the owner reopens afterwards is theirs to keep open, not this browser's to resolve on its next draw.
export function resolvedReports(input: Pick<ProblemsInput, 'threads' | 'reports'>): bigint[] {
  return input.threads.filter((t) => t.resolved && input.reports.threads[t.id.toString()]?.opened).map((t) => t.id);
}
