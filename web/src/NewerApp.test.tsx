import { act, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { NeedsNewerShit } from './NeedsNewerShit';
import { NewerApp } from './NewerApp';

it('says what needs a newer app, and reloads the page when asked', () => {
  const reload = vi.fn();
  render(<NewerApp title="This review needs a newer app" reload={reload} />);
  expect(screen.getByRole('alert')).toHaveTextContent("shit answered with something this version of the app doesn't know. Reload the page to get the newer app.");
  act(() => screen.getByRole('button', { name: 'Reload' }).click());
  expect(reload).toHaveBeenCalledOnce();
});

it('says a feature needs a newer shit, and how to get it', () => {
  render(<NeedsNewerShit feature="Exporting comments" />);
  expect(screen.getByRole('status')).toHaveTextContent(
    'Exporting comments needs a newer shit: run shit update on the computer it runs on, or ask your agent to.',
  );
});
