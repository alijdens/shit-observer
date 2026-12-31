import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import { HeaderActions, HeaderMore, HeaderShare, HeaderThreads, ReviewBar, Shell } from './AppHeader';

afterEach(() => {
  delete document.documentElement.dataset.under;
});

function page(review: boolean) {
  return render(
    <MemoryRouter initialEntries={['/r']}>
      <Shell>
        {review && <ReviewBar />}
        <HeaderMore>
          <button type="button">Page item</button>
        </HeaderMore>
        <button type="button">Other</button>
      </Shell>
    </MemoryRouter>,
  );
}

const more = () => within(document.querySelector<HTMLElement>('.app-header-bar')!).getByRole('button', { name: 'More' });
const panel = () => {
  const id = more().getAttribute('aria-controls');
  return id ? document.getElementById(id) : null;
};

describe('the review bar’s ⋯', () => {
  it('ends the review bar in the text size control’s place, which other pages keep', () => {
    page(false);
    expect(within(screen.getByRole('banner')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Text size']);
    expect(screen.queryByRole('button', { name: 'Page item' })).toBeNull();
    page(true);
    expect(within(screen.getAllByRole('banner')[1]).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['More']);
  });

  it('is a disclosure whose panel has the page’s items, then the text size’s steps and Home, rendered only while open', () => {
    page(true);
    expect(more()).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Page item' })).toBeNull();

    fireEvent.click(more());
    expect(more()).toHaveAttribute('aria-expanded', 'true');
    const p = panel()!;
    const controls = [...p.querySelectorAll('button, input, a')].map((e) => e.getAttribute('aria-label') ?? e.textContent);
    expect(controls).toEqual(['Page item', 'Smaller', 'Default', 'Larger', 'Largest', 'Home']);
    expect(within(p).getByRole('radiogroup', { name: 'Text size' })).toBeInTheDocument();
    expect(within(p).getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/');
    // Focus stays on ⋯, its panel next in the tab order.
    expect(more().compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(more());
    expect(panel()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Page item' })).toBeNull();
  });

  it('closes on Escape, which it handles and gives the focus back to ⋯', () => {
    page(true);
    fireEvent.click(more());
    const item = screen.getByRole('button', { name: 'Page item' });
    item.focus();
    expect(fireEvent.keyDown(item, { key: 'Escape' })).toBe(false);
    expect(panel()).toBeNull();
    expect(more()).toHaveFocus();
    expect(fireEvent.keyDown(more(), { key: 'Escape' })).toBe(true);

    // With the focus nowhere, as after a press of ⋯ in Safari.
    fireEvent.click(more());
    act(() => more().blur());
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
    expect(panel()).toBeNull();
    expect(more()).toHaveFocus();
  });

  it('closes on a press outside it, when focus leaves it for something else, and when the window loses focus', () => {
    page(true);
    const other = screen.getByRole('button', { name: 'Other' });

    fireEvent.click(more());
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Page item' }));
    expect(panel()).not.toBeNull();
    fireEvent.pointerDown(other);
    expect(panel()).toBeNull();

    fireEvent.click(more());
    fireEvent.blur(screen.getByRole('button', { name: 'Page item' }), { relatedTarget: null });
    expect(panel()).not.toBeNull();
    fireEvent.blur(screen.getByRole('button', { name: 'Page item' }), { relatedTarget: other });
    expect(panel()).toBeNull();

    fireEvent.click(more());
    fireEvent.blur(window);
    expect(panel()).toBeNull();
  });

  it('keeps the focus, after no view switch, from the doc’s field it was pressed from', () => {
    page(true);
    const doc = document.body.appendChild(document.createElement('iframe'));
    doc.setAttribute('data-editing', '');
    act(() => doc.focus());
    fireEvent.pointerDown(more());
    fireEvent.click(more());
    fireEvent.keyDown(screen.getByRole('button', { name: 'Page item' }), { key: 'Escape' });
    expect(more()).toHaveFocus();
    doc.remove();
  });

  it('opens as a sheet on a phone, closed by its Close, which gives the focus back to ⋯, or a press on its backdrop', () => {
    document.documentElement.dataset.under = '30rem 40rem 60rem';
    page(true);
    fireEvent.click(more());
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(sheet).toContainElement(panel());
    expect(within(sheet).getByRole('button', { name: 'Page item' })).toBeInTheDocument();

    act(() => within(sheet).getByRole('button', { name: 'Close' }).click());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(more()).toHaveFocus();

    fireEvent.click(more());
    fireEvent.click(document.querySelector('.sheet-backdrop')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the review bar’s threads’ controls and Share', () => {
  it('come in that order after the page’s actions and before ⋯, whichever mounts first', () => {
    const bar = (actions: boolean) => (
      <MemoryRouter initialEntries={['/r']}>
        <Shell>
          <ReviewBar />
          <HeaderShare>
            <button type="button">Share</button>
          </HeaderShare>
          <HeaderThreads>
            <button type="button">Threads</button>
          </HeaderThreads>
          {actions && (
            <HeaderActions>
              <button type="button">Action</button>
            </HeaderActions>
          )}
        </Shell>
      </MemoryRouter>
    );
    const { rerender } = render(bar(false));
    rerender(bar(true));
    expect(within(screen.getByRole('banner')).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Action', 'Threads', 'Share', 'More']);
  });
});
