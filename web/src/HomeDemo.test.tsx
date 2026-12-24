import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

import { HomeDemo } from './HomeDemo';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LABEL = 'An agent is asked to share the plan via shit, prints a link, and the link is clicked';

// The text of the lines shown, without the ones laid out for the terminal's height and hidden.
function shownText(terminal: HTMLElement): string {
  const clone = terminal.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.unshown').forEach((e) => e.remove());
  return [...clone.querySelectorAll('.home-demo-line')].map((l) => l.textContent).join('\n');
}

async function playFor(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

test('the terminal is one image to screen readers, its lines hidden from them', () => {
  render(<HomeDemo />);
  const terminal = screen.getByRole('img', { name: LABEL });
  for (const part of terminal.children) expect(part).toHaveAttribute('aria-hidden', 'true');
});

test('plays the round on its clock: the command typed, the link printed and clicked, then a new round', async () => {
  render(<HomeDemo />);
  const terminal = screen.getByRole('img', { name: LABEL });
  expect(shownText(terminal)).toBe('›');

  await playFor(700 + 5 * 60);
  expect(shownText(terminal)).toBe('›share');
  expect(terminal.querySelector('.home-demo-caret')).not.toBeNull();

  await playFor(4000 - 1000);
  expect(terminal.querySelector('.shimmer')).toHaveTextContent('Running shit share plan.md');

  await playFor(6300 - 4000);
  expect(shownText(terminal)).toContain('app.shit.observer/i/q7f3/r/plan');
  expect(terminal.querySelector('.home-demo-link')).toHaveClass('clicked');

  await playFor(12_000 - 6300);
  expect(shownText(terminal)).toBe('›');
});

test('a tab back from the background catches up at once, its throttled timers not yet run', async () => {
  render(<HomeDemo />);
  const terminal = screen.getByRole('img', { name: LABEL });
  vi.setSystemTime(Date.now() + 4800);
  expect(shownText(terminal)).toBe('›');
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  onTestFinished(() => visible.mockRestore());
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
  expect(shownText(terminal)).toContain('app.shit.observer/i/q7f3/r/plan');
});

test('past the idle time the round that clicks types the idle line and stays', async () => {
  render(<HomeDemo idleAfterMs={20_000} />);
  const terminal = screen.getByRole('img', { name: LABEL });
  await playFor(24_000 + 9000);
  expect(shownText(terminal)).toContain("●Don't stand there looking, go shit some specs!");
  expect(terminal.querySelector('code')).toHaveTextContent(/^shit$/);
  expect(vi.getTimerCount()).toBe(0);
});

test('with reduced motion the terminal holds the clicked link still, and no timer runs', () => {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(prefers-reduced-motion: reduce)' }));
  render(<HomeDemo />);
  const terminal = screen.getByRole('img', { name: LABEL });
  expect(shownText(terminal)).toBe(
    ['›share the plan via shit', '●Ran shit share plan.md', '●Shared plan.md. Open it to review:', 'app.shit.observer/i/q7f3/r/plan'].join('\n'),
  );
  expect(terminal.querySelector('.home-demo-link')).toHaveClass('clicked');
  expect(terminal.querySelector('.home-demo-pointer, .home-demo-mark, .home-demo-caret')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
