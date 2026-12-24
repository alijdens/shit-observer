import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { Logo } from './Logo';

it('is one image named S.H.I.T. holding both schemes’ wordmarks, hidden from assistive tech', () => {
  render(<Logo size={1.5} />);
  const [logo, ...others] = screen.getAllByRole('img');
  expect(others).toHaveLength(0);
  expect(logo).toHaveAccessibleName('S.H.I.T.');
  expect(logo).toHaveStyle({ fontSize: '1.5rem' });
  const light = logo.querySelector(':scope > svg.light');
  const dark = logo.querySelector(':scope > svg.dark');
  expect(light?.querySelector('g')).toHaveAttribute('fill', '#1B1A17');
  expect(dark?.querySelector('g')).toHaveAttribute('fill', '#EDEAE0');
  expect(light).toHaveAttribute('aria-hidden', 'true');
  expect(dark).toHaveAttribute('aria-hidden', 'true');
  // The content security policy would block and report a style attribute in the inlined files.
  expect(logo.querySelector('[style]')).toBeNull();
});

const files = ['src/brand/wordmark-light.svg', 'src/brand/wordmark-dark.svg', 'src/brand/favicon.svg', 'src/brand/icon-maskable.svg', 'public/favicon.svg'];

it.each(files)('%s needs no font and references nothing outside itself', (file) => {
  const svg = readFileSync(file, 'utf8');
  expect(svg).not.toMatch(/<text/);
  expect(svg).not.toMatch(/@import/);
  expect(svg).not.toMatch(/href\s*=\s*["'](?!#)/);
  expect(svg).not.toMatch(/url\(\s*["']?(?!#)/);
});

it('serves the favicon the brand files hold', () => {
  expect(readFileSync('public/favicon.svg', 'utf8')).toBe(readFileSync('src/brand/favicon.svg', 'utf8'));
});
