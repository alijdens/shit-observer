import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ConnectionBanner } from './ConnectionBanner';

const details = () => screen.getByRole('button', { name: 'Details' });

it.each([
  [true, 'Viewing the offline version'],
  [false, 'Instance offline'],
])('says in one line that shit on the sharing computer can’t be reached (cached: %s), and the rest only once expanded', (cached, title) => {
  render(<ConnectionBanner notice="instance-offline" cached={cached} />);
  const banner = screen.getByRole('status', { name: title });
  expect(banner).toHaveTextContent("shit on the computer that shared this review can't be reached.");
  expect(banner).not.toHaveTextContent('shit daemon status');
  expect(details()).toHaveAttribute('aria-expanded', 'false');

  fireEvent.click(details());
  expect(details()).toHaveAttribute('aria-expanded', 'true');
  expect(document.getElementById(details().getAttribute('aria-controls')!)).toHaveTextContent(
    "On that computer, check that it's on and online, and that shit runs: shit daemon status says so.",
  );

  fireEvent.click(details());
  expect(details()).toHaveAttribute('aria-expanded', 'false');
  expect(banner).not.toHaveTextContent('shit daemon status');
});

it('sends a guest to check nothing on a computer that isn’t theirs', () => {
  render(<ConnectionBanner notice="instance-offline" cached guest />);
  fireEvent.click(details());
  const banner = screen.getByRole('status', { name: 'Viewing the offline version' });
  expect(banner).toHaveTextContent('It may be asleep or offline.');
  expect(banner).not.toHaveTextContent(/On that computer|shit daemon status/);
});

it('says, expanded over a cached review, that it updates once shit is back and comments written meanwhile are sent then', () => {
  render(<ConnectionBanner notice="instance-offline" cached />);
  fireEvent.click(details());
  const banner = screen.getByRole('status', { name: 'Viewing the offline version' });
  expect(banner).toHaveTextContent('this is the review as this browser last saw it');
  expect(banner).toHaveTextContent('It updates once shit is back, and comments you write meanwhile are sent then');
});

it('says, expanded, that there is nothing to show of a review this browser never cached until shit is back', () => {
  render(<ConnectionBanner notice="instance-offline" cached={false} />);
  fireEvent.click(details());
  expect(screen.getByRole('status', { name: 'Instance offline' })).toHaveTextContent(
    'This browser has nothing saved of this review. It opens once shit is back.',
  );
});

it.each([
  ['device-offline', 'No connection', 'This device is offline.', "Check this device's Wi-Fi or mobile data.", 'this device is back online'],
  [
    'server-unreachable',
    'Server unreachable',
    "The server can't be reached.",
    "Check this device's connection: if it works, the server may be down.",
    'the server answers',
  ],
] as const)('says in one line what failed when %s, and what to check once expanded, without naming the sharing computer', (notice, title, line, check, back) => {
  render(<ConnectionBanner notice={notice} cached={false} />);
  const banner = screen.getByRole('status', { name: title });
  expect(banner).toHaveTextContent(line);
  expect(banner).not.toHaveTextContent(check);
  fireEvent.click(details());
  expect(banner).toHaveTextContent(check);
  expect(banner).toHaveTextContent(`This browser has nothing saved of this review. It opens once ${back}.`);
  expect(banner).not.toHaveTextContent('computer that shared');
  expect(banner).not.toHaveTextContent('shit daemon status');
  cleanup();

  render(<ConnectionBanner notice={notice} cached />);
  fireEvent.click(details());
  expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toHaveTextContent(
    `It updates once ${back}, and comments you write meanwhile are sent then.`,
  );
});

it('says in a line that the server is busy and keeps trying, and once expanded that it is limiting this browser, with Try again', () => {
  render(<ConnectionBanner notice="limited" cached onRetry={() => {}} />);
  const banner = screen.getByRole('status', { name: 'Server busy' });
  expect(banner).toHaveTextContent('The server is busy and keeps trying.');
  expect(banner).not.toHaveTextContent('limiting connections');
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  fireEvent.click(details());
  expect(banner).toHaveTextContent('limiting connections from this browser or its network');
  expect(banner).toHaveTextContent('this is the review as this browser last saw it');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});

it.each([true, false])('says (cached: %s) in its line that the instance can’t be reached, and once expanded that shit was reset here and how to pair again, and nothing of checking that computer', (cached) => {
  // A reset shows only on loopback, where the daemon gone looks like a server that doesn't answer.
  render(<ConnectionBanner notice="server-unreachable" cached={cached} hint="reset" />);
  const banner = screen.getByRole('status', { name: cached ? 'Viewing the offline version' : 'Instance offline' });
  expect(banner).toHaveTextContent("shit on the computer that shared this review can't be reached.");
  expect(banner).not.toHaveTextContent('server');
  expect(banner).not.toHaveTextContent('was reset');
  fireEvent.click(details());
  expect(banner).toHaveTextContent('shit on this machine was reset. Run shit pair to pair this browser again.');
  expect(banner).not.toHaveTextContent('shit daemon status');
});

it.each([
  [true, 'Viewing the offline version'],
  [false, 'Instance offline'],
])('keeps its title (cached: %s) under Details, and Try again on its line', (cached, title) => {
  render(<ConnectionBanner notice="instance-offline" cached={cached} onRetry={() => {}} />);
  const banner = screen.getByRole('status', { name: title });
  expect(within(banner).queryByText(title)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  fireEvent.click(details());
  expect(document.getElementById(details().getAttribute('aria-controls')!)).toContainElement(within(banner).getByText(title));
  expect(document.getElementById(details().getAttribute('aria-controls')!)).not.toContainElement(screen.getByRole('button', { name: 'Try again' }));
});

it.each([true, false])('says expanded (cached: %s) that shit may have been reset on its machine, and what to run there', (cached) => {
  render(<ConnectionBanner notice="instance-offline" cached={cached} hint="maybe-reset" />);
  const banner = screen.getByRole('status', { name: cached ? 'Viewing the offline version' : 'Instance offline' });
  expect(banner).not.toHaveTextContent('was reset');
  fireEvent.click(details());
  expect(banner).toHaveTextContent('If shit was reset on that machine, run shit pair there.');
});

it('says nothing of a reset without the hint', () => {
  render(<ConnectionBanner notice="instance-offline" cached />);
  fireEvent.click(details());
  expect(screen.queryByText(/was reset/)).not.toBeInTheDocument();
});

it('says it is connecting, and nothing of the instance being unreachable', () => {
  render(<ConnectionBanner notice="connecting" cached />);
  expect(screen.getByRole('status')).toHaveTextContent('Connecting…');
  expect(screen.queryByText(/can't be reached/)).not.toBeInTheDocument();
});

it.each([
  ['instance-offline', true],
  ['server-unreachable', false],
  ['limited', true],
] as const)('has a Try again button on the %s banner (cached: %s) that retries, and nothing else on it does', (notice, cached) => {
  const onRetry = vi.fn();
  render(<ConnectionBanner notice={notice} cached={cached} onRetry={onRetry} />);
  fireEvent.click(screen.getByRole('status'));
  const toggle = screen.queryByRole('button', { name: 'Details' });
  if (toggle) fireEvent.click(toggle);
  expect(onRetry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it('has no button while it is connecting', () => {
  render(<ConnectionBanner notice="connecting" cached onRetry={() => {}} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
