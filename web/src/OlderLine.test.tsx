import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { PROTOCOL_VERSION } from './channel/session';
import { OlderLine } from './OlderLine';

afterEach(() => vi.unstubAllGlobals());

const shown = async (line: number | undefined) => {
  render(<OlderLine latest={async () => line} />);
  await act(async () => {});
  return screen.queryByRole('status');
};

it("says to update shit when the relay's latest line is above the app's", async () => {
  const bar = await shown(PROTOCOL_VERSION + 1);
  expect(bar).toHaveTextContent('This shit needs updating: run shit update on the computer it runs on, or ask your agent to.');
  expect(bar!.querySelector('button, a')).toBeNull();
});

it('says it in a line in the notice slot, and how to update under Details', async () => {
  render(<OlderLine latest={async () => PROTOCOL_VERSION + 1} inSlot />);
  await act(async () => {});
  const notice = screen.getByRole('status', { name: 'shit needs updating' });
  expect(notice).toHaveTextContent('This shit needs updating.');
  expect(notice).not.toHaveTextContent('shit update');
  fireEvent.click(within(notice).getByRole('button', { name: 'Details' }));
  expect(notice).toHaveTextContent('To update it, run shit update on the computer it runs on, or ask your agent to.');
});

it.each([
  ['the same line', PROTOCOL_VERSION],
  ['a lower line', PROTOCOL_VERSION - 1],
  ['no line', undefined],
])('shows nothing for %s', async (_, line) => {
  expect(await shown(line)).toBeNull();
});

it('asks the relay once however often it is drawn', async () => {
  const get = vi.fn(async () => Response.json({ protocol_version: PROTOCOL_VERSION + 1 }));
  vi.stubGlobal('fetch', get);
  render(<OlderLine />);
  render(<OlderLine />);
  await act(async () => {});
  expect(screen.getAllByRole('status')).toHaveLength(2);
  expect(get).toHaveBeenCalledTimes(1);
});
