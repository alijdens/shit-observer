import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { RequestError } from '../api/client';
import type { DocVersion } from '../api/reviews';
import { PlacementState, type Comment, type Thread } from '../api/threads';
import { Shell } from '../AppHeader';
import { typeInBox } from '../commentEditor/testing';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import type { ReviewView } from '../cache/follow';
import type { Select } from './DocFrame';
import type { DeviceReports, ReviewCommands } from './reviewInputs';
import { ReviewScreen } from './ReviewScreen';
import { frameReady, fromFrame, media } from './reviewTesting';

const SOURCE = '# Rollout\n\nWe enable the new checkout for everyone on Monday.\n';

const doc: DocVersion = { number: 1n, hash: 'hash1', recordedAt: new Date('2026-12-07T10:00:00Z'), content: SOURCE, placements: [] };

// A review no instance is behind: its state, as a script would make it.
const view: ReviewView = {
  review: { review: 'demo', revision: 1n, docPath: 'plan.md', doc, listening: true, ended: false, threads: [], others: [], openedAt: 0 },
  lastShown: doc,
  docLive: false,
  threadsLive: false,
  status: 'live',
};

function fakeCommands(): ReviewCommands {
  return {
    createThread: vi.fn(() => Promise.resolve()),
    reply: vi.fn(() => Promise.resolve()),
    resolve: vi.fn(() => Promise.resolve()),
    reopen: vi.fn(() => Promise.resolve()),
    markShown: vi.fn(),
  };
}

function page(commands: ReviewCommands | undefined, select?: Select, wide?: boolean) {
  return (
    <MemoryRouter>
      <Shell>
        <ReviewScreen review="demo" view={view} commands={commands} select={select} wide={wide} />
      </Shell>
    </MemoryRouter>
  );
}

describe('the review page without an instance', () => {
  it('selects a passage through the frame and creates a thread on it with the commands it was given', () => {
    const commands = fakeCommands();
    const { rerender } = render(page(commands));
    const posted = frameReady();

    const [start, end] = [SOURCE.indexOf('everyone'), SOURCE.indexOf(' on Monday')];
    rerender(page(commands, { start, end }));
    expect(posted).toContainEqual({ kind: 'select', seq: 1, start, end });
    // The frame reports the selection it made as it does a person's.
    fromFrame({ kind: 'selection', seq: 1, selection: { start, end, rect: { top: 40, left: 5, width: 60, height: 16 }, focus: { top: 40, left: 65, width: 0, height: 16 }, handles: [] } });

    expect(posted).not.toContainEqual({ kind: 'collapse', seq: 1 });
    act(() => screen.getByRole('button', { name: 'Comment' }).click());
    // The frame's selection collapses, so the draft's highlight replaces its strokes.
    expect(posted.filter((m) => (m as { kind: string }).kind === 'collapse')).toEqual([{ kind: 'collapse', seq: 1 }]);
    const composer = screen.getByRole('form', { name: 'New comment' });
    typeInBox(within(composer).getByRole('textbox', { name: 'Comment' }), 'Too risky. Start with 5%?');
    act(() => within(composer).getByRole('button', { name: 'Comment' }).click());

    expect(commands.createThread).toHaveBeenCalledWith({ version: 1n, start, end, quote: 'everyone' }, 'Too risky. Start with 5%?');
  });

  it('lays the threads beside the doc on a phone’s screen when asked to', () => {
    media({ wide: false });
    const { rerender } = render(page(fakeCommands()));
    expect(document.querySelector('.review-body.narrow')).toBeInTheDocument();
    rerender(page(fakeCommands(), undefined, true));
    expect(document.querySelector('.review-body.wide')).toBeInTheDocument();
  });

  it('has no New tab or button without a device to record what was seen', () => {
    const at = new Date('2026-12-07T10:00:00Z');
    const replied: ReviewView = {
      ...view,
      review: {
        ...view.review!,
        threads: [
          {
            id: 1n,
            kind: 'comment',
            anchor: { version: 1n, start: 2, end: 9, quote: 'Rollout' },
            createdAt: at,
            comments: [
              { id: 1n, thread: 1n, author: 'owner' as const, text: 'When?', createdAt: at, pickedUp: true },
              { id: 2n, thread: 1n, author: 'agent' as const, text: 'Monday.', createdAt: at, pickedUp: false },
            ],
          },
        ],
      },
    };
    render(
      <MemoryRouter>
        <Shell>
          <ReviewScreen review="demo" view={replied} commands={fakeCommands()} wide />
        </Shell>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: /^New/ })).not.toBeInTheDocument();
    act(() => screen.getByRole('button', { name: /^Threads \(/ }).click());
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Open (1)', 'Resolved (0)']);
  });

  it('is read-only without commands', () => {
    render(page(undefined));
    frameReady();
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 2, end: 9, rect: { top: 10, left: 5, width: 30, height: 16 }, focus: { top: 10, left: 35, width: 0, height: 16 }, handles: [] } });
    expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument();
  });
});

