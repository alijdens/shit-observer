import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DocVersion } from '../api/reviews';
import type { Author, Thread } from '../api/threads';
import type { DocHistory, DocVersions } from './docHistory';
import { ago, lastOwnerComment, versionAt } from './docStatus';
import { VersionChip } from './VersionChip';

const t = (min: number, sec = 0) => new Date(Date.UTC(2026, 11, 6, 10, min, sec));

const version = (number: bigint, min: number): DocVersion => ({
  number,
  hash: `hash${number}`,
  recordedAt: t(min),
  content: `v${number}`,
  placements: [],
});

const thread = (id: bigint, comments: [Author, number][]): Thread => ({
  id,
  kind: 'comment',
  anchor: { version: 1n, start: 0, end: 1, quote: 'v' },
  createdAt: t(0),
  comments: comments.map(([author, min], i) => ({ id: BigInt(i), thread: id, author, text: 'x', createdAt: t(min), pickedUp: true })),
});

// Versions 1 to n, one every ten minutes from 10:00.
const listing = (n: number) => Array.from({ length: n }, (_, i) => version(BigInt(i + 1), i * 10));

// An instance that lists what list gives, and fetches none.
const listed = (list: () => Promise<DocVersion[]>): DocVersions => ({ list, get: () => Promise.reject(new Error('unused')) });

// The history of a doc whose latest version, v3, was recorded at 10:20, after v2 at 10:10; online
// unless versions is undefined, where the instance lists v1 to v3.
function history(over: Partial<DocHistory> = {}): DocHistory {
  return {
    review: 'r1',
    doc: version(3n, 20),
    docLive: false,
    ownSince: 0,
    unseenVersions: 0,
    counting: false,
    isOwn: () => false,
    saveStarted: () => {},
    saveEnded: () => {},
    mode: { kind: 'latest' },
    setMode: vi.fn(),
    hidden: false,
    setHidden: () => {},
    current: 0,
    setCurrent: () => {},
    listOpen: false,
    setListOpen: () => {},
    done: () => {},
    version: () => undefined,
    versions: listed(() => Promise.resolve(listing(3))),
    ...over,
  };
}

const chip = () => screen.getByRole('button', { name: /^v\d/ });
const menu = () => screen.getByRole('menu', { name: 'Version' });
const item = (name: string | RegExp) => within(menu()).queryByRole('menuitem', { name });
const sinceComment = () => item('Changes since your last comment');

function open() {
  act(() => chip().click());
  return menu();
}

afterEach(() => void vi.useRealTimers());

describe('ago', () => {
  it('says how long before now, in the largest whole unit', () => {
    expect(ago(t(10), t(13, 30).getTime())).toBe('3 min. ago');
    expect(ago(t(10), t(10, 59).getTime())).toBe('just now');
    expect(ago(t(0), t(120).getTime())).toBe('2 hr. ago');
    expect(ago(t(0), t(0).getTime() + 30 * 3600_000)).toBe('yesterday');
  });

  it('says “just now” when the device’s clock is behind the instance’s', () => {
    expect(ago(t(10), t(8).getTime())).toBe('just now');
  });
});

describe('versionAt', () => {
  const versions = [version(1n, 0), version(2n, 10), version(3n, 20)];

  it('is the newest version recorded by then: between two versions, the older one', () => {
    expect(versionAt(versions, t(15))?.number).toBe(2n);
    expect(versionAt(versions, t(25))?.number).toBe(3n);
  });

  it('is the version recorded at the same time, on a tie', () => {
    expect(versionAt(versions, t(10))?.number).toBe(2n);
  });
});

describe('lastOwnerComment', () => {
  it('is the owner’s latest comment on any thread, not the agent’s', () => {
    expect(lastOwnerComment([thread(1n, [['owner', 5], ['agent', 18]]), thread(2n, [['owner', 12]])])).toEqual(t(12));
    expect(lastOwnerComment([thread(1n, [['agent', 5]])])).toBeUndefined();
  });
});

