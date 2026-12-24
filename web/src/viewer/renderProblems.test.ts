// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { PlacementState, type Thread, type ThreadPlacement } from '../api/threads';
import type { RenderFailure } from '../frame/messages';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { anchorKey, blockProblems, drawnProblems, resolvedReports, type ProblemsInput } from './renderProblems';

const at = new Date('2026-12-08T10:00:00Z');
const BLOCK = { start: 10, end: 40 };
const failure: RenderFailure = { id: 'block-0', block: 'mermaid', error: 'Parse error', source: BLOCK };

function problem(id: bigint, over: Partial<Thread> = {}): Thread {
  return { id, kind: 'render_problem', anchor: { version: 2n, ...BLOCK, quote: 'graph' }, createdAt: at, comments: [], ...over };
}

function placed(thread: bigint, version = 3n, range = BLOCK): ThreadPlacement {
  return { thread, version, state: PlacementState.UNCHANGED, ...range };
}

function input(over: Partial<ProblemsInput> = {}): ProblemsInput {
  return { version: 3n, threads: [], placements: [], reports: { pending: [], threads: {} }, sending: new Set(), refused: new Map(), canSend: true, ended: false, ...over };
}

function refusedWith(code: ErrorCode, message: string): ProblemsInput['refused'] {
  return new Map([[anchorKey({ version: 3n, ...BLOCK }), { code, message }]]);
}

describe('blockProblems', () => {
  it('offers Send to agent on a failed block of the latest version', () => {
    expect(blockProblems([failure], input())).toEqual([{ id: 'block-0', state: 'offer' }]);
  });

  it('offers nothing on a block not in the doc shown, such as one shown as removed', () => {
    expect(blockProblems([{ ...failure, source: undefined }], input())).toEqual([]);
  });

  it('offers nothing on a version other than the latest', () => {
    expect(blockProblems([failure], input({ version: undefined }))).toEqual([]);
  });

  it('offers nothing where reports can’t be sent, as on an ended review', () => {
    expect(blockProblems([failure], input({ canSend: false }))).toEqual([]);
  });

  it('says sent while this page is sending it', () => {
    const sending = new Set([anchorKey({ version: 3n, ...BLOCK })]);
    expect(blockProblems([failure], input({ sending }))).toEqual([{ id: 'block-0', state: 'sent' }]);
  });

  it('says sent while a report of it waits for the instance', () => {
    const pending = [{ version: 3n, ...BLOCK, quote: 'graph' }];
    expect(blockProblems([failure], input({ reports: { pending, threads: {} } }))).toEqual([{ id: 'block-0', state: 'sent' }]);
    const earlier = [{ ...pending[0], version: 2n }];
    expect(blockProblems([failure], input({ reports: { pending: earlier, threads: {} } }))).toEqual([{ id: 'block-0', state: 'offer' }]);
  });

  it('says sent on a block placed under an open render problem this device reported', () => {
    const reports = { pending: [], threads: { '5': { version: 2n, opened: false } } };
    const sent = input({ threads: [problem(5n)], placements: [placed(5n)], reports });
    expect(blockProblems([failure], sent)).toEqual([{ id: 'block-0', state: 'sent' }]);
    // Sent is said even where it can't be sent any more.
    expect(blockProblems([failure], { ...sent, canSend: false })).toEqual([{ id: 'block-0', state: 'sent' }]);
  });

  it('says why the instance refused this page’s report of it, in place of the offer', () => {
    const refused = refusedWith(ErrorCode.FAILED_PRECONDITION, 'The review is full');
    const said = [{ id: 'block-0', state: 'refused', message: 'The review is full.' }];
    expect(blockProblems([failure], input({ refused }))).toEqual(said);
    expect(blockProblems([failure], input({ refused, canSend: false }))).toEqual(said);
    expect(blockProblems([failure], input({ refused, version: 4n }))).toEqual([{ id: 'block-0', state: 'offer' }]);
  });

  it('words a refusal of a report itself while the review has ended, or when the review is gone', () => {
    const ended = refusedWith(ErrorCode.FAILED_PRECONDITION, 'review "abc" ended: it is read-only');
    expect(blockProblems([failure], input({ refused: ended, canSend: false, ended: true }))).toEqual([
      { id: 'block-0', state: 'refused', message: 'the review ended before shit got it.' },
    ]);
    const gone = refusedWith(ErrorCode.NOT_FOUND, 'review "abc" has no thread 0');
    expect(blockProblems([failure], input({ refused: gone }))).toEqual([{ id: 'block-0', state: 'refused', message: 'the review no longer exists.' }]);
  });

  it('offers it again when this device’s thread on it is resolved, placed elsewhere or not its own', () => {
    const reports = { pending: [], threads: { '5': { version: 2n, opened: true } } };
    const base = input({ threads: [problem(5n)], placements: [placed(5n)], reports });
    const offered = [{ id: 'block-0', state: 'offer' }];
    expect(blockProblems([failure], { ...base, threads: [problem(5n, { resolved: { by: 'agent', at } })] })).toEqual(offered);
    expect(blockProblems([failure], { ...base, placements: [placed(5n, 3n, { start: 50, end: 60 })] })).toEqual(offered);
    expect(blockProblems([failure], { ...base, placements: [placed(5n, 2n)] })).toEqual(offered);
    expect(blockProblems([failure], { ...base, placements: [{ ...placed(5n), state: PlacementState.DETACHED }] })).toEqual(offered);
    expect(blockProblems([failure], { ...base, reports: { pending: [], threads: {} } })).toEqual(offered);
    expect(blockProblems([failure], { ...base, threads: [problem(5n, { kind: 'comment' })] })).toEqual(offered);
  });
});