describe('the review bar', () => {
  const bar = () => screen.getByRole('banner');
  const screenFor = (v: ReviewView | undefined, entry = '/') => (
    <MemoryRouter initialEntries={[entry]}>
      <Shell>
        <ReviewScreen review="demo" view={v} />
      </Shell>
    </MemoryRouter>
  );

  it('is the header while a review, a linked doc or the review’s placeholder shows, and covers the top', () => {
    const { rerender } = render(screenFor(undefined));
    expect(bar()).toHaveClass('review-bar');
    expect(bar()).toHaveAttribute('data-covers', 'top');
    rerender(screenFor(view));
    expect(bar()).toHaveClass('review-bar');
    rerender(screenFor(view, '/#doc=notes.md'));
    expect(bar()).toHaveClass('review-bar');
  });

  it('isn’t on the review’s screens that show no review, nor on other pages', () => {
    const { rerender } = render(screenFor({ ...view, review: undefined, status: 'failed', error: new Error('broken') }));
    expect(bar()).not.toHaveClass('review-bar');
    expect(bar()).not.toHaveAttribute('data-covers');
    rerender(screenFor({ ...view, review: undefined, status: 'newer' }));
    expect(bar()).not.toHaveClass('review-bar');
    rerender(screenFor({ ...view, review: undefined, status: 'deleted' }));
    expect(bar()).not.toHaveClass('review-bar');
    rerender(
      <MemoryRouter>
        <Shell>
          <p>Another page</p>
        </Shell>
      </MemoryRouter>,
    );
    expect(bar()).not.toHaveClass('review-bar');
  });

  it('starts a linked doc’s bar with a way back to the shared doc', () => {
    render(screenFor(view, '/r/demo#doc=notes.md'));
    const back = within(bar()).getByRole('link', { name: 'Back to plan.md' });
    // Opened from its address, with no file before it: back to the shared doc, named.
    expect(back.textContent).toBe('←plan.md');
    expect(back).toHaveAttribute('href', '/r/demo');
    const path = within(bar()).getByTitle('notes.md');
    expect(back.compareDocumentPosition(path) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(bar()).getByRole('link', { name: 'S.H.I.T.' }).compareDocumentPosition(back) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();

    act(() => back.click());
    expect(within(bar()).getByRole('heading', { name: 'plan.md' })).toBeInTheDocument();
    expect(within(bar()).queryByRole('link', { name: /^Back to/ })).not.toBeInTheDocument();
  });
});

describe('a diagram that fails to draw', () => {
  const DIAGRAM = '```mermaid\ngraph TD\n  A-->\n```';
  const content = `# Rollout\n\n${DIAGRAM}\n`;
  const BLOCK = { start: 11, end: 11 + DIAGRAM.length };
  const failure = { id: 'block-0', block: 'mermaid', error: 'Parse error', source: BLOCK };
  const at = new Date('2026-12-08T10:00:00Z');
  const device = { id: 'd1', description: 'Chrome on Android' };
  const report: Comment = { id: 1n, thread: 5n, author: 'device', device, text: 'Mermaid couldn’t draw this diagram: Parse error', createdAt: at, pickedUp: true };
  const problem: Thread = { id: 5n, kind: 'render_problem', reporter: device, anchor: { version: 1n, ...BLOCK, quote: DIAGRAM }, createdAt: at, comments: [report] };
  // This browser's report opened thread 5 on version 1.
  const opened: DeviceReports = { pending: [], threads: { '5': { version: 1n, opened: true } } };

  function problemPage(o: { commands?: ReviewCommands; ended?: boolean; staysOpen?: boolean; threads?: Thread[]; reports?: DeviceReports }) {
    const threads = o.threads ?? [];
    const placements = threads.map((t) => ({ thread: t.id, version: 2n, state: PlacementState.UNCHANGED, ...BLOCK }));
    const d: DocVersion = { number: 2n, hash: 'hash2', recordedAt: at, content, placements };
    const v: ReviewView = { ...view, review: { ...view.review!, doc: d, ended: !!o.ended, staysOpen: o.staysOpen, threads }, lastShown: d };
    return (
      <MemoryRouter>
        <Shell>
          <ReviewScreen review="demo" view={v} commands={o.commands} reports={o.reports} />
        </Shell>
      </MemoryRouter>
    );
  }

  function problemCommands() {
    return {
      ...fakeCommands(),
      reportRenderProblem: vi.fn(() => Promise.resolve(5n)),
      resolveDrawn: vi.fn(() => Promise.resolve()),
      disownReported: vi.fn(() => Promise.resolve()),
    };
  }

  const lastProblems = (posted: unknown[]) => posted.filter((m) => (m as { kind: string }).kind === 'problems').at(-1);

  it('is sent to the agent once however often Send to agent is tapped, and then says it was sent', async () => {
    const commands = problemCommands();
    render(problemPage({ commands }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'offer' }] });

    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    await act(async () => {});
    expect(commands.reportRenderProblem).toHaveBeenCalledTimes(1);
    expect(commands.reportRenderProblem).toHaveBeenCalledWith({ version: 2n, ...BLOCK, quote: DIAGRAM }, 'mermaid', 'Parse error');
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'sent' }] });
  });

  it('still says sent once the report is acknowledged and remembered, until the review holds its thread', async () => {
    const commands = problemCommands();
    const reported: DeviceReports = { pending: [], threads: { '5': { version: 2n, opened: true } } };
    const { rerender } = render(problemPage({ commands }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    await act(async () => {});

    rerender(problemPage({ commands, reports: reported }));
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'sent' }] });
    rerender(problemPage({ commands, threads: [problem], reports: reported }));
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'sent' }] });
  });

  it('says why shit refused the report under its block, in place of Send to agent', async () => {
    const commands = problemCommands();
    commands.reportRenderProblem.mockRejectedValue(new RequestError(ErrorCode.FAILED_PRECONDITION, 'The review is full'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    render(problemPage({ commands }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    await act(async () => {});
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'refused', message: 'The review is full.' }] });

    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    await act(async () => {});
    expect(commands.reportRenderProblem).toHaveBeenCalledTimes(1);
  });

  it('is offered on a review that ended on a shit that keeps it open, a refusal saying the instance’s reason rather than that the review ended', async () => {
    const commands = problemCommands();
    commands.reportRenderProblem.mockRejectedValue(new RequestError(ErrorCode.FAILED_PRECONDITION, 'The review is full'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    render(problemPage({ commands, ended: true, staysOpen: true }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'offer' }] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    await act(async () => {});
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'refused', message: 'The review is full.' }] });
  });

  it('isn’t offered on an ended review', () => {
    const commands = problemCommands();
    render(problemPage({ commands, ended: true }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [] });
    expect(commands.reportRenderProblem).not.toHaveBeenCalled();
  });

  it('resolves the render problem this browser opened once, however often its block draws', () => {
    const commands = problemCommands();
    render(problemPage({ commands, threads: [problem], reports: opened }));
    frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [], drawn: [BLOCK] });
    fromFrame({ kind: 'blocks', seq: 1, failed: [], drawn: [BLOCK] });
    expect(commands.resolveDrawn).toHaveBeenCalledTimes(1);
    expect(commands.resolveDrawn).toHaveBeenCalledWith(5n);
  });

  it('disowns a render problem this browser opened once another resolves it, so the owner’s reopen holds and its block still says sent', async () => {
    let reports = opened;
    const commands = problemCommands();
    commands.disownReported.mockImplementation(() => {
      reports = { pending: [], threads: { '5': { version: 1n, opened: false } } };
      return Promise.resolve();
    });
    const { rerender } = render(problemPage({ commands, threads: [{ ...problem, resolved: { by: 'agent', at } }], reports }));
    const posted = frameReady();
    fromFrame({ kind: 'blocks', seq: 1, failed: [], drawn: [BLOCK] });
    await act(async () => {});
    expect(commands.disownReported).toHaveBeenCalledWith(5n);

    rerender(problemPage({ commands, threads: [problem], reports }));
    expect(commands.resolveDrawn).not.toHaveBeenCalled();
    fromFrame({ kind: 'blocks', seq: 1, failed: [failure], drawn: [] });
    expect(lastProblems(posted)).toEqual({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'sent' }] });
  });
});
