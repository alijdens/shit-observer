// Who asks to join the shared review: the bar that says so, what
// it opens, and the owner's answers.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotConnectedError } from '../api/client';
import type { Sharing } from '../api/reviews';
import type { Asking, Share } from '../api/share';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { ANSWERS_WAIT_MS } from './asks';
import { doc, frame, fromFrame, liveScreen, offline, phone, settle, versionChip, type LiveOptions, type ReviewOver } from './screenTesting';

const LAYOUTS = [
  { layout: 'a desktop', on: () => {}, isPhone: false },
  { layout: 'a phone', on: phone, isPhone: true },
];

const since = new Date('2026-12-30T10:42:00Z');
const asks = (id: string, name: string, code: string): Asking => ({ id, name, typed: name, code, since });
const ana = asks('a1', 'Ana', '4821');
const bo = asks('b1', 'Bo', '1111');
const cy = asks('c1', 'Cy', '2222');

const SHARED: Share = { state: { kind: 'shared', link: 'https://app.example/v/8/join#k', since, guests: [] }, always: [] };

function owners(asking: Asking[], over: Partial<Sharing> = {}, o: LiveOptions & { review?: ReviewOver } = {}) {
  const sharing: Sharing = { guest: false, shared: true, asksOwner: true, sendsOnArrival: false, ownerName: 'Sam', ...(asking.length > 0 && { asking }), ...over };
  return liveScreen([], { agentName: 'Claude', takesShares: true, sharing, ...o.review }, { share: SHARED, ...o });
}

// Not by its role, which an open dialog's header has too.
const header = () => document.querySelector<HTMLElement>('.app-header')!;
const bar = () => within(header()).getByRole('region', { name: 'Asking to join' });
const noBar = () => expect(screen.queryByRole('region', { name: 'Asking to join' })).not.toBeInTheDocument();
const sheet = () => screen.getByRole('dialog', { name: /./ });
const noSheet = () => expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
const press = (el: HTMLElement) => settle(() => el.click());
const waitOver = () => act(() => vi.advanceTimersByTime(ANSWERS_WAIT_MS));
const isOff = (el: HTMLElement) => expect(el).toHaveAttribute('aria-disabled', 'true');
const isOn = (el: HTMLElement) => expect(el).not.toHaveAttribute('aria-disabled');
// What a screen reader is told, on the page or in the sheet.
const said = (where: HTMLElement = header()) => [...where.querySelectorAll('.visually-hidden[role=status]')].map((s) => s.textContent).join('');

const note = (where: HTMLElement) => where.querySelector('.asks-note, .share-failure');

// Where the answers are: in the bar, or in a phone's sheet, which this opens.
async function answers(isPhone: boolean) {
  if (!isPhone) return bar();
  if (!screen.queryByRole('dialog')) await press(within(bar()).getByRole('button', { name: /^Answer/ }));
  return sheet();
}
const answer = (where: HTMLElement, name: RegExp) => within(where).getByRole('button', { name });
const nameIn = (where: HTMLElement) => where.querySelector('.asks-name')!;

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
// jsdom goes Back on a timer, as a phone's sheet does once closed.
afterEach(() => {
  act(() => vi.advanceTimersByTime(10));
  vi.useRealTimers();
});

