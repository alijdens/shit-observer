// The page reads fully without this: it only makes the copy buttons copy, the harness tabs switch, fits the
// demo to its slot, plays it and moves its camera, strokes a wrapped mark line by line and times the titles'
// strokes.
import { frameTransform, fromDemo, type CameraMove, type ToDemo } from '../web/src/demo/camera';

const copyStatus = document.getElementById('copy-status')!;

// Each harness's tab has a button that copies its prompt, which data-prompt names.
for (const button of document.querySelectorAll<HTMLButtonElement>('button.copy-prompt')) {
  const prompt = document.getElementById(button.dataset.prompt!)!;
  const label = button.textContent;
  let reset: number | undefined;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(prompt.textContent!);
    } catch {
      // No clipboard here (an insecure origin, a refused permission): the prompt, selected, to copy by hand.
      prompt.closest('details')!.open = true;
      prompt.focus();
      getSelection()!.selectAllChildren(prompt);
      return;
    }
    button.textContent = 'Copied';
    copyStatus.textContent = 'Copied the install prompt';
    clearTimeout(reset);
    reset = window.setTimeout(() => {
      button.textContent = label;
      copyStatus.textContent = '';
    }, 2000);
  });
}

// The harness tabs, as the ARIA tabs pattern has them: arrows, Home and End move and select.
const tablist = document.querySelector<HTMLElement>('.harnesses')!;
const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

function select(tab: HTMLButtonElement) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')!)!.hidden = !selected;
  }
}

for (const tab of tabs) tab.addEventListener('click', () => select(tab));
tablist.addEventListener('keydown', (e) => {
  const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
  const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (at < 0 || to === undefined) return;
  e.preventDefault();
  const tab = tabs[(to + tabs.length) % tabs.length];
  select(tab);
  tab.focus();
});
tablist.hidden = false;

// The demo lays out at 1200×760, as on a desktop, and is scaled to the slot's width; a narrow slot shows it
// unscaled (site.css), so the camera's moves apply only in a wide one. The camera glides the frame to what
// the demo says to frame, from wherever it is, as a CSS transition, which restarts from the current value
// when a new move comes before the last one ends.
const demo = document.querySelector<HTMLElement>('.demo')!;
const demoFrame = demo.querySelector('iframe')!;
const playButton = demo.querySelector<HTMLButtonElement>('.demo-play')!;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let framed: CameraMove | undefined;
// Where the demo is: loading, on its first frame waiting to play, playing, or on its last frame. With
// reduced motion it shows a still frame and there's nothing to play.
let demoState: 'loading' | 'ready' | 'playing' | 'ended' = 'loading';

function showPlay() {
  playButton.hidden = reducedMotion.matches || (demoState !== 'ready' && demoState !== 'ended');
  playButton.textContent = demoState === 'ended' ? 'Watch it again' : 'Play';
}

playButton.addEventListener('click', () => {
  demoState = 'playing';
  showPlay();
  demoFrame.contentWindow!.postMessage({ kind: 'play' } satisfies ToDemo, window.location.origin);
});

function moveCamera(ms: number) {
  const t = frameTransform({ width: demo.clientWidth, height: demo.clientHeight }, reducedMotion.matches ? undefined : framed);
  const vars = { '--demo-scale': String(t.scale), '--demo-x': `${t.x}px`, '--demo-y': `${t.y}px`, '--demo-ms': `${ms}ms` };
  for (const [name, value] of Object.entries(vars)) demo.style.setProperty(name, value);
}

new ResizeObserver(() => moveCamera(0)).observe(demo);
reducedMotion.addEventListener('change', () => {
  moveCamera(0);
  showPlay();
});
window.addEventListener('message', (e) => {
  const m = fromDemo(e, demoFrame);
  if (!m) return;
  if (m.kind === 'camera') {
    framed = m;
    moveCamera(m.ms);
    return;
  }
  demoState = m.kind;
  showPlay();
});

// A mark that wraps (the headline on a phone) gets a stroke per line, each taking its share of the mark's
// time in turn, as a selection would (site.css). Once wrapped, a mark keeps line strokes, so a resize never
// draws its own stroke again, and lines stroked anew after it drew show drawn.
const marks = [...document.querySelectorAll<HTMLElement>(':is(h1, h2, h3, .lead) .mark')];
const drawn = new WeakSet<Element>();

function strokeLines(mark: HTMLElement) {
  const lines = [...mark.getClientRects()].filter((r) => r.width > 0);
  if (lines.length < 2 && !mark.classList.contains('lines')) return;
  mark.classList.add('lines');
  let strokes = [...mark.querySelectorAll<HTMLElement>(':scope > .stroke')];
  // Only a new number of lines makes new strokes: the ones there keep drawing where they are.
  if (strokes.length !== lines.length) {
    for (const s of strokes) s.remove();
    const className = drawn.has(mark) ? 'stroke drawn' : 'stroke';
    strokes = lines.map(() => mark.appendChild(Object.assign(document.createElement('span'), { className })));
  }
  // Placed in the heading, which site.css positions.
  const heading = mark.parentElement!;
  const origin = heading.getBoundingClientRect();
  const total = lines.reduce((sum, r) => sum + r.width, 0);
  let start = 0;
  lines.forEach((r, i) => {
    const vars = {
      '--x': `${r.left - origin.left - heading.clientLeft}px`,
      '--y': `${r.top - origin.top - heading.clientTop}px`,
      '--w': `${r.width}px`,
      '--h': `${r.height}px`,
      '--start': String(start / total),
      '--share': String(r.width / total),
    };
    for (const [name, value] of Object.entries(vars)) strokes[i].style.setProperty(name, value);
    start += r.width;
  });
}

const strokeAll = () => marks.forEach(strokeLines);
const relayout = new ResizeObserver(strokeAll);
for (const mark of marks) relayout.observe(mark.parentElement!);
void document.fonts.ready.then(strokeAll);
document.addEventListener('animationend', (e) => {
  const target = e.target as HTMLElement;
  const mark = target.classList.contains('mark') ? target : target.parentElement;
  if (mark?.classList.contains('mark') && (target === mark || target === mark.lastElementChild)) drawn.add(mark);
});

// A title's stroke draws once, when the title reaches the middle of the screen from below, or after load if
// it's above the middle already (a reload mid-page). Without this they're drawn already.
const waiting = new Set(document.querySelectorAll<HTMLElement>(':is(h2, h3) .mark'));
const middle = new IntersectionObserver(
  (entries) => entries.filter((e) => e.isIntersecting).forEach((e) => draw(e.target as HTMLElement)),
  { rootMargin: '0px 0px -40% 0px' },
);
function draw(mark: HTMLElement) {
  mark.dataset.stroke = 'drawing';
  waiting.delete(mark);
  middle.unobserve(mark);
}
for (const mark of waiting) {
  mark.dataset.stroke = 'waiting';
  middle.observe(mark);
}
// With too little page under it, the last title never reaches the middle on a tall screen: at the end of the
// page, the titles on screen draw.
new IntersectionObserver(([footer]) => {
  const onScreen = (r: DOMRect) => r.bottom > 0 && r.top < innerHeight;
  if (footer.isIntersecting) [...waiting].filter((m) => onScreen(m.getBoundingClientRect())).forEach(draw);
}).observe(document.querySelector('footer')!);
