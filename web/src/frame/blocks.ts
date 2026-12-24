// The controls of the doc's diagrams and tables, drawn in the frame like the rest of the doc:
// a diagram zooms, pans and shows its code, a large table
// scrolls both ways under a height limit, and either opens full screen. Full screen is the frame showing
// that block alone and asking the viewer to pin it over the whole viewport.
// Each control listens on the element made here, and controls only the blocks renderMarkdown made,
// never ones found by a selector, so the doc's own markup can't pose as either.
import { diagramScale } from './mermaid';
import type { Rendered } from './render';
import { FULLSCREEN_ZOOM_IN, TABLE_MAX_HEIGHT, WHEEL_ZOOM_BASE, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP } from './settings';

export interface BlockHooks {
  // Which view of a block shows changed, so highlights are painted again.
  remap(): void;
  // A block scrolled, zoomed or changed size, so highlights moved.
  moved(): void;
  // A block opened full screen, or closed it.
  fullscreen(on: boolean): void;
}

export interface Blocks {
  // The diagram of a Mermaid block was drawn: it gets its controls and shows instead of its code.
  drawn(block: Element, svg: SVGSVGElement): void;
  // The root's font size changed: the diagrams drawn are sized for it, at the zoom they had.
  rescale(): void;
  // The doc is replaced: leaves full screen and stops watching its blocks.
  dispose(): void;
}

interface Screen {
  block: HTMLElement;
  opener: HTMLButtonElement;
  closer: HTMLButtonElement;
  closed(): void;
}

function button(label: string, name: string, onClick: () => void, className?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.title = name;
  if (name !== label) b.setAttribute('aria-label', name);
  if (className) b.className = className;
  b.addEventListener('click', onClick);
  return b;
}

function element(tag: string, className: string, ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  e.append(...children);
  return e;
}

