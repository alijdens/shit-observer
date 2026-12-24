// The demo page's side of the camera (camera.ts): measures what the script points the camera at, in this
// window, and tells the landing page framing it, again whenever it moves, until the next camera step.
import { parseFromFrame, type Rect } from '../frame/messages';
import type { BoundsAsked } from '../viewer/DocFrame';
import { MOVE_MS, tellLanding } from './camera';
import type { CameraTarget } from './script';

export class Camera {
  private target: CameraTarget = { kind: 'page' };
  private zoom?: number;
  // The range's box in the doc frame, as the frame last reported it for the last ask.
  private asked?: BoundsAsked;
  private inFrame?: Rect | null;
  // What was told last, or '' when the target is new and is told even where it was.
  private told = '';
  private loop = 0;
  private readonly onFrame: (e: MessageEvent) => void;

  // ask asks the doc frame for a range's box, which bounded takes the answer of.
  constructor(
    private readonly speed: number,
    private readonly ask: (asked: BoundsAsked) => void,
  ) {
    // The range moves in the frame as the frame lays out anew, which it reports with its height and
    // positions; a scroll only moves the frame.
    this.onFrame = (e) => {
      if (this.target.kind !== 'range' || !docFrame() || e.source !== docFrame()!.contentWindow) return;
      const m = parseFromFrame(e.data);
      if (m?.kind === 'height' || m?.kind === 'positions') this.askBounds();
    };
    window.addEventListener('message', this.onFrame);
    const each = () => {
      this.measure();
      this.loop = requestAnimationFrame(each);
    };
    this.loop = requestAnimationFrame(each);
  }

  point(target: CameraTarget, zoom?: number): void {
    this.target = target;
    this.zoom = zoom;
    this.told = '';
    this.inFrame = undefined;
    this.askBounds();
    this.measure();
  }

  bounded(asked: BoundsAsked, rect: Rect | null): void {
    if (asked !== this.asked) return;
    this.inFrame = rect;
    this.measure();
  }

  stop(): void {
    cancelAnimationFrame(this.loop);
    window.removeEventListener('message', this.onFrame);
  }

  private askBounds(): void {
    if (this.target.kind !== 'range') return;
    this.asked = { start: this.target.start, end: this.target.end };
    this.ask(this.asked);
  }

  private measure(): void {
    const rect = this.rect();
    if (!rect) return;
    const told = JSON.stringify(rect);
    if (told === this.told) return;
    this.told = told;
    tellLanding({ kind: 'camera', rect, ...(this.zoom !== undefined && { zoom: this.zoom }), ms: MOVE_MS / this.speed });
  }

  private rect(): Rect | undefined {
    const t = this.target;
    if (t.kind === 'page') return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    if (t.kind === 'thread' || t.kind === 'composer') {
      // Found anew each time, as cards get drawn anew.
      const card = document.querySelector(t.kind === 'thread' ? `.threads-column article[data-thread="t${t.thread}"]` : '.threads-column form.composer');
      return card ? box(card.getBoundingClientRect()) : undefined;
    }
    const frame = docFrame();
    if (!frame || !this.inFrame) return undefined;
    // The frame's slot is the doc column, which the frame's rects are from.
    const at = frame.parentElement!.getBoundingClientRect();
    return { ...this.inFrame, left: at.left + this.inFrame.left, top: at.top + this.inFrame.top };
  }
}

function docFrame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>('iframe.doc-frame');
}

function box(r: DOMRect): Rect {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}
