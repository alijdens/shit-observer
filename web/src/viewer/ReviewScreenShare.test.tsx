// Sharing the review from its bar: the ways into the dialog, and what
// it shows and does in each state.
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { NotConnectedError } from '../api/client';
import type { Sharing } from '../api/reviews';
import { OWNER_NAME } from '../api/settings';
import type { Guest, Share } from '../api/share';
import { SHOW_WHO_ASKS } from '../appPages';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import type { CallMethod } from './scriptedReview';
import { doc, fromFrame, liveScreen, location, nextCall, offline, phone, settle, versionChip, type LiveOptions, type ReviewOver } from './screenTesting';

const LAYOUTS = [
  { layout: 'a desktop', on: () => {}, isPhone: false },
  { layout: 'a phone', on: phone, isPhone: true },
];

const ANSWERED: CallMethod[] = ['getShare', 'createShare', 'stopSharing', 'removeGuest', 'getSettings', 'setSetting'];
const TODAY = new Date(new Date().setHours(10, 42, 0, 0));
const LINK = 'https://app.example/v/8/join#secret';

const ana: Guest = { id: 'a1', always: true, name: 'Ana', since: new Date(new Date().getFullYear() - 1, 11, 12, 9) };
const tomas: Guest = { id: 't1', always: false, name: 'Tomás', commentedAs: 'Tom', since: TODAY };

const sharedWith = (guests: Guest[] = [], always: Guest[] = []): Share => ({ state: { kind: 'shared', link: LINK, since: TODAY, guests }, always });
const notShared = (always: Guest[] = []): Share => ({ state: { kind: 'not_shared' }, always });

// The owner's page of a review whose instance shares and answers share.
function owners(share: Share, over: Partial<Sharing> = {}, o: LiveOptions & { review?: ReviewOver } = {}) {
  const sharing: Sharing = { guest: false, shared: share.state.kind === 'shared', asksOwner: true, sendsOnArrival: false, ownerName: 'Sam', ...over };
  return liveScreen(
    [],
    { agentName: 'Claude', takesShares: true, sharing, ...o.review },
    { share, settings: [{ name: OWNER_NAME, value: sharing.ownerName ?? '' }], answering: ANSWERED, ...o },
  );
}

const bar = () => within(screen.getByRole('banner'));
const more = () => bar().getByRole('button', { name: 'More' });
const dialog = () => screen.getByRole('dialog', { name: 'Share this review' });
const noDialog = () => expect(screen.queryByRole('dialog', { name: 'Share this review' })).not.toBeInTheDocument();
const button = (name: string | RegExp) => within(dialog()).getByRole('button', { name });
const press = (el: HTMLElement) => settle(() => el.click());
const type = (label: string, value: string) => fireEvent.change(within(dialog()).getByRole('textbox', { name: label }), { target: { value } });
const off = (el: HTMLElement) => expect(el).toHaveAttribute('aria-disabled', 'true');
const isOn = (el: HTMLElement) => expect(el).not.toHaveAttribute('aria-disabled');
// What the dialog last said to a screen reader.
const said = () => dialog().querySelector('.visually-hidden[role=status]')!.textContent;

async function openShare(isPhone: boolean) {
  if (isPhone) {
    act(() => more().click());
    await press(screen.getByRole('button', { name: 'Share this review' }));
  } else await press(bar().getByRole('button', { name: /^Shared?$/ }));
  return dialog();
}

function browserHas(name: 'clipboard' | 'share' | 'canShare', value: unknown) {
  Object.defineProperty(navigator, name, { value, configurable: true });
  onTestFinished(() => void Reflect.deleteProperty(navigator, name));
}

afterEach(() => vi.useRealTimers());

