// The home page's terminal (HomeDemo.tsx): what it shows at a time since the page was shown, one round
// on a loop until the idle line ends it.

export const COMMAND = 'share the plan via shit';
export const JOKE = ["Don't stand there looking, go ", 'shit', ' some specs!'] as const;
const JOKE_LENGTH = JOKE.join('').length;

// Times from a round's start, in ms.
export const ROUND = {
  typeFrom: 700,
  typeEvery: 60,
  enter: 2500,
  running: 3500,
  reply: 4500,
  link: 4700,
  pointerIn: 5000,
  tapIn: 5700,
  press: 6200,
  release: 6400,
  gone: 6700,
  jokeFrom: 7000,
  jokeEvery: 40,
  fade: 11400,
  length: 12000,
};

export type Frame = {
  typed: number;
  entered: boolean;
  work: 'thinking' | 'running' | 'ran' | null;
  reply: boolean;
  link: boolean;
  clicked: boolean;
  // The desktop's arrow: gliding onto the link, pressing it, fading.
  pointer: 'gliding' | 'pressed' | 'leaving' | null;
  // The soft circle where it lands; on a phone the finger's, over the link before it presses.
  mark: 'over' | 'pressed' | 'lifted' | null;
  // Characters of the idle line typed, from its first.
  joke: number | null;
  fading: boolean;
};

export type Options = { touch: boolean; idleAfterMs: number };

// The first round that reaches its click once the page has been shown for idleAfterMs.
function jokeRound(idleAfterMs: number): number {
  return Math.max(0, Math.ceil((idleAfterMs - ROUND.press) / ROUND.length));
}

export function frameAt(ms: number, { touch, idleAfterMs }: Options): Frame {
  const joking = jokeRound(idleAfterMs);
  const round = Math.min(Math.floor(ms / ROUND.length), joking);
  const t = ms - round * ROUND.length;
  const joke = round === joking;
  const at = (from: number) => t >= from;
  return {
    typed: Math.min(COMMAND.length, Math.max(0, Math.floor((t - ROUND.typeFrom) / ROUND.typeEvery))),
    entered: at(ROUND.enter),
    work: at(ROUND.reply) ? 'ran' : at(ROUND.running) ? 'running' : at(ROUND.enter) ? 'thinking' : null,
    reply: at(ROUND.reply),
    link: at(ROUND.link),
    clicked: at(ROUND.press),
    pointer:
      touch || !at(ROUND.pointerIn) || at(ROUND.gone)
        ? null
        : at(ROUND.release)
          ? 'leaving'
          : at(ROUND.press)
            ? 'pressed'
            : 'gliding',
    mark: at(ROUND.gone) ? null : at(ROUND.release) ? 'lifted' : at(ROUND.press) ? 'pressed' : touch && at(ROUND.tapIn) ? 'over' : null,
    joke: joke && at(ROUND.jokeFrom) ? Math.min(JOKE_LENGTH, Math.floor((t - ROUND.jokeFrom) / ROUND.jokeEvery) + 1) : null,
    fading: !joke && at(ROUND.fade),
  };
}

/** The round's clicked state, held still, for reduced motion. */
export const STILL: Frame = frameAt(ROUND.gone, { touch: true, idleAfterMs: Infinity });

// When the frame next changes after ms, or null once it never will.
export function nextChange(ms: number, options: Options): number | null {
  const joking = jokeRound(options.idleAfterMs);
  const round = Math.min(Math.floor(ms / ROUND.length), joking);
  const t = ms - round * ROUND.length;
  const typing = Array.from({ length: COMMAND.length }, (_, i) => ROUND.typeFrom + (i + 1) * ROUND.typeEvery);
  const times = [
    ...typing,
    ROUND.enter,
    ROUND.running,
    ROUND.reply,
    ROUND.link,
    options.touch ? ROUND.tapIn : ROUND.pointerIn,
    ROUND.press,
    ROUND.release,
    ROUND.gone,
    ...(round === joking
      ? Array.from({ length: JOKE_LENGTH }, (_, i) => ROUND.jokeFrom + i * ROUND.jokeEvery)
      : [ROUND.fade, ROUND.length]),
  ];
  const next = times.filter((time) => time > t).sort((a, b) => a - b)[0];
  return next === undefined ? null : round * ROUND.length + next;
}
