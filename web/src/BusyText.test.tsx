import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import indexHtml from '../index.html?raw';
import { BusyText } from './BusyText';

describe('the busy text', () => {
  it('is its text as a status, with the swipe hidden from screen readers', () => {
    render(<BusyText>Opening the review…</BusyText>);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/^Opening the review…$/);
    expect(status.querySelector('.busy-swipe')).toHaveAttribute('aria-hidden', 'true');
  });

  it('is what index.html shows until the app renders', () => {
    const page = new DOMParser().parseFromString(indexHtml, 'text/html');
    const placeholder = page.querySelector('#root > .app-loading > .busy-text');
    const { container } = render(<BusyText>Opening…</BusyText>);
    expect(placeholder?.outerHTML).toBe(container.innerHTML);
  });
});
