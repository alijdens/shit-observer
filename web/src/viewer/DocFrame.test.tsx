import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { OpenFileRefusal_Reason, type FileOutcome } from '../api/files';
import { BUILD } from '../build';
import type { ShownField } from '../editor/field';
import { MAX_DOC, MAX_RENDER_ERROR, parseFromFrame, parseToFrame, type Rect, type RenderFailure } from '../frame/messages';
import { setTextSize, TEXT_SIZES } from '../textSize';
import { DocFrame, type BoundsAsked, type DocSelection, type DrawnBlocks, type Flash, type Sides, type SidesAsked } from './DocFrame';
import { scrollToPassage } from './scroll';

function frame(): HTMLIFrameElement {
  return document.querySelector('iframe.doc-frame')!;
}

// Several messages arrive one after the other, before React renders for the first.
function fromFrame(...messages: unknown[]) {
  act(() => {
    for (const data of messages) window.dispatchEvent(new MessageEvent('message', { data, source: frame().contentWindow }));
  });
}

// Renders a DocFrame of source whose frame is ready, recording what it posts and reports: the views apart.
function setup(source = 'Some **bold** text.') {
  const selections: (DocSelection | null)[] = [];
  const positions: unknown[] = [];
  const view = render(<DocFrame source={source} onSelection={(s) => selections.push(s)} onPositions={(p) => positions.push(p)} />);
  const posted: { kind: string; seq: number }[] = [];
  const views: { kind: string; top: number; bottom: number; moved: number }[] = [];
  vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => {
    const message = m as { kind: string; seq: number };
    if (message.kind === 'view') views.push(m as (typeof views)[number]);
    else posted.push(message);
  });
  fromFrame({ kind: 'ready' });
  return { view, posted, views, selections, positions };
}

const rect = { top: 10, left: 0, width: 20, height: 16 };
const focus = { top: 10, left: 20, width: 0, height: 16 };
const handles = [{ top: 26, left: 8, width: 24, height: 12 }];

