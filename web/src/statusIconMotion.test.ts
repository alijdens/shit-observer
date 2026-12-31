import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

const css = read('./styles.css').replace(/\/\*[\s\S]*?\*\//g, '');

// The text of each @media block (prefers-reduced-motion: reduce), nested braces included.
function reducedMotion(): string {
  const out: string[] = [];
  for (const m of css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; depth > 0 && i < css.length; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    out.push(css.slice(start, i - 1));
  }
  return out.join('\n');
}

// The icons on a card's status line are the phone marker's, animated the same, and stand still the same.
describe('the status line icons with reduced motion', () => {
  const still = reducedMotion();
  const line = '.review :is(.marker, .status-line)';

  test.each([`${line} .hourglass :is(.glass, .sand)`, `${line} .send .arrow`, `${line} .pen .nib`, `${line} .pen .line`])('%s has no animation', (selector) => {
    expect(still).toContain(selector);
    const block = still.slice(still.indexOf(selector));
    expect(block.slice(0, block.indexOf('}'))).toMatch(/animation: none/);
  });

  test('the sand stands halfway through a turn and the pen’s line drawn', () => {
    expect(still).toMatch(/\.hourglass \.sand \{\s*clip-path: inset\(50% 0 0 0\)/);
    expect(still).toMatch(/\.pen \.line \{\s*stroke-dashoffset: 0/);
  });
});

// The pen glides back to where it started, rather than jumping there as the loop begins again.
test('the pen’s loop ends where it starts', () => {
  const start = css.indexOf('@keyframes marker-pen {') + '@keyframes marker-pen {'.length;
  const body = css.slice(start, css.indexOf('\n}', start));
  const at = new Map<string, string>();
  for (const m of body.matchAll(/([\d%,\s]+)\{([^}]*)\}/g)) {
    for (const step of m[1].split(',')) at.set(step.trim(), m[2].trim());
  }
  expect(at.get('0%')).toBe('transform: translate(0, 0);');
  expect(at.get('100%')).toBe(at.get('0%'));
});

// A crowded desktop column's cards shrink into their circles and grow back from them, at once with reduced motion.
describe('the cards collapsing into circles with reduced motion', () => {
  test('the cards fade, shrink and slide, but at once', () => {
    expect(css).toMatch(/\.column-box \{[^}]*transition:[^;}]*opacity[^;}]*scale/);
    expect(reducedMotion()).toMatch(/\.column-box,\s*\.column-box\.folded,\s*\.column-box\.out \{\s*transition: none;\s*\}/);
  });

  test('the circles come in at once', () => {
    expect(css).toMatch(/\.review \.threads-column \.marker \{[^}]*animation: circle-in/);
    expect(reducedMotion()).toMatch(/\.review \.threads-column \.marker \{\s*animation: none;\s*\}/);
  });
});
