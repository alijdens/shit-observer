// The landing page's demo: the review page, with no instance behind it, playing a scripted sample review
// when the landing page says so, or showing one still frame of it with
// reduced motion. It takes the layout the app would at the frame's width: the threads' column beside the
// doc, or a phone's.
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

import { THREAD_PARAM } from '../appPages';
import { replaceMarkdown } from '../commentEditor/views';
import { parseFromFrame, type FrameSelection, type Rect } from '../frame/messages';
import type { BoundsAsked, Select } from '../viewer/DocFrame';
import { ReviewScreen } from '../viewer/ReviewScreen';
import { uncovered } from '../viewer/scroll';
import { useWide } from '../viewer/wide';
import { tellLanding, toDemo } from './camera';
import { Camera } from './follow';
import { Player, type PageInputs } from './player';
import { script, type Layout } from './script';
import { Taps } from './taps';

// Waits this long for the page to show what an input needs.
const SHOWN_MS = 5000;

async function shown<T extends Element>(selector: string, signal: AbortSignal, matches: (el: T) => boolean = () => true): Promise<T> {
  const until = Date.now() + SHOWN_MS;
  for (;;) {
    const el = [...document.querySelectorAll<T>(selector)].find(matches);
    if (el) return el;
    if (Date.now() > until) throw new Error(`the page doesn't show ${selector}`);
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      setTimeout(resolve, 50);
    });
  }
}

// Asks the frame for a selection, and returns it once the frame reports it, with where it is in the frame.
function selected(frame: HTMLIFrameElement, select: Select, ask: (s: Select) => void, signal: AbortSignal): Promise<FrameSelection> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`the frame doesn't select ${select.start}-${select.end}`)), SHOWN_MS);
    const reported = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow) return;
      const m = parseFromFrame(e.data);
      if (m?.kind === 'selection' && m.selection?.start === select.start && m.selection.end === select.end) done(undefined, m.selection);
    };
    const aborted = () => done(signal.reason);
    function done(err: unknown, s?: FrameSelection) {
      clearTimeout(timer);
      window.removeEventListener('message', reported);
      signal.removeEventListener('abort', aborted);
      if (s) resolve(s);
      else reject(err);
    }
    if (signal.aborted) return aborted();
    window.addEventListener('message', reported);
    signal.addEventListener('abort', aborted, { once: true });
    ask(select);
  });
}

type Answer = (asked: BoundsAsked, rect: Rect | null) => void;

// Asks the frame for a range's box, and returns it once the frame answers, in the frame's coordinates.
function measured(asked: BoundsAsked, ask: (a: BoundsAsked) => void, answers: Set<Answer>, signal: AbortSignal): Promise<Rect> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`the frame doesn't measure ${asked.start}-${asked.end}`)), SHOWN_MS);
    const answer: Answer = (a, rect) => {
      if (a === asked) done(rect ? undefined : new Error(`the frame doesn't show ${asked.start}-${asked.end}`), rect ?? undefined);
    };
    const aborted = () => done(signal.reason);
    function done(err: unknown, rect?: Rect) {
      clearTimeout(timer);
      answers.delete(answer);
      signal.removeEventListener('abort', aborted);
      if (rect) resolve(rect);
      else reject(err);
    }
    if (signal.aborted) return aborted();
    answers.add(answer);
    signal.addEventListener('abort', aborted, { once: true });
    ask(asked);
  });
}

interface Frame {
  setSelect: (s: Select) => void;
  setBounds: (b: BoundsAsked) => void;
  answers: Set<Answer>;
}

// The page's own controls, used as a person would, each tap marked; the frame selects through its select
// message, and measures through its bounds one.
function inputs(layout: Layout, { setSelect, setBounds, answers }: Frame, taps: Taps, camera: Camera | undefined, signal: AbortSignal): PageInputs {
  // Found again to be clicked, as what was pressed may have been drawn anew meanwhile.
  const click = async (selector: string, matches?: (el: HTMLElement) => boolean) =>
    taps.press(await shown(selector, signal, matches), async () => (await shown(selector, signal, matches)).click());
  return {
    // From the selection's start, along the edge its end moves with.
    select: async (start, ends) => {
      const frame = await shown<HTMLIFrameElement>('iframe.doc-frame', signal);
      await taps.drag(
        ends.map((end, i) => async () => {
          const s = await selected(frame, { start, end }, setSelect, signal);
          // The frame's slot is the doc column, which the frame's rects are from.
          const box = frame.parentElement!.getBoundingClientRect();
          const at = i === 0 ? { left: s.rect.left, top: s.rect.top, height: s.rect.height } : s.focus;
          return { x: box.left + at.left, y: box.top + at.top + at.height / 2 };
        }),
      );
    },
    pressComment: () => click('.comment-button'),
    type: async (text) => replaceMarkdown(await shown('form.composer [role="textbox"]', signal), text),
    // On a phone the sheet's Comment is in the bottom bar, outside the form.
    send: () => click('form.composer button[type=submit]:enabled, .sheet-actions button[type=submit]:enabled'),
    open: (thread) => click(layout === 'wide' ? `.threads-column article[data-thread="t${thread}"]` : `.markers .marker[data-thread="t${thread}"]`),
    closeSheet: () => click('.sheet[aria-label="Thread"] .sheet-header button[aria-label="Close"]'),
    // The change is the doc's first paragraph: the doc's top goes under the review bar. Rounded down, as
    // the page scrolls by whole pixels.
    showChange: async () => {
      const frame = await shown('iframe.doc-frame', signal);
      window.scrollTo({ top: Math.floor(window.scrollY + frame.getBoundingClientRect().top - uncovered().top), behavior: 'smooth' });
    },
    // The range a third of the way down what the bars leave in view.
    reveal: async (start, end) => {
      const frame = await shown('iframe.doc-frame', signal);
      const rect = await measured({ start, end }, setBounds, answers, signal);
      const { top, bottom } = uncovered();
      const at = window.scrollY + frame.getBoundingClientRect().top + rect.top;
      window.scrollTo({ top: Math.max(0, Math.floor(at - top - (bottom - top) / 3)), behavior: 'smooth' });
    },
    camera: (target, zoom) => camera?.point(target, zoom),
  };
}

