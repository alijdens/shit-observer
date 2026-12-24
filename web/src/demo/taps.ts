// The marks the demo draws where it taps, clicks and drags, above the app, and the pressed look of what it
// presses, so each change reads as following from a person's input.
import { sleep } from './player';
import './taps.css';

// At the script's own pace: how long a mark shows before its action, how long it takes to fade, and how
// long a drag takes from one word to the next.
const PRESS_MS = 450;
const LIFT_MS = 300;
const DRAG_MS = 250;

export interface Point {
  x: number;
  y: number;
}

export class Taps {
  // layer: where the marks go, over the whole window. speed: how many times faster than the script's own
  // pace it plays.
  constructor(
    private readonly layer: HTMLElement,
    private readonly speed: number,
    private readonly signal: AbortSignal,
  ) {
    layer.style.setProperty('--press', `${PRESS_MS / speed / 3}ms`);
    layer.style.setProperty('--lift', `${LIFT_MS / speed}ms`);
    layer.style.setProperty('--drag', `${DRAG_MS / speed}ms`);
  }

  // Presses el for a moment, with a mark on it, and then acts, as the mark lifts.
  async press(el: Element, act: () => Promise<void>): Promise<void> {
    el.setAttribute('data-demo-pressed', '');
    // Where it is pressed, as it may sink.
    const r = el.getBoundingClientRect();
    const mark = this.down({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    try {
      await sleep(PRESS_MS / this.speed, this.signal);
      await act();
    } finally {
      el.removeAttribute('data-demo-pressed');
      this.lift(mark);
    }
  }

  // Takes each step in turn, a mark following where each says it leaves the finger: put down after the
  // first, held there a moment, then dragged.
  async drag(steps: (() => Promise<Point>)[]): Promise<void> {
    let mark: HTMLElement | undefined;
    try {
      for (const step of steps) {
        const at = await step();
        if (mark) {
          this.move(mark, at);
          await sleep(DRAG_MS / this.speed, this.signal);
        } else {
          mark = this.down(at);
          await sleep(PRESS_MS / this.speed, this.signal);
        }
      }
    } finally {
      if (mark) this.lift(mark);
    }
  }

  private down(at: Point): HTMLElement {
    const mark = document.createElement('div');
    mark.className = 'demo-tap';
    this.move(mark, at);
    this.layer.append(mark);
    return mark;
  }

  private move(mark: HTMLElement, { x, y }: Point): void {
    mark.style.translate = `${x}px ${y}px`;
  }

  // Not bound to the round: a mark left as it ends goes with its layer.
  private lift(mark: HTMLElement): void {
    mark.classList.add('lifted');
    setTimeout(() => mark.remove(), LIFT_MS / this.speed);
  }
}