describe('DocFrame', () => {
  it('shows the placeholder doc until the frame drew its first render, keeping the frame on the page', () => {
    render(<DocFrame source="Some text." />);
    expect(screen.getByRole('status')).toHaveTextContent('Opening the doc…');
    expect(frame()).toBeInTheDocument();
    fromFrame({ kind: 'ready' });
    // Ready, but the render isn't drawn yet; positions about no render, or another one, aren't it.
    fromFrame({ kind: 'positions', seq: 0, positions: [] });
    fromFrame({ kind: 'positions', seq: 2, positions: [] });
    expect(screen.getByRole('status')).toHaveTextContent('Opening the doc…');
    fromFrame({ kind: 'positions', seq: 1, positions: [] });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('tells the frame once that the mouse left it, where the doc takes no edits too, and reports it at once', () => {
    const { view, posted } = setup();
    const reports: unknown[] = [];
    view.rerender(<DocFrame source="Some **bold** text." onPointed={(over, at) => reports.push([over, at?.id])} />);
    const left = () => posted.filter((m) => m.kind === 'mouse-left').length;
    const move = () => act(() => void fireEvent.pointerMove(document.body));
    move();
    expect(left()).toBe(0);
    fromFrame({ kind: 'pointed', seq: 1, over: true, id: 't1', line: rect });
    move();
    move();
    expect(left()).toBe(1);
    expect(reports).toEqual([
      [true, 't1'],
      [false, undefined],
    ]);
    // About a render since replaced: the highlight is dropped, and that there is none isn't, which the frame says once.
    fromFrame({ kind: 'pointed', seq: 1, over: true, id: 't1', line: rect }, { kind: 'pointed', seq: 0, over: true, id: 't2', line: rect });
    expect(reports.slice(2)).toEqual([
      [true, 't1'],
      [true, undefined],
    ]);
  });

  it('sizes the frame to the height it reports', () => {
    setup();
    fromFrame({ kind: 'height', height: 1234 });
    expect(frame().style.height).toBe('1234px');
    fromFrame({ kind: 'height', height: -1 });
    fromFrame({ kind: 'height', height: 1e12 });
    fromFrame({ kind: 'height', height: '99' });
    expect(frame().style.height).toBe('1234px');
  });

  it('has the height the frame reports before the reveal it answers next, so the page can scroll that far', () => {
    const { view } = setup();
    const heights: string[] = [];
    view.rerender(<DocFrame source="Some **bold** text." onPositions={() => heights.push(frame().style.height)} />);
    fromFrame({ kind: 'height', height: 1234 }, { kind: 'positions', seq: 1, positions: [], revealed: 't1' });
    expect(heights).toEqual(['1234px']);
  });

  it('has taken the placeholder out before it reports a reveal answered, so the page scrolls to where the passage stays', () => {
    const { view } = setup();
    const shown: [string | undefined, boolean][] = [];
    view.rerender(<DocFrame source="Some **bold** text." onPositions={(_, revealed) => shown.push([revealed, !!screen.queryByRole('status')])} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    fromFrame({ kind: 'height', height: 1234 }, { kind: 'positions', seq: 1, positions: [] }, { kind: 'positions', seq: 1, positions: [], revealed: 't1' });
    expect(shown).toEqual([
      [undefined, false],
      ['t1', false],
    ]);
  });

  it('takes a selection’s quote from its own source, for the render it is about', () => {
    const { view, posted, selections } = setup();
    expect(posted.slice(1)).toEqual([{ kind: 'render', seq: 1, source: 'Some **bold** text.', view: 'rendered', highlights: [], changes: [] }]);
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus, handles, quote: 'forged' } });
    const bold = { start: 5, end: 13, rect, focus, handles, quote: '**bold**', source: 'Some **bold** text.' };
    expect(selections).toEqual([bold]);

    view.rerender(<DocFrame source="Other text." onSelection={(s) => selections.push(s)} />);
    // About the previous render, or past the end of the source: dropped.
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 0, end: 5, rect, focus, handles } });
    fromFrame({ kind: 'selection', seq: 2, selection: { start: 0, end: 50, rect, focus, handles } });
    fromFrame({ kind: 'selection', seq: 2, selection: { start: 3, end: 2, rect, focus, handles } });
    fromFrame({ kind: 'selection', seq: 2, selection: null });
    expect(selections).toEqual([bold, null]);
  });

  it('drops a selection without a well-formed focus or handles', () => {
    const { selections } = setup();
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, handles } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus: { ...focus, width: -1 }, handles } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus: { ...focus, top: '10' }, handles } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus: { ...focus, left: Infinity }, handles } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus, handles: [{ ...handles[0], height: -1 }] } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus, handles: [...handles, ...handles, ...handles] } });
    fromFrame({ kind: 'selection', seq: 1, selection: { start: 5, end: 13, rect, focus, handles } });
    expect(selections).toEqual([{ start: 5, end: 13, rect, focus, handles, quote: '**bold**', source: 'Some **bold** text.' }]);
  });

  it('reports highlight positions for the current render only', () => {
    const { positions } = setup();
    fromFrame({ kind: 'positions', seq: 0, positions: [{ id: 'a', rects: [rect] }] });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 'a', rects: [{ ...rect, width: -5 }] }] });
    fromFrame({ kind: 'positions', seq: 1, positions: [{ id: 'a', rects: [rect] }] });
    expect(positions).toEqual([[{ id: 'a', rects: [rect] }]]);
  });

  it('asks the frame to reveal a highlight once and again after a render, and passes on the reveal positions answer', () => {
    const reported: unknown[] = [];
    const onPositions = (p: unknown, r?: string) => reported.push([p, r]);
    const { view, posted } = setup();
    const reveal = { id: 'change-0' };
    const highlights = [{ id: 't1', seed: '1', kind: 'thread' as const, start: 0, end: 4 }];
    view.rerender(<DocFrame source="Some **bold** text." reveal={reveal} onPositions={onPositions} />);
    // The same reveal with other highlights doesn't scroll the box back to it.
    view.rerender(<DocFrame source="Some **bold** text." highlights={highlights} reveal={reveal} onPositions={onPositions} />);
    view.rerender(<DocFrame source="New text." highlights={highlights} reveal={reveal} onPositions={onPositions} />);
    const again = { id: 'change-0' };
    view.rerender(<DocFrame source="New text." highlights={highlights} reveal={again} onPositions={onPositions} />);
    // One asked in this render already, back after another took its place, isn't asked again.
    view.rerender(<DocFrame source="New text." highlights={highlights} reveal={reveal} onPositions={onPositions} />);
    // Switching the view renders the doc again, with its boxes back where they start.
    view.rerender(<DocFrame source="New text." view="source" highlights={highlights} reveal={again} onPositions={onPositions} />);
    expect(posted.slice(2)).toEqual([
      { kind: 'reveal', seq: 1, id: 'change-0' },
      { kind: 'highlight', seq: 1, highlights },
      { kind: 'render', seq: 2, source: 'New text.', view: 'rendered', highlights, changes: [] },
      { kind: 'reveal', seq: 2, id: 'change-0', again: true },
      { kind: 'reveal', seq: 2, id: 'change-0' },
      { kind: 'render', seq: 3, source: 'New text.', view: 'source', highlights, changes: [] },
      { kind: 'reveal', seq: 3, id: 'change-0', again: true },
    ]);

    const positions = [{ id: 'change-0', rects: [rect] }];
    fromFrame({ kind: 'positions', seq: 3, positions, revealed: 42 });
    fromFrame({ kind: 'positions', seq: 3, positions, revealed: 'x'.repeat(257) });
    fromFrame({ kind: 'positions', seq: 3, positions, revealed: 'change-0' });
    fromFrame({ kind: 'positions', seq: 3, positions });
    expect(reported).toEqual([
      [positions, 'change-0'],
      [positions, undefined],
    ]);
  });

  it('the frame takes a reveal or a pulse only with a short string id', () => {
    for (const kind of ['reveal', 'pulse']) {
      expect(parseToFrame({ kind, seq: 1, id: 'change-0' })).toEqual({ kind, seq: 1, id: 'change-0' });
      expect(parseToFrame({ kind, seq: 1, id: 42 })).toBeUndefined();
      expect(parseToFrame({ kind, seq: 1, id: 'x'.repeat(257) })).toBeUndefined();
    }
    expect(parseToFrame({ kind: 'reveal', seq: 1, id: 't1', again: true })).toEqual({ kind: 'reveal', seq: 1, id: 't1', again: true });
    expect(parseToFrame({ kind: 'reveal', seq: 1, id: 't1', again: 'yes' })).toBeUndefined();
  });

  it('the frame takes a flash only with its points as offsets, its removed passages as changes and its struck text as marked runs', () => {
    const ranges = [{ start: 0, end: 4 }];
    const points = [4];
    const removed = [{ id: 'change-0', start: 4, end: 4, removed: 'Gone.\n' }];
    const words = [{ start: 1, end: 3 }];
    const struck = [{ at: 4, block: { start: 0, end: 4 }, runs: [{ text: ' gone', marks: ['emphasis'] }] }];
    const flash = { kind: 'flash', seq: 1, ranges, points, words, removed, struck };
    expect(parseToFrame(flash)).toEqual(flash);
    const none = { points: [], words: [], removed: [], struck: [] };
    expect(parseToFrame({ ...flash, ...none })).toEqual({ ...flash, ...none });
    for (const bad of [undefined, [{ ...struck[0], at: -1 }], [{ ...struck[0], block: { start: 3, end: 1 } }], [{ ...struck[0], runs: [{ text: 'x', marks: ['script'] }] }]]) {
      expect(parseToFrame({ ...flash, struck: bad })).toBeUndefined();
    }
    for (const bad of [undefined, [{ ...removed[0], removed: 7 }], [{ ...removed[0], start: 5 }]]) {
      expect(parseToFrame({ ...flash, removed: bad })).toBeUndefined();
    }
    for (const bad of [undefined, [-1], [1.5], ['4']]) {
      expect(parseToFrame({ ...flash, points: bad })).toBeUndefined();
    }
    for (const bad of [undefined, [{ start: 3, end: 1 }], [1]]) {
      expect(parseToFrame({ ...flash, words: bad })).toBeUndefined();
    }
  });

  it('the frame takes an ask for bounds only with an id and a range that isn’t empty', () => {
    expect(parseToFrame({ kind: 'bounds', seq: 1, id: 2, start: 0, end: 4 })).toEqual({ kind: 'bounds', seq: 1, id: 2, start: 0, end: 4 });
    for (const bad of [{ id: '2' }, { start: 4 }, { end: 5.5 }, { start: -1 }]) {
      expect(parseToFrame({ kind: 'bounds', seq: 1, id: 2, start: 0, end: 4, ...bad })).toBeUndefined();
    }
  });

  it('the frame takes highlights only with a short string seed', () => {
    const h = { id: 't7', seed: '7', kind: 'thread', start: 0, end: 4 };
    expect(parseToFrame({ kind: 'highlight', seq: 1, highlights: [h] })).toEqual({ kind: 'highlight', seq: 1, highlights: [h] });
    for (const seed of [undefined, 7, 'x'.repeat(257)]) {
      expect(parseToFrame({ kind: 'highlight', seq: 1, highlights: [{ ...h, seed }] })).toBeUndefined();
    }
  });

  it('pins the same frame over the viewport while it asks to, keeping the doc’s place in the page', () => {
    setup();
    fromFrame({ kind: 'height', height: 1234 });
    const before = frame();
    fromFrame({ kind: 'fullscreen', on: 'yes' });
    expect(frame()).not.toHaveClass('fullscreen');

    fromFrame({ kind: 'fullscreen', on: true });
    expect(frame()).toBe(before);
    expect(frame()).toHaveClass('fullscreen');
    expect(frame().style.height).toBe('');
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
    expect((frame().parentElement as HTMLElement).style.height).toBe('1234px');
    expect(document.documentElement).toHaveClass('doc-fullscreen');

    fromFrame({ kind: 'fullscreen', on: false });
    expect(frame()).not.toHaveClass('fullscreen');
    expect(frame().style.height).toBe('1234px');
    expect(document.documentElement).not.toHaveClass('doc-fullscreen');
  });

  it('sends changes with the render, and alone when only they change', () => {
    const { view, posted } = setup();
    const changes = [{ id: 'change-0', start: 0, end: 4, removed: 'Old\n' }];
    view.rerender(<DocFrame source="Some **bold** text." changes={changes} />);
    view.rerender(<DocFrame source="New text." changes={changes} />);
    // Not again after the render, which would end the passages it has leaving.
    const next = [{ id: 'change-0', start: 0, end: 5, removed: 'Older\n' }];
    view.rerender(<DocFrame source="Newer text." changes={next} />);
    expect(posted.slice(2)).toEqual([
      { kind: 'changes', seq: 1, changes },
      { kind: 'render', seq: 2, source: 'New text.', view: 'rendered', highlights: [], changes },
      { kind: 'render', seq: 3, source: 'Newer text.', view: 'rendered', highlights: [], changes: next },
    ]);
  });

  it('gives the frame the device’s text size before its first render, and again when another is chosen', () => {
    setTextSize('larger');
    try {
      const { posted } = setup();
      expect(posted.map((m) => m.kind)).toEqual(['text-size', 'render']);
      expect(posted[0]).toMatchObject({ kind: 'text-size', size: 'larger' });
      act(() => setTextSize('smaller'));
      expect(posted.slice(2)).toEqual([{ kind: 'text-size', seq: 1, size: 'smaller' }]);
    } finally {
      setTextSize('default');
    }
  });

  it('the frame takes a text size only as one of the steps, whatever render it comes in', () => {
    for (const size of TEXT_SIZES) expect(parseToFrame({ kind: 'text-size', seq: 0, size })).toEqual({ kind: 'text-size', seq: 0, size });
    for (const size of [undefined, 'huge', 1.25, '125%']) expect(parseToFrame({ kind: 'text-size', seq: 0, size })).toBeUndefined();
  });

  it('renders again in the view switched to, keeping its highlights and changes', () => {
    const { view, posted } = setup();
    const highlights = [{ id: 't', seed: '1', kind: 'thread' as const, start: 0, end: 4 }];
    const changes = [{ id: 'change-0', start: 0, end: 4, removed: 'Old\n' }];
    view.rerender(<DocFrame source="Some **bold** text." highlights={highlights} changes={changes} />);
    view.rerender(<DocFrame source="Some **bold** text." view="source" highlights={highlights} changes={changes} />);
    expect(posted.at(-1)).toEqual({ kind: 'render', seq: 2, source: 'Some **bold** text.', view: 'source', highlights, changes });
  });

  it('passes on the blocks of the current render that failed to draw, and a tap on Send to agent as the failure it names', () => {
    const source = '```mermaid\ngraph TD\n  A-->\n```\n';
    const blocks: DrawnBlocks[] = [];
    const sends: RenderFailure[] = [];
    const props = { onBlocks: (b: DrawnBlocks) => blocks.push(b), onSendProblem: (f: RenderFailure) => sends.push(f) };
    const view = render(<DocFrame source={source} {...props} />);
    const posted: unknown[] = [];
    vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => void posted.push(m));
    fromFrame({ kind: 'ready' });

    const failed = { id: 'block-0', block: 'mermaid', error: 'Parse error', source: { start: 0, end: 30 } };
    // About an earlier render, with an error over the frame's bound, or a block it doesn't know: dropped.
    fromFrame({ kind: 'blocks', seq: 0, failed: [failed], drawn: [] });
    fromFrame({ kind: 'blocks', seq: 1, failed: [{ ...failed, error: 'x'.repeat(MAX_RENDER_ERROR + 1) }], drawn: [] });
    fromFrame({ kind: 'blocks', seq: 1, failed: [{ ...failed, block: 'katex' }], drawn: [] });
    // A range past the source isn't one of its blocks.
    const outside = { ...failed, id: 'block-1', source: { start: 0, end: 500 } };
    fromFrame({ kind: 'blocks', seq: 1, failed: [failed, outside], drawn: [{ start: 0, end: 30 }, { start: 40, end: 500 }] });
    expect(blocks).toEqual([{ source, failed: [failed, { ...outside, source: undefined }], drawn: [{ start: 0, end: 30 }] }]);

    fromFrame({ kind: 'send-problem', seq: 0, id: 'block-0' });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-9' });
    fromFrame({ kind: 'send-problem', seq: 1, id: 'block-0' });
    expect(sends).toEqual([failed]);

    const problems = [{ id: 'block-0', state: 'sent' as const }];
    view.rerender(<DocFrame source={source} problems={problems} {...props} />);
    expect(posted.at(-1)).toEqual({ kind: 'problems', seq: 1, problems });
    // A new render's blocks are new ones.
    view.rerender(<DocFrame source="Fixed." problems={problems} {...props} />);
    fromFrame({ kind: 'send-problem', seq: 2, id: 'block-0' });
    expect(sends).toEqual([failed]);
  });

  it('the frame takes what each failed block offers only as offer or sent', () => {
    const problems = [{ id: 'block-0', state: 'offer' }];
    expect(parseToFrame({ kind: 'problems', seq: 1, problems })).toEqual({ kind: 'problems', seq: 1, problems });
    expect(parseToFrame({ kind: 'problems', seq: 1, problems: [{ id: 'block-0', state: 'send' }] })).toBeUndefined();
  });

  it('drops the frame once the doc navigates it away', () => {
    const { posted } = setup();
    fireEvent.load(frame());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.load(frame());
    expect(screen.getByRole('alert')).toHaveTextContent("This doc tried to leave the page it's shown in");
    expect(document.querySelector('iframe')).toBeNull();
    expect(posted.filter((m) => m.kind === 'render')).toHaveLength(1);
  });

  describe('the owner’s place', () => {
    // The page scrolled to 500, which the place's scrolls start from.
    function scrolled() {
      const scrolls: { top: number; height: string }[] = [];
      vi.spyOn(window, 'scrollTo').mockImplementation(((o: ScrollToOptions) => {
        scrolls.push({ top: o.top!, height: frame().style.height });
      }) as typeof window.scrollTo);
      Object.defineProperty(window, 'scrollY', { value: 500, configurable: true });
      onTestFinished(() => void Reflect.deleteProperty(window, 'scrollY'));
      return scrolls;
    }

    it('sends the frame the view in its coordinates once ready, and again when the page scrolls it elsewhere', () => {
      const { views } = setup();
      expect(views).toEqual([{ kind: 'view', seq: 1, top: 0, bottom: window.innerHeight, moved: 0 }]);
      vi.spyOn(frame(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -400, 800, 3000));
      fireEvent.scroll(window);
      fireEvent.scroll(window);
      expect(views).toEqual([
        { kind: 'view', seq: 1, top: 0, bottom: window.innerHeight, moved: 0 },
        { kind: 'view', seq: 1, top: 400, bottom: 400 + window.innerHeight, moved: 0 },
      ]);
    });

    it('scrolls the page by as much as the place moved, at once and at the height the frame gives with it, and tells the frame it took it', () => {
      const { views } = setup();
      const scrolls = scrolled();
      fromFrame({ kind: 'place', id: 3, by: 120.5, height: 4000 });
      expect(scrolls).toEqual([{ top: 620.5, height: '4000px' }]);
      expect(window.scrollTo).toHaveBeenCalledWith({ top: 620.5, behavior: 'instant' });
      expect(views.at(-1)).toMatchObject({ kind: 'view', moved: 3 });
      for (const bad of [{ id: -1 }, { by: '5' }, { by: Infinity }, { height: -1 }]) fromFrame({ kind: 'place', id: 4, by: 5, height: 10, ...bad });
      expect(scrolls).toHaveLength(1);
    });

    it('doesn’t scroll while the page scrolls smoothly to a passage the owner asked for, so a re-layout can’t undo it, and does once it ends', () => {
      const { views } = setup();
      const scrolls = scrolled();
      scrollToPassage(document.body, [{ top: 5000, left: 0, width: 10, height: 16 }]);
      expect(window.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
      fromFrame({ kind: 'place', id: 1, by: 80, height: 3000 });
      expect(scrolls).toHaveLength(1);
      // The frame reads the place again from where the page is.
      expect(views.at(-1)).toMatchObject({ kind: 'view', moved: 1 });
      fireEvent(window, new Event('scrollend'));
      fromFrame({ kind: 'place', id: 2, by: 80, height: 3080 });
      expect(scrolls.at(-1)).toEqual({ top: 580, height: '3080px' });
    });

    it('doesn’t scroll at the page’s top', () => {
      const { views } = setup();
      const scrolls = scrolled();
      Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
      fromFrame({ kind: 'place', id: 1, by: 2, height: 3000 });
      expect(scrolls).toEqual([]);
      expect(views.at(-1)).toMatchObject({ kind: 'view', moved: 1 });
    });

    it('doesn’t scroll, nor send the view, while the frame shows a block over the viewport', () => {
      const { views } = setup();
      const scrolls = scrolled();
      fromFrame({ kind: 'fullscreen', on: true });
      fireEvent.scroll(window);
      fromFrame({ kind: 'place', id: 1, by: 80, height: 3000 });
      expect(scrolls).toEqual([]);
      expect(views).toHaveLength(1);

      fromFrame({ kind: 'fullscreen', on: false }, { kind: 'place', id: 2, by: 80, height: 3000 });
      expect(scrolls).toEqual([{ top: 580, height: '3000px' }]);
    });

    it('asks where ranges and points are after the render, once per ask, and passes on the answer about the render shown', () => {
      const answers: [SidesAsked, Sides][] = [];
      const asked: SidesAsked = { ranges: [{ start: 0, end: 4 }], points: [9] };
      const props = { onSides: (a: SidesAsked, s: Sides) => answers.push([a, s]) };
      const view = render(<DocFrame source="Some text." sides={asked} {...props} />);
      const posted: { kind: string }[] = [];
      vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => void posted.push(m as { kind: string }));
      fromFrame({ kind: 'ready' });
      view.rerender(<DocFrame source="Some text." sides={asked} {...props} />);
      expect(posted.filter((m) => m.kind !== 'view' && m.kind !== 'text-size')).toEqual([
        { kind: 'render', seq: 1, source: 'Some text.', view: 'rendered', highlights: [], changes: [] },
        { kind: 'sides', seq: 1, id: 1, ranges: [{ start: 0, end: 4 }], points: [9] },
      ]);

      // Another ask's, about another render, one side short, not a side, a box short, or not a box: dropped.
      const box = { top: 10, left: 0, width: 40, height: 20 };
      fromFrame({ kind: 'sides', seq: 1, id: 2, ranges: ['in'], points: ['in'], boxes: [box, null] });
      fromFrame({ kind: 'sides', seq: 0, id: 1, ranges: ['in'], points: ['in'], boxes: [box, null] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['in'], points: [], boxes: [box] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['left'], points: ['in'], boxes: [box, null] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['in'], points: ['in'], boxes: [box] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['in'], points: ['in'], boxes: [box, { top: 0 }] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['above'], points: ['below'], boxes: [box, null] });
      fromFrame({ kind: 'sides', seq: 1, id: 1, ranges: ['in'], points: ['in'], boxes: [box, null] });
      expect(answers).toEqual([[asked, { ranges: ['above'], points: ['below'], boxes: [box, null] }]]);

      // Asked about a render, answered after the next one.
      const again: SidesAsked = { ranges: [] };
      view.rerender(<DocFrame source="Some text." sides={again} {...props} />);
      view.rerender(<DocFrame source="Other text." sides={again} {...props} />);
      fromFrame({ kind: 'sides', seq: 1, id: 2, ranges: [], points: [], boxes: [] });
      expect(answers).toHaveLength(1);
    });

    it('asks where a range is drawn after the render, once per ask, and passes on the answer about the render shown', () => {
      const answers: [BoundsAsked, Rect | null][] = [];
      const asked: BoundsAsked = { start: 0, end: 4 };
      const props = { onBounds: (a: BoundsAsked, r: Rect | null) => answers.push([a, r]) };
      const view = render(<DocFrame source="Some text." bounds={asked} {...props} />);
      const posted: { kind: string }[] = [];
      vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => void posted.push(m as { kind: string }));
      fromFrame({ kind: 'ready' });
      view.rerender(<DocFrame source="Some text." bounds={asked} {...props} />);
      expect(posted.filter((m) => m.kind !== 'view' && m.kind !== 'text-size')).toEqual([
        { kind: 'render', seq: 1, source: 'Some text.', view: 'rendered', highlights: [], changes: [] },
        { kind: 'bounds', seq: 1, id: 1, start: 0, end: 4 },
      ]);

      // Another ask's, about another render, or not a box: dropped.
      const rect = { top: 10, left: 20, width: 30, height: 16 };
      fromFrame({ kind: 'bounds', seq: 1, id: 2, rect });
      fromFrame({ kind: 'bounds', seq: 0, id: 1, rect: { ...rect, top: 99 } });
      fromFrame({ kind: 'bounds', seq: 1, id: 1, rect: { ...rect, width: -1 } });
      fromFrame({ kind: 'bounds', seq: 1, id: 1, rect });
      fromFrame({ kind: 'bounds', seq: 1, id: 1, rect: null });
      expect(answers).toEqual([[asked, rect]]);

      // A range that maps to nothing drawn.
      const nothing: BoundsAsked = { start: 4, end: 5 };
      view.rerender(<DocFrame source="Some text." bounds={nothing} {...props} />);
      fromFrame({ kind: 'bounds', seq: 1, id: 2, rect: null });
      expect(answers.at(-1)).toEqual([nothing, null]);

      // Asked about a render, answered after the next one.
      const again: BoundsAsked = { start: 0, end: 4 };
      view.rerender(<DocFrame source="Some text." bounds={again} {...props} />);
      view.rerender(<DocFrame source="Other text." bounds={again} {...props} />);
      fromFrame({ kind: 'bounds', seq: 1, id: 3, rect });
      expect(answers).toHaveLength(2);
    });

    describe('a link to a fragment', () => {
      // The frame at 100 from the window's top, and the page scrolled to 500.
      function placed() {
        Object.defineProperty(window, 'scrollY', { value: 500, configurable: true });
        onTestFinished(() => void Reflect.deleteProperty(window, 'scrollY'));
        vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 400, 5000));
        return vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      }
      const target = { top: 300, left: 0, width: 200, height: 24 };

      it('asks the frame where the fragment of a link clicked in it is, decoded, instead of passing the link on, and scrolls the page to bring it to the top', () => {
        const links: string[] = [];
        const { view, posted } = setup();
        view.rerender(<DocFrame source="Some **bold** text." onLink={(href) => links.push(href)} />);
        const scrolled = placed();
        const pushed = vi.spyOn(window.history, 'pushState');
        fromFrame({ kind: 'link', href: '#caf%C3%A9-menu' }, { kind: 'link', href: 'other.md#steps' });
        expect(links).toEqual(['other.md#steps']);
        expect(posted.filter((m) => m.kind === 'anchor')).toEqual([{ kind: 'anchor', seq: 1, id: 1, fragment: 'café-menu' }]);

        // About another render, or nothing drawn: no scroll.
        fromFrame({ kind: 'anchor', seq: 0, id: 1, rect: target }, { kind: 'anchor', seq: 1, id: 1, rect: null });
        expect(scrolled).not.toHaveBeenCalled();
        fromFrame({ kind: 'anchor', seq: 1, id: 1, rect: target });
        expect(scrolled.mock.calls).toEqual([[{ top: 900, behavior: 'smooth' }]]);
        fireEvent(window, new Event('scrollend'));
        expect(pushed).not.toHaveBeenCalled();
      });

      it('scrolls only for the last fragment asked about, and not while a block shows over the viewport', () => {
        setup();
        const scrolled = placed();
        fromFrame({ kind: 'link', href: '#one' }, { kind: 'link', href: '#two' }, { kind: 'anchor', seq: 1, id: 1, rect: target });
        expect(scrolled).not.toHaveBeenCalled();
        fromFrame({ kind: 'fullscreen', on: true }, { kind: 'anchor', seq: 1, id: 2, rect: target });
        expect(scrolled).not.toHaveBeenCalled();
      });

      it('asks about the anchor given after the render, once per ask, and scrolls to it once found', () => {
        const asked = { fragment: 'usage' };
        const { view, posted } = setup();
        const scrolled = placed();
        view.rerender(<DocFrame source="Some **bold** text." anchor={asked} />);
        // Not before the frame drew the doc, after the height the page must be to scroll to it.
        expect(posted.filter((m) => m.kind === 'anchor')).toEqual([]);
        fromFrame({ kind: 'positions', seq: 1, positions: [] });
        view.rerender(<DocFrame source="Some **bold** text." anchor={asked} />);
        expect(posted.filter((m) => m.kind === 'anchor')).toEqual([{ kind: 'anchor', seq: 1, id: 1, fragment: 'usage' }]);
        fromFrame({ kind: 'anchor', seq: 1, id: 1, rect: null });
        expect(scrolled).not.toHaveBeenCalled();
        fromFrame({ kind: 'anchor', seq: 1, id: 1, rect: target });
        expect(scrolled).toHaveBeenCalledTimes(1);
        fireEvent(window, new Event('scrollend'));
      });

      it('asks about a line of the source view given as the anchor', () => {
        const { view, posted } = setup();
        fromFrame({ kind: 'positions', seq: 1, positions: [] });
        view.rerender(<DocFrame source="Some **bold** text." view="source" anchor={{ line: 42 }} />);
        expect(posted.filter((m) => m.kind === 'anchor')).toEqual([{ kind: 'anchor', seq: 2, id: 1, fragment: '', line: 42 }]);
      });

      it('the frame takes an ask about a fragment only with an id, a string fragment no longer than a link and, if any, a line from 1', () => {
        expect(parseToFrame({ kind: 'anchor', seq: 1, id: 2, fragment: 'usage' })).toEqual({ kind: 'anchor', seq: 1, id: 2, fragment: 'usage' });
        expect(parseToFrame({ kind: 'anchor', seq: 1, id: 2, fragment: '', line: 42 })).toEqual({ kind: 'anchor', seq: 1, id: 2, fragment: '', line: 42 });
        for (const bad of [{ id: -1 }, { id: '2' }, { fragment: 3 }, { fragment: 'x'.repeat(8 * 1024 + 1) }, { line: 0 }, { line: 1.5 }, { line: '42' }]) {
          expect(parseToFrame({ kind: 'anchor', seq: 1, id: 2, fragment: 'usage', ...bad })).toBeUndefined();
        }
        expect(parseFromFrame({ kind: 'anchor', seq: 1, id: 2, rect: null })).toEqual({ kind: 'anchor', seq: 1, id: 2, rect: null });
        expect(parseFromFrame({ kind: 'anchor', seq: 1, id: 2, rect: { top: 0 } })).toBeUndefined();
      });
    });

    it('tells the frame what a new version of the doc shown changed, with the render, and not about a doc the owner switched to or another view', () => {
      const line = {};
      const view = render(<DocFrame source={'a\nb\n'} versionOf={line} />);
      const posted: { kind: string; edits?: unknown }[] = [];
      vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => void posted.push(m as (typeof posted)[number]));
      fromFrame({ kind: 'ready' });
      const renders = () => posted.filter((m) => m.kind === 'render').map((m) => m.edits);

      view.rerender(<DocFrame source={'a\nB\n'} versionOf={line} />);
      view.rerender(<DocFrame source={'a\nB\nc\n'} versionOf={{}} />);
      view.rerender(<DocFrame source={'a\nB\nc\n'} versionOf={line} />);
      view.rerender(<DocFrame source={'a\nB\nc\nd\n'} versionOf={line} view="source" />);
      view.rerender(<DocFrame source={'a\nB\nc\nd\ne\n'} versionOf={undefined} view="source" />);
      view.rerender(<DocFrame source={'a\nB\nc\nd\ne\nf\n'} versionOf={undefined} view="source" />);
      expect(renders()).toEqual([undefined, [{ from: 2, to: 4, start: 2, end: 4 }], undefined, undefined, undefined, undefined]);
    });

    it('sends the flash given with a new source with its render, so the frame lays out what leaves with it, and one given alone alone', () => {
      const flash: Flash = { ranges: [{ start: 0, end: 2 }], removed: [{ id: 'change-0', start: 2, end: 2, removed: 'b\n' }] };
      // Given before the frame is ready: not with its first render.
      const view = render(<DocFrame source={'a\nb\n'} flash={{ ranges: [] }} />);
      const posted: { kind: string; flash?: unknown }[] = [];
      vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => void posted.push(m as (typeof posted)[number]));
      fromFrame({ kind: 'ready' });
      view.rerender(<DocFrame source={'a\n'} flash={flash} />);
      const again: Flash = { ranges: [{ start: 0, end: 1 }] };
      view.rerender(<DocFrame source={'a\n'} flash={again} />);
      expect(posted.filter((m) => m.kind === 'render' || m.kind === 'flash')).toEqual([
        { kind: 'render', seq: 1, source: 'a\nb\n', view: 'rendered', highlights: [], changes: [] },
        { kind: 'render', seq: 2, source: 'a\n', view: 'rendered', highlights: [], changes: [], flash: { ranges: flash.ranges, points: [], words: [], removed: flash.removed, struck: [] } },
        { kind: 'flash', seq: 2, ranges: again.ranges, points: [], words: [], removed: [], struck: [] },
      ]);
    });

    it('the frame takes a render’s edits only as ranges of offsets, and its flash only as a flash', () => {
      const render = { kind: 'render', seq: 1, source: 'a', view: 'rendered', highlights: [], changes: [] };
      const edits = [{ from: 0, to: 2, start: 0, end: 1 }];
      const flash = { ranges: [{ start: 0, end: 1 }], points: [1], words: [], removed: [], struck: [] };
      expect(parseToFrame({ ...render, edits, flash })).toEqual({ ...render, edits, flash });
      expect(parseToFrame(render)).toEqual(render);
      for (const bad of [{}, [{ ...edits[0], to: -1 }], [{ ...edits[0], start: 2 }], [{ ...edits[0], from: '0' }]]) {
        expect(parseToFrame({ ...render, edits: bad })).toBeUndefined();
      }
      for (const bad of [[], 'flash', { ...flash, points: ['1'] }, { ...flash, removed: undefined }]) {
        expect(parseToFrame({ ...render, flash: bad })).toBeUndefined();
      }
    });

    it('the frame takes a view only from top to bottom, as finite numbers', () => {
      expect(parseToFrame({ kind: 'view', seq: 0, top: -20, bottom: 700, moved: 2 })).toEqual({ kind: 'view', seq: 0, top: -20, bottom: 700, moved: 2 });
      for (const bad of [{ top: 800 }, { bottom: NaN }, { moved: -1 }, { top: '0' }]) {
        expect(parseToFrame({ kind: 'view', seq: 0, top: -20, bottom: 700, moved: 2, ...bad })).toBeUndefined();
      }
    });
  });

  describe('the field a block is edited in', () => {
    const SOURCE = 'Intro.\n\nThe relay keeps state.\n';
    const field: ShownField = { range: { start: 8, end: 30 }, text: 'The relay keeps state.', block: 'paragraph', draft: 'The relay keeps state.', state: 'editing' };
    const open = { id: 1, start: 8, end: 30, text: 'The relay keeps state.', block: 'paragraph', draft: 'The relay keeps state.' };

    it('opens the field it’s given once edits are on, sends it with each render, its strip when it changes, and closes it', () => {
      const { view, posted } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits edit={field} />);
      expect(posted.slice(2)).toEqual([
        { kind: 'edits', seq: 1, on: true },
        { kind: 'edit-open', seq: 1, ...open },
      ]);
      // A new draft is the frame's own report: nothing goes back.
      view.rerender(<DocFrame source={SOURCE} edits edit={{ ...field, draft: 'The relay keeps no state.' }} />);
      expect(posted).toHaveLength(4);

      const moved = `Added.\n\n${SOURCE}`;
      const there = { ...field, range: { start: 16, end: 38 }, draft: 'The relay keeps no state.' };
      view.rerender(<DocFrame source={moved} edits edit={there} />);
      expect(posted.at(-1)).toEqual({
        kind: 'render',
        seq: 2,
        source: moved,
        view: 'rendered',
        highlights: [],
        changes: [],
        edit: { ...open, start: 16, end: 38, draft: 'The relay keeps no state.' },
      });

      view.rerender(<DocFrame source={moved} edits edit={{ ...there, state: 'saving' }} />);
      view.rerender(<DocFrame source={moved} edits edit={{ ...there, state: 'refused', reason: 'Too big.' }} />);
      view.rerender(<DocFrame source={moved} edits />);
      expect(posted.slice(5)).toEqual([
        { kind: 'edit-strip', seq: 2, id: 1, state: 'saving' },
        { kind: 'edit-strip', seq: 2, id: 1, state: 'refused', reason: 'Too big.' },
        { kind: 'edit-close', seq: 2, id: 1 },
      ]);
      // The next field is another.
      view.rerender(<DocFrame source={moved} edits edit={there} />);
      expect(posted.at(-1)).toMatchObject({ kind: 'edit-open', id: 2 });
    });

    it('shows no field while edits are off, and opens the one given again, with its draft and strip, once they’re on', () => {
      const { view, posted } = setup(SOURCE);
      const refused = { ...field, draft: 'The relay keeps no state.', state: 'refused', reason: 'Too big.' } as const;
      view.rerender(<DocFrame source={SOURCE} edit={refused} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={refused} />);
      const again = { ...open, draft: 'The relay keeps no state.', state: 'refused', reason: 'Too big.' };
      expect(posted.slice(2)).toEqual([
        { kind: 'edits', seq: 1, on: true },
        { kind: 'edit-open', seq: 1, ...again },
      ]);
      view.rerender(<DocFrame source={SOURCE} edit={refused} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={refused} />);
      expect(posted.slice(4)).toEqual([
        { kind: 'edits', seq: 1, on: false },
        { kind: 'edit-close', seq: 1, id: 1 },
        { kind: 'edits', seq: 1, on: true },
        { kind: 'edit-open', seq: 1, ...again, id: 2 },
      ]);
    });

    it('sends the field’s strip with each render, so a field the frame lays out anew shows it', () => {
      const { view, posted } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits edit={field} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={{ ...field, state: 'saving' }} />);
      view.rerender(<DocFrame source={SOURCE} view="source" edits edit={{ ...field, state: 'saving' }} />);
      expect(posted.at(-1)).toMatchObject({ kind: 'render', view: 'source', edit: { ...open, state: 'saving' } });
    });

    it('tells the frame a field is edited as it reads, and lays the same field out again when that changes', () => {
      const { view, posted } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits edit={{ ...field, rendered: true }} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={{ ...field, draft: 'The relay.', rendered: true }} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={{ ...field, draft: 'The relay.' }} />);
      expect(posted.slice(3)).toEqual([
        { kind: 'edit-open', seq: 1, ...open, rendered: true },
        { kind: 'edit-open', seq: 1, ...open, draft: 'The relay.' },
      ]);
      expect(parseToFrame({ kind: 'edit-open', seq: 1, ...open, rendered: true })).toEqual({ kind: 'edit-open', seq: 1, ...open, rendered: true });
      expect(parseToFrame({ kind: 'edit-open', seq: 1, ...open, rendered: 'yes' })).toBeUndefined();
    });

    it('passes on what the owner does in the field open, and nothing about another', () => {
      const did: string[] = [];
      const props = {
        onEditDraft: (t: string) => did.push(`draft ${t}`),
        onEditSave: (t: string) => did.push(`save ${t}`),
        onEditCancel: () => did.push('cancel'),
        onEditEscape: () => did.push('escape'),
      };
      const { view } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits edit={field} {...props} />);
      fromFrame({ kind: 'edit-draft', id: 1, text: 'a' });
      fromFrame({ kind: 'edit-save', id: 1, text: 'b' });
      fromFrame({ kind: 'edit-cancel', id: 1 });
      fromFrame({ kind: 'edit-escape', id: 1 });
      for (const kind of ['edit-draft', 'edit-save', 'edit-cancel', 'edit-escape']) fromFrame({ kind, id: 2, text: 'c' });
      view.rerender(<DocFrame source={SOURCE} edits {...props} />);
      fromFrame({ kind: 'edit-save', id: 1, text: 'd' });
      expect(did).toEqual(['draft a', 'save b', 'cancel', 'escape']);
    });

    it('the frame takes a field only with offsets, its source and draft under the doc size limit, and a kind the picker names', () => {
      expect(parseToFrame({ kind: 'edit-open', seq: 1, ...open })).toEqual({ kind: 'edit-open', seq: 1, ...open });
      const bare = { id: 1, start: 8, end: 30, text: 'The relay keeps state.' };
      expect(parseToFrame({ kind: 'edit-open', seq: 1, ...bare })).toEqual({ kind: 'edit-open', seq: 1, ...bare });
      const refused = { ...open, state: 'refused', reason: 'Too big.' };
      expect(parseToFrame({ kind: 'edit-open', seq: 1, ...refused })).toEqual({ kind: 'edit-open', seq: 1, ...refused });
      for (const bad of [{ id: -1 }, { start: 31 }, { text: 1 }, { block: 'chart' }, { draft: 'x'.repeat(MAX_DOC + 1) }, { state: 'saved' }, { reason: 'x'.repeat(4097) }]) {
        expect(parseToFrame({ kind: 'edit-open', seq: 1, ...open, ...bad })).toBeUndefined();
      }
      const render = { kind: 'render', seq: 1, source: SOURCE, view: 'rendered', highlights: [], changes: [] };
      expect(parseToFrame({ ...render, edit: open })).toEqual({ ...render, edit: open });
      expect(parseToFrame({ ...render, edit: { ...open, end: 'x' } })).toBeUndefined();
      expect(parseToFrame({ kind: 'edit-strip', seq: 1, id: 1, state: 'refused', reason: 'Too big.' })).toEqual({ kind: 'edit-strip', seq: 1, id: 1, state: 'refused', reason: 'Too big.' });
      expect(parseToFrame({ kind: 'edit-strip', seq: 1, id: 1, state: 'saved' })).toBeUndefined();
      expect(parseToFrame({ kind: 'edits', seq: 1, on: 'yes' })).toBeUndefined();
      expect(parseToFrame({ kind: 'edits', seq: 1, on: true, bar: true })).toEqual({ kind: 'edits', seq: 1, on: true, bar: true });
      expect(parseToFrame({ kind: 'edits', seq: 1, on: true, bar: 1 })).toBeUndefined();
      expect(parseToFrame({ kind: 'edits', seq: 1, on: true, held: true })).toEqual({ kind: 'edits', seq: 1, on: true, held: true });
      expect(parseToFrame({ kind: 'edits', seq: 1, on: true, held: 1 })).toBeUndefined();
      for (const kind of ['edit-reveal', 'edit-flush']) expect(parseToFrame({ kind, seq: 1, id: 1 })).toEqual({ kind, seq: 1, id: 1 });
      expect(parseFromFrame({ kind: 'edit-flushed', id: 1, long: true })).toEqual({ kind: 'edit-flushed', id: 1, long: true });
      expect(parseFromFrame({ kind: 'edit-flushed', id: 1 })).toBeUndefined();
      expect(parseToFrame({ kind: 'edit-press-save', seq: 1, id: 1 })).toEqual({ kind: 'edit-press-save', seq: 1, id: 1 });
      expect(parseToFrame({ kind: 'edit-press-save', seq: 1, id: -1 })).toBeUndefined();
    });

    it('says whether the page’s bar holds the field’s Cancel and Save, and asks the field open to save once for each ask', () => {
      const { view, posted } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits editBar edit={field} />);
      const ask = {};
      view.rerender(<DocFrame source={SOURCE} edits editBar edit={field} saveEdit={ask} />);
      view.rerender(<DocFrame source={SOURCE} edits editBar edit={{ ...field, draft: 'The relay.' }} saveEdit={ask} />);
      view.rerender(<DocFrame source={SOURCE} edits edit={field} saveEdit={{}} />);
      view.rerender(<DocFrame source={SOURCE} edits saveEdit={{}} />);
      expect(posted.slice(2)).toEqual([
        { kind: 'edits', seq: 1, on: true, bar: true },
        { kind: 'edit-open', seq: 1, ...open },
        { kind: 'edit-press-save', seq: 1, id: 1 },
        { kind: 'edits', seq: 1, on: true },
        { kind: 'edit-press-save', seq: 1, id: 1 },
        { kind: 'edit-close', seq: 1, id: 1 },
      ]);
    });

    it('scrolls at once, the least that shows what the field open needs, and for nothing another asks', () => {
      const { view } = setup(SOURCE);
      view.rerender(<DocFrame source={SOURCE} edits edit={field} />);
      Object.defineProperty(window, 'scrollY', { value: 500, configurable: true });
      const scrolled = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 400, 5000));
      const bottom = window.innerHeight - 100;
      fromFrame({ kind: 'edit-show', id: 2, top: bottom, bottom: bottom + 40 });
      fromFrame({ kind: 'edit-show', id: 1, top: bottom + 40, bottom });
      fromFrame({ kind: 'edit-show', id: 1, top: bottom - 40, bottom });
      expect(scrolled).not.toHaveBeenCalled();
      fromFrame({ kind: 'edit-show', id: 1, top: bottom, bottom: bottom + 40 });
      expect(scrolled.mock.calls).toEqual([[{ top: 540, behavior: 'instant' }]]);
    });

    it('drops a draft or save past the doc size limit, in UTF-8 bytes', () => {
      const at = 'x'.repeat(MAX_DOC);
      // Two bytes each.
      const accented = 'é'.repeat(MAX_DOC / 2 + 1);
      for (const kind of ['edit-draft', 'edit-save'] as const) {
        expect(parseFromFrame({ kind, id: 1, text: at })).toEqual({ kind, id: 1, text: at });
        expect(parseFromFrame({ kind, id: 1, text: `${at}x` })).toBeUndefined();
        expect(parseFromFrame({ kind, id: 1, text: accented })).toBeUndefined();
        expect(parseFromFrame({ kind, id: 1, text: accented.slice(1) })).toEqual({ kind, id: 1, text: accented.slice(1) });
      }
    });
  });

  it('fetches the new version when the frame is of another build than the page', async () => {
    const update = vi.fn(async () => {});
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration: async () => ({ update }) }, configurable: true });
    try {
      render(<DocFrame source="Text." />);
      fromFrame({ kind: 'ready', build: BUILD });
      fromFrame({ kind: 'ready', build: 'newer' });
      fromFrame({ kind: 'ready' });
      await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it('sends an image’s bytes to the frame once, then only the images whose state changed', async () => {
    const content = new Uint8Array([0x89, 0x50]);
    const open = vi.fn((_from: string, link: string, noRequest?: boolean): Promise<FileOutcome> =>
      Promise.resolve(
        link === 'a.png'
          ? { kind: 'image', path: 'a.png', mediaType: 'image/png', content }
          : { kind: 'refused', reason: noRequest ? OpenFileRefusal_Reason.NEEDS_APPROVAL : OpenFileRefusal_Reason.TOO_MANY_REQUESTS, message: '', path: 'b.png' },
      ),
    );
    render(<DocFrame source="![a](a.png) ![b](b.png)" images={{ from: 'doc.md', open }} />);
    const sent: { src: string; state: string }[][] = [];
    vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation((m: unknown) => {
      const message = m as { kind: string; images?: { src: string; state: string }[] };
      if (message.kind === 'images') sent.push(message.images!);
    });
    fromFrame({ kind: 'ready' }, { kind: 'images', srcs: ['a.png', 'b.png'] });
    await waitFor(() => expect(sent.flat().map((i) => `${i.src} ${i.state}`)).toEqual(['a.png drawn', 'b.png asks']));

    const before = sent.length;
    fromFrame({ kind: 'show-image', src: 'b.png' });
    await waitFor(() => expect(sent.slice(before).flat().at(-1)).toMatchObject({ src: 'b.png', state: 'asks', note: expect.stringMatching(/^Not asked/) }));
    expect(sent.slice(before).flat().map((i) => i.src)).toEqual(['b.png', 'b.png']);
  });
});