function toolbar(name: string, ...children: Node[]): HTMLElement {
  const t = element('div', 'block-toolbar', ...children);
  t.setAttribute('role', 'toolbar');
  t.setAttribute('aria-label', name);
  return t;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

export function setupBlocks({ tables, diagrams }: Pick<Rendered, 'tables' | 'diagrams'>, hooks: BlockHooks): Blocks {
  const observers: ResizeObserver[] = [];
  const observe = (callback: () => void, ...targets: Element[]) => {
    const o = new ResizeObserver(callback);
    for (const t of targets) o.observe(t);
    observers.push(o);
  };
  const rescales: (() => void)[] = [];

  let screen: Screen | undefined;
  const open = (s: Screen) => {
    close();
    screen = s;
    s.block.classList.add('fullscreen');
    hooks.fullscreen(true);
    s.closer.focus({ preventScroll: true });
  };
  const close = () => {
    const s = screen;
    if (!s) return;
    screen = undefined;
    s.block.classList.remove('fullscreen');
    hooks.fullscreen(false);
    s.closed();
    if (s.block.isConnected) s.opener.focus({ preventScroll: true });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && screen && !e.defaultPrevented) {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKey);

  for (const block of tables) table(block);

  function table(block: HTMLElement): void {
    const view = block.querySelector<HTMLElement>(':scope > .table-view')!;
    const t = view.querySelector('table')!;
    const rows = t.querySelectorAll(':scope > tbody > tr').length;
    const columns = Math.max(0, ...Array.from(t.rows, (r) => r.cells.length));
    let limited = true;
    const toggle = button('Show all rows', 'Show all rows', () => {
      limited = !limited;
      update();
      hooks.moved();
    });
    const opener = button(
      '⛶',
      'Full screen',
      () => {
        open({ block, opener, closer, closed: update });
        update();
      },
      'open',
    );
    const closer = button('✕', 'Close full screen', close, 'close');
    const bar = toolbar('Table', element('span', 'block-size', `${count(rows, 'row', 'rows')} · ${count(columns, 'column', 'columns')}`), toggle, opener, closer);
    const note = element('p', 'table-note', 'Only the first rows show: scroll the table, or show all rows.');
    block.prepend(bar);
    block.append(note);

    function update(): void {
      view.classList.toggle('limited', limited);
      toggle.textContent = limited ? 'Show all rows' : 'Limit height';
      toggle.title = toggle.textContent;
      const tall = t.offsetHeight > TABLE_MAX_HEIGHT;
      const wide = view.scrollWidth > view.clientWidth;
      const full = screen?.block === block;
      bar.hidden = !(tall || wide || full);
      toggle.hidden = !tall || full;
      note.hidden = !(tall && limited);
    }
    // The first column is fixed; a shadow shows the rest scrolls under it.
    view.addEventListener('scroll', () => view.classList.toggle('scrolled-x', view.scrollLeft > 0), { passive: true });
    observe(update, view, t);
    update();
  }

  function diagram(block: HTMLElement, svg: SVGSVGElement): void {
    const view = block.querySelector<HTMLElement>(':scope > .diagram-view')!;
    const code = block.querySelector<HTMLElement>(':scope > pre')!;
    const box = svg.viewBox.baseVal;
    const sized = box?.width && box.height ? { width: box.width, height: box.height } : undefined;
    const scale = diagramScale();
    let drawn: { width: number; height: number } = sized ? { width: sized.width * scale, height: sized.height * scale } : svg.getBoundingClientRect();
    if (!drawn.width || !drawn.height) return;
    svg.style.maxWidth = 'none';

    let zoom = 1;
    // In full screen, the zoom it opens at follows the screen's size until the owner zooms.
    let opening = false;
    let inline = { zoom, left: 0, top: 0 };

    const level = element('span', 'zoom-level');
    const zoomOut = button('−', 'Zoom out', () => zoomBy(1 / ZOOM_STEP));
    const zoomIn = button('+', 'Zoom in', () => zoomBy(ZOOM_STEP));
    const fit = button('Fit', 'Fit to width', () => {
      opening = false;
      setZoom(view.clientWidth / drawn.width);
    });
    const zoomControls = element('span', 'zoom-controls', zoomOut, level, zoomIn, fit);
    const rendered = button('Rendered', 'Rendered', () => setMode(true));
    const source = button('Source', 'Source', () => setMode(false));
    const modes = element('span', 'modes', rendered, source);
    const opener = button(
      '⛶',
      'Full screen',
      () => {
        inline = { zoom, left: view.scrollLeft, top: view.scrollTop };
        opening = true;
        open({ block, opener, closer, closed });
        fitScreen();
      },
      'open',
    );
    const closer = button('✕', 'Close full screen', close, 'close');
    block.prepend(toolbar('Diagram', modes, zoomControls, opener, closer));

    function closed(): void {
      opening = false;
      setZoom(inline.zoom);
      view.scrollLeft = inline.left;
      view.scrollTop = inline.top;
    }

    function fitScreen(): void {
      if (!opening || view.hidden) return;
      setZoom(Math.max(inline.zoom * FULLSCREEN_ZOOM_IN, Math.min(view.clientWidth / drawn.width, view.clientHeight / drawn.height)));
    }

    function zoomBy(f: number, x?: number, y?: number): void {
      opening = false;
      setZoom(zoom * f, x, y);
    }

    // Keeps the point at x, y (the view's center by default) where it is.
    function setZoom(z: number, x?: number, y?: number): void {
      const v = view.getBoundingClientRect();
      x ??= v.left + view.clientWidth / 2;
      y ??= v.top + view.clientHeight / 2;
      const before = svg.getBoundingClientRect();
      const fx = before.width ? (x - before.left) / before.width : 0.5;
      const fy = before.height ? (y - before.top) / before.height : 0.5;
      zoom = clampZoom(z);
      svg.setAttribute('width', String(drawn.width * zoom));
      svg.setAttribute('height', String(drawn.height * zoom));
      const after = svg.getBoundingClientRect();
      view.scrollLeft += after.left + fx * after.width - x;
      view.scrollTop += after.top + fy * after.height - y;
      level.textContent = `${Math.round(zoom * 100)}%`;
      zoomOut.disabled = zoom <= ZOOM_MIN;
      zoomIn.disabled = zoom >= ZOOM_MAX;
      pannable();
      hooks.moved();
    }

    function setMode(diagram: boolean): void {
      view.hidden = !diagram;
      code.hidden = diagram;
      zoomControls.hidden = !diagram;
      rendered.setAttribute('aria-pressed', String(diagram));
      source.setAttribute('aria-pressed', String(!diagram));
      hooks.remap();
    }

    // Dragging pans a diagram that doesn't fit its box, rather than selecting it.
    function pannable(): boolean {
      const p = view.scrollWidth > view.clientWidth || view.scrollHeight > view.clientHeight;
      view.classList.toggle('pannable', p);
      return p;
    }

    view.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        zoomBy(WHEEL_ZOOM_BASE ** e.deltaY, e.clientX, e.clientY);
      },
      { passive: false },
    );

    // The view lets the browser pan it by touch but leaves pinching to this.
    let pinch: { spread: number; zoom: number } | undefined;
    const spread = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    view.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2 && spread(e.touches) > 0) pinch = { spread: spread(e.touches), zoom };
      },
      { passive: true },
    );
    view.addEventListener(
      'touchmove',
      (e) => {
        if (!pinch || e.touches.length !== 2) return;
        e.preventDefault();
        const [a, b] = [e.touches[0], e.touches[1]];
        opening = false;
        setZoom((pinch.zoom * spread(e.touches)) / pinch.spread, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
      },
      { passive: false },
    );
    const endPinch = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = undefined;
    };
    view.addEventListener('touchend', endPinch);
    view.addEventListener('touchcancel', endPinch);

    view.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !pannable()) return;
      e.preventDefault();
      const start = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop };
      view.setPointerCapture(e.pointerId);
      view.classList.add('panning');
      const move = (m: PointerEvent) => {
        view.scrollLeft = start.left - (m.clientX - start.x);
        view.scrollTop = start.top - (m.clientY - start.y);
      };
      const end = () => {
        view.removeEventListener('pointermove', move);
        view.removeEventListener('pointerup', end);
        view.removeEventListener('pointercancel', end);
        view.classList.remove('panning');
      };
      view.addEventListener('pointermove', move);
      view.addEventListener('pointerup', end);
      view.addEventListener('pointercancel', end);
    });
    // Where dragging pans, a double click selects the diagram, which a selection there takes whole anyway.
    view.addEventListener('dblclick', () => document.getSelection()?.selectAllChildren(view));

    setMode(true);
    setZoom(1);
    view.scrollTo(0, 0);
    // The box keeps the height the diagram is drawn at, and zooming scrolls within it. In rem, so it
    // follows the root's font size as the diagram does.
    if (view.offsetHeight > 0) view.style.setProperty('--view-height', `${view.offsetHeight / scale / 16}rem`);
    observe(() => {
      fitScreen();
      pannable();
    }, view);

    // One with no view box keeps the size it was first shown at.
    if (sized) {
      rescales.push(() => {
        const now = diagramScale();
        drawn = { width: sized.width * now, height: sized.height * now };
        setZoom(zoom);
        fitScreen();
      });
    }
  }

  return {
    drawn(block, svg) {
      if (block instanceof HTMLElement && diagrams.includes(block)) diagram(block, svg);
    },
    rescale() {
      for (const r of rescales) r();
    },
    dispose() {
      close();
      document.removeEventListener('keydown', onKey);
      for (const o of observers) o.disconnect();
    },
  };
}