describe.each(LAYOUTS)('sharing a review on $layout', ({ on, isPhone }) => {
  it('is offered in the bar on a desktop and first in ⋯ on a phone', async () => {
    on();
    owners(notShared());
    if (isPhone) {
      expect(bar().queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
      act(() => more().click());
      expect(document.querySelector('.overflow-items')!.firstElementChild).toBe(screen.getByRole('button', { name: 'Share this review' }));
    } else {
      expect(bar().getAllByRole('button').slice(-2)).toEqual([bar().getByRole('button', { name: 'Share' }), more()]);
      act(() => more().click());
      expect(screen.queryByRole('button', { name: 'Share this review' })).not.toBeInTheDocument();
    }
  });

  it.each([
    ['a shit that doesn’t share', { takesShares: false }],
    ['a review cached before the app knew', { takesShares: undefined }],
    ['a guest', { sharing: { guest: true, shared: true, asksOwner: false, sendsOnArrival: false } }],
  ])('isn’t offered to %s', (_, review) => {
    on();
    owners(sharedWith(), {}, { review });
    act(() => more().click());
    expect(screen.queryByRole('button', { name: /^Share/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /shared/i })).not.toBeInTheDocument();
  });

  it('closes for the bar once a notification that someone asks to join is tapped', async () => {
    on();
    owners(sharedWith([ana]));
    await openShare(isPhone);
    await settle(() => window.dispatchEvent(new Event(SHOW_WHO_ASKS)));
    noDialog();
  });

  it('closes as the page moves to another review, and stays so once back', async () => {
    on();
    const { setProps } = owners(sharedWith([ana]));
    await openShare(isPhone);
    await settle(() => setProps({ review: 'r2' }));
    noDialog();
    await settle(() => setProps({}));
    noDialog();
  });

  it('asks for a name first, and creating saves it, then makes the link', async () => {
    on();
    const { review } = owners(notShared(), { ownerName: undefined });
    await openShare(isPhone);
    expect(dialog()).toHaveTextContent('It’s only used in the reviews you share.');
    off(button('Create link'));
    await press(button('Create link'));
    type('Your name', '   ');
    off(button('Create link'));
    expect(review.calls.map((c) => c.method)).toEqual(['getShare']);

    type('Your name', ' Sam ');
    isOn(button('Create link'));
    await press(button('Create link'));
    const did = review.calls.map((c) => c.method);
    expect(did.slice(0, 3)).toEqual(['getShare', 'setSetting', 'createShare']);
    expect(review.calls[1].args).toEqual([OWNER_NAME, 'Sam']);
    expect(within(dialog()).getByRole('textbox', { name: 'Share link' })).toHaveValue('https://app.example/v/8/join#link1');
    expect(dialog()).toHaveTextContent('Guests see you as Sam.');
  });

  it('makes no link when the name can’t be saved, and says why', async () => {
    on();
    const { review } = owners(notShared(), { ownerName: undefined }, { answering: ['getShare'] });
    await openShare(isPhone);
    type('Your name', 'Sam');
    await press(button('Create link'));
    off(button('Create link'));
    // Enter in the name's field goes by no button.
    await settle(() => fireEvent.submit(within(dialog()).getByRole('textbox', { name: 'Your name' })));
    expect(review.waiting('setSetting')).toHaveLength(1);
    await settle(() => review.waiting('setSetting')[0].refuse(ErrorCode.FAILED_PRECONDITION, 'a name has at most 60 characters'));
    expect(within(dialog()).getByText('Couldn’t save your name: a name has at most 60 characters')).toBeInTheDocument();
    expect(review.calls.some((c) => c.method === 'createShare')).toBe(false);
    isOn(button('Create link'));
  });

  it('says who guests see the owner as, and changes it there', async () => {
    on();
    const { review } = owners(notShared());
    await openShare(isPhone);
    expect(dialog()).toHaveTextContent('Guests see you as Sam.');
    await press(button('Change your name'));
    expect(within(dialog()).getByRole('textbox', { name: 'Your name' })).toHaveFocus();
    type('Your name', '');
    off(button('Save'));
    type('Your name', 'Samira');
    await press(button('Save'));
    expect(review.calls.find((c) => c.method === 'setSetting')!.args).toEqual([OWNER_NAME, 'Samira']);
    expect(dialog()).toHaveTextContent('Guests see you as Samira.');
    expect(button('Change your name')).toHaveFocus();

    await press(button('Change your name'));
    await press(button('Cancel changing your name'));
    expect(button('Change your name')).toHaveFocus();
  });

  it('lists what guests can do before the link is made', async () => {
    on();
    owners(notShared());
    await openShare(isPhone);
    expect(within(dialog()).getByRole('heading', { name: 'Guests can' })).toBeInTheDocument();
    expect(within(dialog()).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'read this doc, its images and all its comments, earlier ones too, and see it change as you work on it',
      'comment and reply, under a name they type',
    ]);
    expect(dialog()).toHaveTextContent('They can’t edit it, or see its history, your other files or your other reviews.');
  });

  it.each([
    ['before the link is made', () => notShared()],
    ['with the link', () => sharedWith()],
  ])('says whether the owner is asked, and when the agent gets guests’ comments, as the settings change, %s', async (_, share) => {
    on();
    const { review } = owners(share());
    await openShare(isPhone);
    expect(dialog()).toHaveTextContent('You’re asked before anyone new gets in.');
    expect(dialog()).toHaveTextContent('Claude gets their comments only when you send them.');
    await settle(() => review.event({ kind: 'asksOwnerChanged', asksOwner: false }));
    await settle(() => review.event({ kind: 'sendsOnArrivalChanged', sendsOnArrival: true }));
    expect(dialog()).not.toHaveTextContent('You’re asked');
    expect(dialog().querySelector('.share-warning')).toHaveTextContent(/^Anyone with the link gets in without asking you, because sharing\.approve_guests is off\.$/);
    expect(dialog()).toHaveTextContent('Claude gets their comments right away.');
    expect(dialog()).not.toHaveTextContent('only when you send them');
  });

  it('copies the link, saying when it did, and has no share sheet button where the browser has none', async () => {
    on();
    const writeText = vi.fn(async () => {});
    browserHas('clipboard', { writeText });
    owners(sharedWith());
    await openShare(isPhone);
    expect(within(dialog()).getByText('10:42', { exact: false, selector: 'time' }).parentElement).toHaveTextContent(/^Shared since 10:42/);
    expect(within(dialog()).queryByRole('button', { name: 'Share link' })).not.toBeInTheDocument();
    expect(button('Copy link')).toHaveClass('comment');
    vi.useFakeTimers();
    await press(button('Copy link'));
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(button('Copy link')).toHaveTextContent('Copied');
    expect(said()).toBe('Link copied.');
    act(() => vi.advanceTimersByTime(2000));
    expect(button('Copy link')).toHaveTextContent('Copy link');
  });

  it('selects the link where the clipboard refuses', async () => {
    on();
    browserHas('clipboard', { writeText: () => Promise.reject(new Error('no permission')) });
    owners(sharedWith());
    await openShare(isPhone);
    await press(button('Copy link'));
    const field = within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Share link' });
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, LINK.length]);
    expect(within(dialog()).getByText(/^Couldn’t copy the link/)).toBeInTheDocument();
  });

  it('drops the error of a press of the link’s buttons at the next one, but not that of a dropped connection', async () => {
    on();
    const writeText = vi.fn(async () => {});
    browserHas('clipboard', { writeText });
    const share = vi.fn(async () => {});
    browserHas('share', share);
    const { review } = owners(sharedWith(), {}, { answering: ['getShare'] });
    await openShare(isPhone);
    const alert = within(dialog()).getByRole('alert');
    writeText.mockRejectedValueOnce(new Error('no permission'));
    await press(button('Copy link'));
    expect(alert).toHaveTextContent(/^Couldn’t copy the link/);
    await press(button('Copy link'));
    expect(button('Copy link')).toHaveTextContent('Copied');
    expect(alert).toBeEmptyDOMElement();
    share.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    await press(button('Share link'));
    expect(alert).toHaveTextContent(/^Couldn’t open the share sheet/);
    await press(button('Share link'));
    expect(alert).toBeEmptyDOMElement();

    await press(button('Stop sharing'));
    await settle(() => review.waiting('stopSharing')[0].fail(new NotConnectedError('closed')));
    await press(button('Copy link'));
    expect(alert).toHaveTextContent(/^The connection dropped/);
  });

  it('opens the system’s share sheet with the link, the main button on a phone, and closing it is no error', async () => {
    on();
    const share = vi.fn(() => Promise.reject(new DOMException('closed', 'AbortError')));
    browserHas('share', share);
    browserHas('canShare', () => true);
    owners(sharedWith());
    await openShare(isPhone);
    const [main, other] = isPhone ? ['Share link', 'Copy link'] : ['Copy link', 'Share link'];
    expect(button(main)).toHaveClass('comment');
    expect(button(other)).not.toHaveClass('comment');
    await press(button('Share link'));
    expect(share).toHaveBeenCalledWith({ url: LINK });
    expect(dialog()).not.toHaveTextContent('Couldn’t');
    share.mockImplementation(() => Promise.reject(new DOMException('no', 'NotAllowedError')));
    await press(button('Share link'));
    expect(within(dialog()).getByText(/^Couldn’t open the share sheet/)).toBeInTheDocument();
  });

  it('has no share sheet button where the browser’s sheet takes no link', async () => {
    on();
    browserHas('share', vi.fn());
    browserHas('canShare', () => false);
    owners(sharedWith());
    await openShare(isPhone);
    expect(within(dialog()).queryByRole('button', { name: 'Share link' })).not.toBeInTheDocument();
    expect(button('Copy link')).toHaveClass('comment');
  });

  it('lists the people let in, and follows other devices', async () => {
    on();
    const { review } = owners(sharedWith([ana, tomas], [ana]));
    await openShare(isPhone);
    expect(within(dialog()).getByRole('heading', { name: 'People you let in' })).toBeInTheDocument();
    const people = () => within(dialog()).queryAllByRole('listitem').map((li) => li.textContent);
    expect(people()).toEqual([
      expect.stringMatching(/^AnaAlways: any review you share · since .*12.*Remove$/),
      expect.stringMatching(/^TomásOnly this review · since 10:42.* · last commented as TomRemove$/),
    ]);
    expect(dialog()).toHaveTextContent('Someone you remove is out at once, and has to ask again.');
    await settle(() => review.event({ kind: 'asksOwnerChanged', asksOwner: false }));
    expect(dialog()).toHaveTextContent('Someone you remove can come back with the link. Stop sharing to keep them out.');

    await settle(() => review.joins({ id: 'b1', always: false, name: 'Bo', since: TODAY }));
    expect(people()).toHaveLength(3);
    await settle(() => review.removes('a1'));
    expect(people().map((p) => p!.slice(0, 2))).toEqual(['To', 'Bo']);
    await settle(() => ['t1', 'b1'].forEach((id) => review.removes(id)));
    expect(within(dialog()).queryByRole('heading', { name: 'People you let in' })).not.toBeInTheDocument();
  });

  it('lists those always let in before the review is shared', async () => {
    on();
    owners(notShared([ana]));
    await openShare(isPhone);
    expect(within(dialog()).getByRole('heading', { name: 'Always let in' })).toBeInTheDocument();
    expect(button('Remove Ana')).toBeInTheDocument();
  });

  it('removes someone, giving the focus to the next one’s Remove, the list’s heading, or the title', async () => {
    on();
    const { review } = owners(sharedWith([ana, tomas], [ana]));
    await openShare(isPhone);
    await press(button('Remove Ana'));
    expect(review.calls.find((c) => c.method === 'removeGuest')!.args).toEqual(['a1']);
    expect(button('Remove Tomás')).toHaveFocus();
    expect(said()).toBe('Ana is out.');
    await settle(() => review.joins({ ...ana, id: 'a2' }));
    // Always let in, she is listed first again.
    await press(button('Remove Tomás'));
    expect(within(dialog()).getByRole('heading', { name: 'People you let in' })).toHaveFocus();
    await press(button('Remove Ana'));
    expect(within(dialog()).getByRole('heading', { name: 'Share this review' })).toHaveFocus();
  });

  it('says that sharing stopped, and makes a new link', async () => {
    on();
    const { review } = owners(sharedWith([ana, tomas], [ana]), {}, { answering: ANSWERED.filter((m) => m !== 'stopSharing') });
    await openShare(isPhone);
    expect(button('Stop sharing')).toHaveAccessibleDescription('Ends the link and guests’ access. Comments stay.');
    await press(button('Stop sharing'));
    // A second press while the first is on its way does nothing.
    await press(button('Stop sharing'));
    expect(review.waiting('stopSharing')).toHaveLength(1);
    await settle(() => review.waiting('stopSharing')[0].answer());
    expect(dialog()).toHaveTextContent('You stopped sharing. The link doesn’t work any more, and nobody but you can open this review. Guests’ comments stay.');
    expect(dialog().innerHTML).not.toContain(LINK);
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog()).getByRole('heading', { name: 'Always let in' })).toBeInTheDocument();
    expect(button('Create new link')).toHaveFocus();
    expect(said()).toMatch(/^You stopped sharing/);
    await press(button('Create new link'));
    expect(within(dialog()).getByRole('textbox', { name: 'Share link' })).toHaveValue('https://app.example/v/8/join#link1');
    expect(dialog()).not.toHaveTextContent('You stopped sharing');
  });

  it('says so when another device stops sharing', async () => {
    on();
    const { review } = owners(sharedWith([tomas]));
    await openShare(isPhone);
    await settle(() => review.stops());
    expect(dialog()).toHaveTextContent('Sharing stopped. The link doesn’t work any more');
    expect(said()).toBe('Sharing stopped.');
  });

  it('is said in the header while the review is shared, on every device, and opens the dialog from there', async () => {
    on();
    const { review } = owners(notShared());
    if (isPhone) expect(versionChip()).not.toHaveAccessibleName(/shared/);
    await settle(() => review.shares());
    if (isPhone) {
      expect(versionChip()).toHaveAccessibleName(/, shared$/);
      expect(versionChip().querySelector('.people')).toBeInTheDocument();
      act(() => versionChip().click());
      await press(screen.getByRole('menuitem', { name: 'Shared: its link, and who is in' }));
      expect(dialog()).toBeInTheDocument();
      await settle(() => fireEvent(dialog(), new Event('cancel', { cancelable: true })));
      expect(versionChip()).toHaveFocus();
    } else {
      expect(bar().getByRole('button', { name: 'Shared' })).toHaveTextContent('Shared');
      expect(versionChip()).not.toHaveAccessibleName(/shared/);
    }
    await settle(() => review.stops());
    if (isPhone) expect(versionChip()).not.toHaveAccessibleName(/shared/);
    else expect(bar().getByRole('button', { name: 'Share' })).toHaveTextContent(/^Share$/);
  });

  it('is neither offered nor said in the bar of another file of the review', async () => {
    on();
    const { review } = owners(sharedWith());
    const version = doc(4n, '# Plan');
    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    const opening = await nextCall(review, 'openFile');
    await settle(() => opening.answer({ kind: 'markdown', path: 'docs/notes/plan.md', content: version.content, sharedDoc: false, fragment: '', line: 0, joined: { version, placements: [], passages: [] } }));
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(versionChip()).not.toHaveAccessibleName(/shared/);
    expect(bar().queryByRole('button', { name: /^Shared?$/ })).not.toBeInTheDocument();
    act(() => more().click());
    expect(screen.queryByRole('button', { name: 'Share this review' })).not.toBeInTheDocument();
  });

  it.each([
    ['no_relay', 'This review opens only on this machine, because S.H.I.T. runs without a relay. Ask your agent to set up the hosted relay to share it.'],
    ['relay_without_joins', 'The relay you use has to be updated before you can share.'],
    ['unknown', /This review can’t be shared now/],
  ] as const)('says why it can’t be shared in place of Create link: %s', async (reason, words) => {
    on();
    owners({ state: { kind: 'cannot_share', reason }, always: [ana] }, { ownerName: undefined });
    await openShare(isPhone);
    expect(within(dialog()).getByText(words)).toBeInTheDocument();
    expect(within(dialog()).queryByRole('button', { name: /^Create/ })).not.toBeInTheDocument();
    expect(within(dialog()).queryByRole('textbox')).not.toBeInTheDocument();
    expect(button('Remove Ana')).toBeInTheDocument();
  });

  it('turns everything that changes something off while shit can’t be reached, and says so', async () => {
    on();
    const { review, setProps } = owners(sharedWith([tomas]));
    await openShare(isPhone);
    await settle(() => setProps(offline));
    expect(dialog()).toHaveTextContent('shit can’t be reached.');
    const before = review.calls.length;
    for (const name of ['Stop sharing', 'Remove Tomás', 'Change your name']) {
      off(button(name));
      await press(button(name));
    }
    expect(within(dialog()).queryByRole('textbox', { name: 'Your name' })).not.toBeInTheDocument();
    isOn(button('Copy link'));
    expect(review.calls).toHaveLength(before);
    // Back, it asks again for what may have changed meanwhile.
    await settle(() => setProps({}));
    expect(dialog()).not.toHaveTextContent('can’t be reached');
    expect(review.calls.slice(before).map((c) => c.method)).toEqual(['getShare']);
  });

  it.each([
    ['not shared', false, 'Create link'],
    ['shared', true, 'Stop sharing'],
  ])('opened offline on a review %s, shows what the page knows, with nothing to press', async (_, shared, name) => {
    on();
    owners(shared ? sharedWith() : notShared(), {}, { props: offline });
    await openShare(isPhone);
    off(button(name));
    expect(dialog()).toHaveTextContent('shit can’t be reached.');
    expect(within(dialog()).queryByRole('textbox', { name: 'Share link' })).not.toBeInTheDocument();
  });

  it('says that a change may not have gone through when the connection drops, until the instance says how it is', async () => {
    on();
    const { review } = owners(sharedWith([tomas]), {}, { answering: ['getShare'] });
    await openShare(isPhone);
    await press(button('Stop sharing'));
    await settle(() => review.waiting('stopSharing')[0].fail(new NotConnectedError('closed')));
    expect(within(dialog()).getByText(/^The connection dropped/)).toBeInTheDocument();
    expect(button('Copy link')).toBeInTheDocument();
    await settle(() => review.event({ kind: 'guestsChanged' }));
    expect(dialog()).not.toHaveTextContent('The connection dropped');
  });

  it('says why how it is shared couldn’t be read, and tries again', async () => {
    on();
    const { review } = owners(sharedWith(), {}, { answering: [] });
    await openShare(isPhone);
    expect(dialog()).toHaveTextContent('Looking up how it’s shared…');
    await settle(() => review.waiting('getShare')[0].refuse(ErrorCode.INTERNAL, 'the store is locked'));
    expect(dialog()).toHaveTextContent('the store is locked');
    await press(button('Try again'));
    await settle(() => review.waiting('getShare')[0].answer());
    expect(button('Copy link')).toBeInTheDocument();
  });

  it('keeps the link in the dialog alone', async () => {
    on();
    const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const { review } = owners(sharedWith([tomas]));
    await openShare(isPhone);
    expect(within(dialog()).getByRole('textbox', { name: 'Share link' })).toHaveValue(LINK);
    await press(button('Close'));
    noDialog();
    const kept = JSON.stringify([review.review, review.view, { ...localStorage }, { ...sessionStorage }, location(), window.location.href, window.history.state], (_, v: unknown) => (typeof v === 'bigint' ? `${v}` : v));
    expect(kept).not.toContain('secret');
    expect(document.documentElement.innerHTML).not.toContain('secret');
    for (const log of logs) {
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    }
  });

  it('takes the focus, closes with Escape or Close, and gives the focus back to what opened it', async () => {
    on();
    owners(sharedWith());
    const opener = () => (isPhone ? more() : bar().getByRole('button', { name: 'Shared' }));
    await openShare(isPhone);
    expect(within(dialog()).getByRole('heading', { name: 'Share this review' })).toHaveFocus();
    // The browser's own event for Escape.
    await settle(() => fireEvent(dialog(), new Event('cancel', { cancelable: true })));
    noDialog();
    expect(opener()).toHaveFocus();
    await openShare(isPhone);
    await press(button('Close'));
    noDialog();
    expect(opener()).toHaveFocus();
  });

  it('closes with a press outside it, not with one that started inside', async () => {
    on();
    owners(sharedWith());
    await openShare(isPhone);
    fireEvent.pointerDown(within(dialog()).getByRole('textbox', { name: 'Share link' }));
    await settle(() => fireEvent.click(dialog()));
    expect(dialog()).toBeInTheDocument();
    fireEvent.pointerDown(dialog());
    await settle(() => fireEvent.click(dialog()));
    noDialog();
  });
});