describe.each(LAYOUTS)('someone asks to join, on $layout', ({ on, isPhone }) => {
  it('shows in one line under the header, opening nothing and taking no focus', async () => {
    on();
    const { review } = owners([]);
    noBar();
    const before = document.activeElement;
    await settle(() => review.asks(ana));
    expect(nameIn(bar())).toHaveTextContent(/^Ana$/);
    expect(bar()).toHaveTextContent('Ana wants to join');
    expect(header().querySelector('.app-header-bar')!.compareDocumentPosition(bar())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(bar().compareDocumentPosition(header().querySelector('.notice-slot')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(document.activeElement).toBe(before);
    noSheet();
    const buttons = within(bar()).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    if (isPhone) expect(buttons).toEqual(['Answer “Ana”']);
    else {
      expect(bar()).toHaveTextContent('Code 4821');
      expect(buttons).toEqual(['Details ▾', 'Always let in “Ana”', 'Just this once “Ana”', 'Deny “Ana”']);
    }
  });

  it('says that the name is only what they typed, how to check who it is, what the answers mean, and the setting', async () => {
    on();
    owners([ana]);
    await press(within(bar()).getByRole('button', { name: isPhone ? /^Answer/ : 'Details' }));
    const about = isPhone ? sheet() : screen.getByRole('group', { name: 'Details' });
    expect(about).toHaveTextContent('They typed the name “Ana” themselves. To check who it is, ask them for the code they see: 4821');
    expect(about).toHaveTextContent('Always: this browser gets into any review you share, with its link, without asking. Once: only this review, until you stop sharing it.');
    expect(about).toHaveTextContent('A setting lets in anyone with the link. Asking is on because links get forwarded. Turn it off where Claude runs:');
    expect(within(about).getByText('shit config set sharing.approve_guests false')).toBeInTheDocument();
  });

  it('doesn’t say that asking is on to one who turned it off while someone still waits', async () => {
    on();
    owners([ana], { asksOwner: false });
    await press(within(bar()).getByRole('button', { name: isPhone ? /^Answer/ : 'Details' }));
    expect(document.body).toHaveTextContent('They typed the name “Ana” themselves.');
    expect(document.body).not.toHaveTextContent('Asking is on');
  });

  it.each([
    [/^Always let in/, 'always', '“Ana” is let in, to any review you share.'],
    [/^Just this once/, 'once', '“Ana” is let in, to this review.'],
    [/^Deny/, 'denied', '“Ana” was denied.'],
  ] as const)('answers %s at once, and goes back to the doc', async (name, given, heard) => {
    on();
    const { review } = owners([ana]);
    waitOver();
    const where = await answers(isPhone);
    await press(answer(where, name));
    expect(where).toHaveTextContent(given === 'denied' ? 'Denying Ana…' : 'Letting Ana in…');
    const [call] = review.waiting('answerGuest');
    expect(call.args).toEqual([ana, given]);
    await settle(() => call.answer());
    noBar();
    noSheet();
    expect(frame()).toHaveFocus();
    expect(said()).toBe(heard);
  });

  it('brings the next with an answer, and a second press right after doesn’t answer them', async () => {
    on();
    const { review } = owners([ana, bo, cy], {}, { answering: ['answerGuest'] });
    waitOver();
    expect(bar()).toHaveTextContent('+2 more');
    const where = await answers(isPhone);
    const always = answer(where, /^Always let in/);
    await press(always);
    expect(nameIn(where)).toHaveTextContent('Bo');
    expect(nameIn(where)).toHaveFocus();
    expect(bar()).toHaveTextContent('+1 more');
    // The same button, under the same pointer.
    expect(answer(where, /^Always let in “Bo”/)).toBe(always);
    isOff(always);
    await press(always);
    expect(review.calls.map((c) => c.args[0])).toEqual([ana]);

    waitOver();
    isOn(always);
    await press(always);
    expect(review.calls.map((c) => c.args[0])).toEqual([ana, bo]);
    expect(bar()).not.toHaveTextContent('more');
  });

  it('takes one answer at a time', async () => {
    on();
    const { review } = owners([ana]);
    waitOver();
    const where = await answers(isPhone);
    await press(answer(where, /^Just this once/));
    await press(answer(where, /^Deny/));
    expect(review.calls).toHaveLength(1);
  });

  it('keeps one answered here from showing again before the instance’s event comes', async () => {
    on();
    const { review } = owners([ana]);
    waitOver();
    await press(answer(await answers(isPhone), /^Deny/));
    await settle(() => review.waiting('answerGuest')[0].answer(undefined, { event: false }));
    noBar();
  });

  it('goes, or shows the next, as another device answers, moving the focus only if it was on them', async () => {
    on();
    const { review } = owners([ana, bo, cy]);
    waitOver();
    await settle(() => review.answers(ana, 'once'));
    expect(nameIn(bar())).toHaveTextContent('Bo');
    expect(document.body).toHaveFocus();
    if (!isPhone) isOff(answer(bar(), /^Deny/));

    const where = await answers(isPhone);
    act(() => answer(where, /^Deny/).focus());
    await settle(() => review.answers(bo, 'denied'));
    expect(nameIn(where)).toHaveFocus();
    expect(nameIn(where)).toHaveTextContent('Cy');
    await settle(() => review.stops());
    noBar();
    noSheet();
    expect(frame()).toHaveFocus();
  });

  it('says what another device answered first, until the owner goes on to the next', async () => {
    on();
    const { review } = owners([ana, bo]);
    waitOver();
    const where = await answers(isPhone);
    await press(answer(where, /^Deny/));
    await settle(() => {
      review.answers(ana, 'once');
      review.waiting('answerGuest')[0].refuse(ErrorCode.FAILED_PRECONDITION, 'Already answered: they were let in just once.');
    });
    expect(bar()).toHaveTextContent('Ana: Already answered: they were let in just once.');
    expect(nameIn(where)).toHaveTextContent('Ana');
    expect(where).toHaveTextContent('Already answered: they were let in just once.');
    expect(within(where).queryByRole('button', { name: /^Deny/ })).not.toBeInTheDocument();
    expect(said(isPhone ? where : undefined)).toBe('Already answered: they were let in just once.');
    await press(within(where).getByRole('button', { name: 'OK' }));
    expect(nameIn(where)).toHaveTextContent('Bo');
    expect(nameIn(where)).toHaveFocus();
  });

  it('shows the new name and asks again when it changed', async () => {
    on();
    const { review } = owners([ana]);
    waitOver();
    const where = await answers(isPhone);
    await press(answer(where, /^Always let in/));
    const now = { ...ana, name: 'Mallory', typed: 'Mallory' };
    await settle(() => {
      review.asks(now);
      review.waiting('answerGuest')[0].refuse(ErrorCode.FAILED_PRECONDITION, 'They changed their name since: check the new one, and answer again.');
    });
    expect(where).toHaveTextContent('Mallory wants to join');
    expect(where).toHaveTextContent('They changed their name since: check the new one, and answer again.');
    isOff(answer(where, /^Always let in “Mallory”/));
    waitOver();
    await press(answer(where, /^Always let in “Mallory”/));
    expect(review.waiting('answerGuest')[0].args).toEqual([now, 'always']);
    expect(note(where)).not.toBeInTheDocument();
  });

  it('answers nothing offline, nor later', async () => {
    on();
    const { review, setProps } = owners([ana]);
    waitOver();
    await settle(() => setProps(offline));
    const where = await answers(isPhone);
    if (!isPhone) await press(within(bar()).getByRole('button', { name: 'Details' }));
    expect(where).toHaveTextContent('shit can’t be reached. Until it’s back you can’t answer, and nothing you press here is sent later.');
    for (const name of [/^Always/, /^Just/, /^Deny/]) {
      isOff(answer(where, name));
      await press(answer(where, name));
    }
    await settle(() => setProps({}));
    expect(review.calls).toEqual([]);
    isOn(answer(where, /^Deny/));
  });

  it('says that an answer may not have gone through when the connection drops, until it’s back', async () => {
    on();
    const { review, setProps } = owners([ana]);
    waitOver();
    const where = await answers(isPhone);
    await press(answer(where, /^Deny/));
    await settle(() => review.waiting('answerGuest')[0].fail(new NotConnectedError('closed')));
    expect(where).toHaveTextContent('The connection dropped, so that may not have gone through.');
    await settle(() => setProps(offline));
    expect(where).toHaveTextContent('The connection dropped');
    await settle(() => setProps({ share: { ...review.share } }));
    expect(note(where)).not.toBeInTheDocument();
    expect(where).toHaveTextContent('Ana wants to join');
  });

  it('is said once to a screen reader, however often the state comes again', async () => {
    on();
    const { review } = owners([]);
    await settle(() => review.asks(ana));
    const heard = 'Someone asks to join this review, under the name “Ana”.';
    expect(said()).toBe(heard);
    const node = header().querySelector('.visually-hidden[role=status] > span');
    await settle(() => review.asks({ ...ana, name: 'Anna', typed: 'Anna' }));
    await settle(() => review.setStatus('offline'));
    await settle(() => review.setStatus('live'));
    expect(header().querySelector('.visually-hidden[role=status] > span')).toBe(node);
    expect(said()).toBe(heard);
    await settle(() => review.asks(bo));
    expect(said()).toBe('Someone asks to join this review, under the name “Bo”.');
  });

  it('is said once the Share dialog, under which nothing is heard, closes', async () => {
    on();
    const { review } = owners([], {}, { answering: ['getShare'] });
    if (isPhone) {
      act(() => within(header()).getByRole('button', { name: 'More' }).click());
      await press(screen.getByRole('button', { name: 'Share this review' }));
    } else await press(within(header()).getByRole('button', { name: 'Shared' }));
    await settle(() => review.asks(ana));
    expect(said()).toBe('');
    await settle(() => fireEvent(screen.getByRole('dialog', { name: 'Share this review' }), new Event('cancel', { cancelable: true })));
    expect(said()).toContain('“Ana”');
  });

  it('is counted by Shared in the header, in its name too', async () => {
    on();
    const { review } = owners([ana]);
    const shared = () => (isPhone ? versionChip() : within(header()).getByRole('button', { name: /^Shared/ }));
    expect(shared().querySelector('.asks-count')).toHaveTextContent(/^1$/);
    expect(shared()).toHaveAccessibleName(/[Ss]hared, 1 person asks to join$/);
    await settle(() => review.asks(bo));
    expect(shared().querySelector('.asks-count')).toHaveTextContent(/^2$/);
    expect(shared()).toHaveAccessibleName(/[Ss]hared, 2 people ask to join$/);
    await settle(() => [ana, bo].forEach((a) => review.answers(a, 'denied')));
    expect(shared().querySelector('.asks-count')).not.toBeInTheDocument();
  });

  it('shows over another file of the review too', async () => {
    on();
    const { review } = owners([ana]);
    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    await settle(() => {});
    const version = doc(4n, '# Plan');
    await settle(() =>
      review.waiting('openFile')[0].answer({ kind: 'markdown', path: 'docs/notes/plan.md', content: version.content, sharedDoc: false, fragment: '', line: 0, joined: { version, placements: [], passages: [] } }),
    );
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(bar()).toHaveTextContent('Ana wants to join');
  });

  it('isn’t shown to a guest, nor by a shit that doesn’t share', () => {
    on();
    owners([ana], { guest: true });
    noBar();
    owners([ana], {}, { review: { takesShares: false } });
    noBar();
  });
});

describe('the bar’s Details, on a desktop', () => {
  const details = () => within(bar()).getByRole('button', { name: 'Details' });
  const card = () => screen.queryByRole('group', { name: 'Details' });

  it('say whether they are open, take the focus, and give it back with Escape', async () => {
    owners([ana]);
    expect(details()).toHaveAttribute('aria-expanded', 'false');
    await press(details());
    expect(details()).toHaveAttribute('aria-expanded', 'true');
    expect(details()).toHaveAttribute('aria-controls', card()!.id);
    expect(card()).toHaveFocus();
    await settle(() => fireEvent.keyDown(card()!, { key: 'Escape' }));
    expect(card()).not.toBeInTheDocument();
    expect(details()).toHaveFocus();
  });

  it('close with a press elsewhere, not one in them', async () => {
    owners([ana]);
    await press(details());
    await settle(() => fireEvent.pointerDown(within(card()!).getByText(/^shit config/)));
    expect(card()).toBeInTheDocument();
    await settle(() => fireEvent.pointerDown(document.body));
    expect(card()).not.toBeInTheDocument();
  });
});

describe('a phone’s sheet', () => {
  it('closes with Escape or Close, giving the focus back to Answer, and stays closed for the next', async () => {
    phone();
    const { review } = owners([ana]);
    const opener = () => within(bar()).getByRole('button', { name: /^Answer/ });
    act(() => opener().focus());
    await press(opener());
    expect(within(sheet()).getByRole('heading', { name: /^Ana ?wants to join$/ })).toHaveFocus();
    await settle(() => fireEvent(sheet(), new Event('cancel', { cancelable: true })));
    noSheet();
    expect(opener()).toHaveFocus();
    await press(opener());
    await press(within(sheet()).getByRole('button', { name: 'Close' }));
    noSheet();
    expect(opener()).toHaveFocus();
    await settle(() => review.answers(ana, 'denied'));
    await settle(() => review.asks(bo));
    noSheet();
  });
});
