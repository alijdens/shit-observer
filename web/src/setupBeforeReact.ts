// What React looks for in the window as it loads, so setupTests.ts imports this before anything of React's.

// jsdom has no AnimationEvent, but its styles have WebkitAnimation, which React takes for a browser that
// fires only webkitAnimationEnd: it would never hear an animationend.
if (typeof window !== 'undefined' && typeof window.AnimationEvent === 'undefined') {
  class AnimationEvent extends Event {
    readonly animationName: string;
    readonly elapsedTime: number;
    readonly pseudoElement: string;
    constructor(type: string, init: AnimationEventInit = {}) {
      super(type, init);
      this.animationName = init.animationName ?? '';
      this.elapsedTime = init.elapsedTime ?? 0;
      this.pseudoElement = init.pseudoElement ?? '';
    }
  }
  window.AnimationEvent = AnimationEvent;
}