// A round of the script, on its first frame until playing, and on its last once it ended.
function Round({ layout, speed, playing, onEnd }: { layout: Layout; speed: number; playing: boolean; onEnd: () => void }) {
  const [player] = useState(() => new Player(script(new Date())));
  const [view, setView] = useState(() => player.view);
  const [select, setSelect] = useState<Select>();
  const [bounds, setBounds] = useState<BoundsAsked>();
  const [answers] = useState(() => new Set<Answer>());
  const camera = useRef<Camera>(undefined);
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!playing) return;
    const abort = new AbortController();
    const unlisten = player.listen(setView);
    window.scrollTo(0, 0);
    const taps = new Taps(layer.current!, speed, abort.signal);
    // Only a landing page framing the demo has a camera, and only its wide layout.
    if (layout === 'wide' && window.parent !== window) {
      camera.current = new Camera(speed, setBounds);
      camera.current.point({ kind: 'page' });
    }
    const frame = { setSelect, setBounds, answers };
    player.play(inputs(layout, frame, taps, camera.current, abort.signal), layout, speed, abort.signal).then(onEnd, (err: unknown) => {
      if (abort.signal.aborted) return;
      console.error('the demo stopped following its script', err);
      onEnd();
    });
    return () => {
      abort.abort();
      unlisten();
      camera.current?.stop();
      camera.current = undefined;
    };
  }, [player, answers, layout, speed, playing, onEnd]);
  return (
    <>
      <ReviewScreen
        review="demo"
        view={view}
        commands={player.commands}
        select={select}
        bounds={bounds}
        onBounds={(asked, rect) => {
          camera.current?.bounded(asked, rect);
          for (const answer of answers) answer(asked, rect);
        }}
        wide={layout === 'wide'}
      />
      <div ref={layer} className={`demo-taps ${layout}`} aria-hidden="true" />
    </>
  );
}

// The owner's comment and the agent's reply, read-only; on a phone, in their thread's sheet.
function Still({ layout }: { layout: Layout }) {
  const [{ still, stillOpen }] = useState(() => script(new Date()));
  const [view] = useState(() => ({ review: still, lastShown: still.doc, docLive: false, threadsLive: false, status: 'live' as const }));
  const [, setParams] = useSearchParams();
  useEffect(() => {
    if (layout === 'phone') setParams({ [THREAD_PARAM]: String(stillOpen) }, { replace: true });
  }, [layout, stillOpen, setParams]);
  return <ReviewScreen review="demo" view={view} wide={layout === 'wide'} />;
}

// speed: how many times faster than the script's own pace it plays. It waits on its first frame until the
// page framing it says to play, plays a round and tells it the round ended, and plays again from the
// first frame each time it's told to.
export function Demo({ speed = 1, still = false }: { speed?: number; still?: boolean }) {
  const layout = useWide() ? 'wide' : 'phone';
  const [round, setRound] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ended] = useState(() => () => {
    setPlaying(false);
    tellLanding({ kind: 'ended' });
  });
  useEffect(() => {
    if (still) return;
    const play = (e: MessageEvent) => {
      if (toDemo(e)?.kind !== 'play') return;
      setRound((r) => r + 1);
      setPlaying(true);
    };
    window.addEventListener('message', play);
    tellLanding({ kind: 'ready' });
    return () => window.removeEventListener('message', play);
  }, [still]);
  // A new layout starts afresh.
  if (still) return <Still key={layout} layout={layout} />;
  // Each round starts from a fresh page, at its top.
  return <Round key={`${layout} ${round}`} layout={layout} speed={speed} playing={playing} onEnd={ended} />;
}