describe('drawnProblems', () => {
  const opened = { pending: [], threads: { '5': { version: 2n, opened: true } } };
  const base = input({ threads: [problem(5n)], placements: [placed(5n)], reports: opened });

  it('resolves a render problem this device opened once its block draws on a later version', () => {
    expect(drawnProblems([BLOCK], [], base)).toEqual([5n]);
  });

  it('leaves one another device opened, as its failure may be that device’s own', () => {
    expect(drawnProblems([BLOCK], [], { ...base, reports: { pending: [], threads: { '5': { version: 2n, opened: false } } } })).toEqual([]);
    expect(drawnProblems([BLOCK], [], { ...base, reports: { pending: [], threads: {} } })).toEqual([]);
  });

  it('leaves one whose block drew on the version reported, didn’t draw, or failed beside a diagram that drew', () => {
    expect(drawnProblems([BLOCK], [], { ...base, reports: { pending: [], threads: { '5': { version: 3n, opened: true } } } })).toEqual([]);
    expect(drawnProblems([{ start: 50, end: 60 }], [], base)).toEqual([]);
    expect(drawnProblems([BLOCK], [failure], base)).toEqual([]);
  });

  it('leaves one resolved, on an older version shown, or where the review takes no commands', () => {
    expect(drawnProblems([BLOCK], [], { ...base, threads: [problem(5n, { resolved: { by: 'owner', at } })] })).toEqual([]);
    expect(drawnProblems([BLOCK], [], { ...base, version: undefined })).toEqual([]);
    expect(drawnProblems([BLOCK], [], { ...base, canSend: false })).toEqual([]);
  });
});

describe('resolvedReports', () => {
  it('disowns each thread this device’s report opened once it is resolved, whoever resolved it', () => {
    const reports = { pending: [], threads: { '5': { version: 2n, opened: true }, '6': { version: 2n, opened: false }, '7': { version: 2n, opened: true }, '9': { version: 2n, opened: true } } };
    const threads = [
      problem(5n, { resolved: { by: 'agent', at } }),
      problem(6n, { resolved: { by: 'owner', at } }),
      problem(7n),
      problem(8n, { resolved: { by: 'agent', at } }),
      problem(9n, { resolved: { by: 'owner', at } }),
    ];
    expect(resolvedReports({ threads, reports })).toEqual([5n, 9n]);
  });
});