describe('the version chip', () => {
  it('shows the version and when it was recorded, the exact time on hover, kept current', () => {
    vi.useFakeTimers({ now: t(20, 40) });
    render(<VersionChip history={history()} threads={[]} />);
    expect(chip()).toHaveTextContent('v3 · just now ▾');
    expect(chip().querySelector('time')).toHaveAttribute('dateTime', t(20).toISOString());
    expect(chip()).toHaveAttribute('title', `Updated ${t(20).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`);
    expect(chip()).not.toHaveClass('new');

    act(() => void vi.advanceTimersByTime(29_000));
    expect(chip()).toHaveTextContent('v3 · just now');
    act(() => void vi.advanceTimersByTime(1_000));
    expect(chip()).toHaveTextContent('v3 · 1 min. ago');
  });

  it('is marked with how many versions the owner hasn’t looked at, and opens nothing', () => {
    render(<VersionChip history={history({ lastShown: version(1n, 0), unseen: [{ start: 0, end: 1, removed: '' }], unseenVersions: 2 })} threads={[]} />);
    expect(chip()).toHaveTextContent('v3 · 2 new ▾');
    expect(chip()).toHaveClass('new');
    expect(chip()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('is marked uncounted while counting the versions waits for their list', () => {
    render(<VersionChip history={history({ lastShown: version(1n, 0), unseen: [{ start: 0, end: 1, removed: '' }], unseenVersions: undefined })} threads={[]} />);
    expect(chip()).toHaveTextContent('v3 · new ▾');
    expect(chip()).toHaveClass('new');
  });

  it('is plain while the latest version changed nothing since the one last shown', () => {
    render(<VersionChip history={history({ lastShown: version(2n, 10), unseen: [] })} threads={[]} />);
    expect(chip()).not.toHaveClass('new');
  });

  it('reads a range or another version, marked, when it shows one', () => {
    const { rerender } = render(<VersionChip history={history()} threads={[]} shows={{ from: 1n, to: 2n }} />);
    expect(chip()).toHaveTextContent('v1→v2 ▾');
    expect(chip()).toHaveClass('new');
    rerender(<VersionChip history={history()} threads={[]} shows={{ to: 1n }} />);
    expect(chip()).toHaveTextContent(/^v1 ▾$/);
  });

  it('tells a screen reader of a version that arrives while the page is open, not of the one it opened with nor of a replayed one', () => {
    const unseen = [{ start: 0, end: 1, removed: '' }];
    const { rerender } = render(<VersionChip history={history({ lastShown: version(2n, 10), unseen })} threads={[]} />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/^$/);
    rerender(<VersionChip history={history({ doc: version(4n, 30), docLive: false, lastShown: version(2n, 10), unseen })} threads={[]} />);
    expect(status).toHaveTextContent(/^$/);
    rerender(
      <VersionChip
        history={history({ doc: version(5n, 40), docLive: true, lastShown: version(2n, 10), unseen: [{ start: 0, end: 1, removed: '' }, { start: 2, end: 3, removed: '' }], unseenVersions: 3 })}
        threads={[]}
      />,
    );
    expect(status).toHaveTextContent('The doc changed: v2 → v5, 2 passages changed.');
  });

  it('names who changed a file whose numbers skip the other files’ when one version came, told once they’re counted', () => {
    const unseen = [{ start: 0, end: 1, removed: '' }];
    const file = (over: Partial<DocHistory>) => history({ doc: version(9n, 40), docLive: true, lastShown: version(4n, 10), unseen, ...over });
    const { rerender } = render(<VersionChip history={history({ doc: version(4n, 10) })} threads={[]} />);
    const status = screen.getByRole('status');
    rerender(<VersionChip history={file({ unseenVersions: undefined, counting: true })} threads={[]} />);
    expect(status).toHaveTextContent(/^$/);
    rerender(<VersionChip history={file({ unseenVersions: 1 })} threads={[]} />);
    expect(status).toHaveTextContent('The agent changed the doc: v4 → v9, 1 passage changed.');
  });

  it('names nobody for a file whose versions can’t be counted', () => {
    const { rerender } = render(<VersionChip history={history({ doc: version(4n, 10) })} threads={[]} />);
    rerender(
      <VersionChip
        history={history({ doc: version(9n, 40), docLive: true, lastShown: version(4n, 10), unseen: [{ start: 0, end: 1, removed: '' }], unseenVersions: undefined })}
        threads={[]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('The doc changed: v4 → v9, 1 passage changed.');
  });

  describe('its menu', () => {
    it('says who updated the doc and when, and focuses its first item', async () => {
      vi.useFakeTimers({ now: t(23) });
      render(<VersionChip history={history()} threads={[]} />);
      const m = open();
      expect(chip()).toHaveAttribute('aria-expanded', 'true');
      expect(chip()).toHaveAttribute('aria-haspopup', 'menu');
      expect(screen.getByText(/updated the doc/)).toHaveTextContent('The agent updated the doc 3 min. ago');
      expect(within(m).getAllByRole('menuitem')[0]).toHaveFocus();
    });

    it('moves among its items with the arrows, wrapping, and closes on Escape, giving the focus back to the chip', async () => {
      render(<VersionChip history={history()} threads={[]} />);
      const m = open();
      await within(m).findByRole('menuitem', { name: /^v3/ });
      const items = within(m).getAllByRole('menuitem');
      expect(items.map((i) => i.querySelector('.version-number')?.textContent ?? i.textContent)).toEqual(['v3', 'v2', 'v1', 'All versions']);
      items[0].focus();
      fireEvent.keyDown(m, { key: 'ArrowDown' });
      expect(items[1]).toHaveFocus();
      fireEvent.keyDown(m, { key: 'ArrowUp' });
      fireEvent.keyDown(m, { key: 'ArrowUp' });
      expect(items[items.length - 1]).toHaveFocus();
      fireEvent.keyDown(m, { key: 'Home' });
      expect(items[0]).toHaveFocus();
      act(() => void fireEvent.keyDown(window, { key: 'Escape' }));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(chip()).toHaveFocus();
      expect(chip()).toHaveAttribute('aria-expanded', 'false');
    });

    it('closes on a press elsewhere', () => {
      render(<VersionChip history={history()} threads={[]} />);
      open();
      act(() => void fireEvent.pointerDown(document.body));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('offers the changes since the last look when there are some, counting the passages', () => {
      const setMode = vi.fn();
      render(<VersionChip history={history({ lastShown: version(1n, 0), unseen: [{ start: 0, end: 1, removed: '' }], setMode })} threads={[]} />);
      open();
      act(() => item('Show the 1 change since you last looked')!.click());
      expect(setMode).toHaveBeenCalledWith({ kind: 'changes' });
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('doesn’t offer them when there are none', () => {
      render(<VersionChip history={history()} threads={[]} />);
      open();
      expect(item(/since you last looked/)).not.toBeInTheDocument();
    });

    it('lists the last five versions, newest first, each opening that version, the latest as the latest', async () => {
      const setMode = vi.fn();
      render(<VersionChip history={history({ doc: version(7n, 60), setMode, versions: listed(() => Promise.resolve(listing(7))) })} threads={[]} />);
      open();
      await within(menu()).findByRole('menuitem', { name: /^v7/ });
      const numbers = within(menu())
        .getAllByRole('menuitem')
        .map((i) => i.querySelector('.version-number')?.textContent)
        .filter(Boolean);
      expect(numbers).toEqual(['v7', 'v6', 'v5', 'v4', 'v3']);
      act(() => item(/^v5/)!.click());
      expect(setMode).toHaveBeenLastCalledWith({ kind: 'version', number: 5n });
      open();
      const latest = await within(menu()).findByRole('menuitem', { name: /^v7/ });
      act(() => latest.click());
      expect(setMode).toHaveBeenLastCalledWith({ kind: 'latest' });
    });

    it('says when the versions can’t be listed, keeping its other items', async () => {
      render(<VersionChip history={history({ versions: listed(() => Promise.reject(new Error('gone'))) })} threads={[]} />);
      open();
      expect(await screen.findByRole('alert')).toHaveTextContent("The versions can't be listed: gone");
      expect(item('All versions')).toBeInTheDocument();
    });

    it('offline, lists the versions at hand', () => {
      render(<VersionChip history={history({ versions: undefined, lastShown: version(1n, 0) })} threads={[]} />);
      open();
      expect(item(/^v3/)).toBeInTheDocument();
      expect(item(/^v1/)).toBeInTheDocument();
      expect(item(/^v2/)).not.toBeInTheDocument();
    });

    it('opens all the versions', () => {
      const setListOpen = vi.fn();
      render(<VersionChip history={history({ setListOpen })} threads={[]} />);
      open();
      act(() => item('All versions')!.click());
      expect(setListOpen).toHaveBeenCalledWith(true);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('compares the version current at the owner’s last comment with the latest', async () => {
      const setMode = vi.fn();
      render(<VersionChip history={history({ setMode })} threads={[thread(1n, [['owner', 15]])]} />);
      open();
      act(() => sinceComment()!.click());
      await waitFor(() => expect(setMode).toHaveBeenCalledWith({ kind: 'compare', from: 2n, to: 3n }));
    });

    it('doesn’t offer the changes since the last comment before the owner’s first one', () => {
      render(<VersionChip history={history()} threads={[thread(1n, [['agent', 15]])]} />);
      open();
      expect(sinceComment()).not.toBeInTheDocument();
    });

    it('doesn’t offer them when the version current then is the latest, recorded at the same time or before', () => {
      const { rerender } = render(<VersionChip history={history()} threads={[thread(1n, [['owner', 20]])]} />);
      open();
      expect(sinceComment()).not.toBeInTheDocument();
      rerender(<VersionChip history={history()} threads={[thread(1n, [['owner', 19]])]} />);
      expect(sinceComment()).toBeInTheDocument();
    });

    describe('offline', () => {
      const offline = (lastShown: DocVersion, setMode = vi.fn()) => history({ versions: undefined, lastShown, setMode });

      it('compares from the version last shown, when the latest follows it and the owner commented between them', () => {
        const setMode = vi.fn();
        render(<VersionChip history={offline(version(2n, 10), setMode)} threads={[thread(1n, [['owner', 10]])]} />);
        open();
        act(() => sinceComment()!.click());
        expect(setMode).toHaveBeenCalledWith({ kind: 'compare', from: 2n, to: 3n });
      });

      it('doesn’t offer them when a version came between the one last shown and the latest', () => {
        render(<VersionChip history={offline(version(1n, 10))} threads={[thread(1n, [['owner', 15]])]} />);
        open();
        expect(sinceComment()).not.toBeInTheDocument();
      });

      it('doesn’t offer them when the owner commented before the version last shown', () => {
        render(<VersionChip history={offline(version(2n, 10))} threads={[thread(1n, [['owner', 5]])]} />);
        open();
        expect(sinceComment()).not.toBeInTheDocument();
      });
    });
  });

  it('on a phone, opens a sheet with the doc’s age', () => {
    vi.useFakeTimers({ now: t(23) });
    document.documentElement.dataset.under = '30rem 40rem 60rem';
    render(<VersionChip history={history()} threads={[]} />);
    expect(chip()).toHaveAttribute('aria-haspopup', 'dialog');
    act(() => chip().click());
    const sheet = screen.getByRole('dialog', { name: 'Version' });
    expect(within(sheet).getByText(/updated the doc/)).toHaveTextContent('3 min. ago');
    expect(within(sheet).getByRole('menu')).toBeInTheDocument();
  });
});
