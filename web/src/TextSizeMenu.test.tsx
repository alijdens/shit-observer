import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { setTextSize } from './textSize';
import { TextSizeMenu } from './TextSizeMenu';

afterEach(() => {
  setTextSize('default');
});

const button = () => screen.getByRole('button', { name: 'Text size' });
const menu = () => screen.queryByRole('radiogroup', { name: 'Text size' });
const step = (name: string) => screen.getByRole('radio', { name });

describe('the text size menu', () => {
  it('opens on its button with the chosen step checked and focused, and a step chosen shows at once and stays open', () => {
    render(<TextSizeMenu />);
    expect(menu()).toBeNull();
    expect(button()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(button());
    expect(button()).toHaveAttribute('aria-expanded', 'true');
    // The steps' names are spoken, not shown: each shows an A.
    expect(screen.getAllByRole('radio').map((r) => [r.getAttribute('aria-label'), r.closest('label')!.textContent])).toEqual([
      ['Smaller', 'A'],
      ['Default', 'A'],
      ['Larger', 'A'],
      ['Largest', 'A'],
    ]);
    expect(step('Default')).toBeChecked();
    expect(step('Default')).toHaveFocus();

    fireEvent.click(step('Larger'));
    expect(document.documentElement.style.fontSize).toBe('112.5%');
    expect(step('Larger')).toBeChecked();
    expect(menu()).toBeInTheDocument();

    fireEvent.click(button());
    expect(menu()).toBeNull();
  });

  it('shows the step chosen elsewhere', () => {
    render(<TextSizeMenu />);
    fireEvent.click(button());
    act(() => setTextSize('smaller'));
    expect(step('Smaller')).toBeChecked();
  });

  it('closes on Escape, which it handles and gives the focus back to its button', () => {
    render(<TextSizeMenu />);
    fireEvent.click(button());
    // Not cancelled, the event was handled: fireEvent returns false.
    expect(fireEvent.keyDown(step('Default'), { key: 'Escape' })).toBe(false);
    expect(menu()).toBeNull();
    expect(button()).toHaveFocus();
    // With the menu closed, Escape is the page's.
    expect(fireEvent.keyDown(button(), { key: 'Escape' })).toBe(true);
  });

  it('closes on a press outside it, when focus leaves it for something else, and when the window loses focus', () => {
    render(
      <>
        <TextSizeMenu />
        <button type="button">Other</button>
      </>,
    );
    const other = screen.getByRole('button', { name: 'Other' });

    fireEvent.click(button());
    fireEvent.pointerDown(step('Larger'));
    expect(menu()).toBeInTheDocument();
    fireEvent.pointerDown(other);
    expect(menu()).toBeNull();

    fireEvent.click(button());
    // Focus that goes nowhere, as Safari's on a press of a step, leaves it open.
    fireEvent.blur(step('Default'), { relatedTarget: null });
    expect(menu()).toBeInTheDocument();
    fireEvent.blur(step('Default'), { relatedTarget: other });
    expect(menu()).toBeNull();

    fireEvent.click(button());
    fireEvent.blur(window);
    expect(menu()).toBeNull();
  });
});
