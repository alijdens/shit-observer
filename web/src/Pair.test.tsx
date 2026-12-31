import 'fake-indexeddb/auto';

import { create, fromBinary, toBinary, type DescMessage } from '@bufbuild/protobuf';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { exportPublicKey, generateECDHKey, guestOf, instanceId, keepGuestOf, pinnedInstance } from './channel/keys';
import { pairingFragment } from './channel/pairing';
import { PROTOCOL_VERSION, TransportClosedError, type Session, type Transport } from './channel/session';
import { pipe, relayLimited, relayOffline, respond, toHex, type PipeEnd } from './channel/testing';
import { deviceDescription } from './deviceDescription';
import { catchInstallOffer } from './install';
import { offerInstall, onDevice } from './installTesting';
import { InstallSuggestionAfterPairing } from './InstallSuggestion';
import { at } from './lineMoveTesting';
import { Pair } from './Pair';
import { CloseCode } from './protogen/shit/relay/v1/relay_pb';
import {
  PairingApprovedSchema,
  PairingDeniedSchema,
  PairingHelloSchema,
  PairingRefused_Reason,
  PairingRefusedSchema,
  PairingWelcomeSchema,
} from './protogen/shit/channel/v1/channel_pb';
import { rememberReview, takeReview } from './reviewToOpen';
import { raiseVersion } from './storeTesting';

catchInstallOffer();

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

// Where the pair page sends the browser, saying its path; it suggests installing as the review page does.
function Elsewhere() {
  return (
    <>
      <h1>Opened {useLocation().pathname}</h1>
      <InstallSuggestionAfterPairing />
    </>
  );
}

// Opens the pair page on a link to a fresh instance named name, whose side of the handshake the test
// runs: answer completes it, then the page shows the code until the test sends the outcome. search is
// the link's query.
async function openLink(name = 'laptop', version = PROTOCOL_VERSION, search = '') {
  const s = await generateECDHKey();
  const instanceKey = await exportPublicKey(s.publicKey);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const fragment = pairingFragment({ instanceKey, secret });
  const [browserEnd, instanceEnd] = pipe();
  const open = vi.fn(async (_id: string) => browserEnd);
  const { unmount } = render(
    <MemoryRouter initialEntries={[`/pair${search}#${fragment}`]}>
      <Routes>
        <Route path="/pair" element={<Pair open={open} />} />
        <Route path="*" element={<Elsewhere />} />
      </Routes>
    </MemoryRouter>,
  );
  const welcome = toBinary(PairingWelcomeSchema, create(PairingWelcomeSchema, { protocolVersion: version, instanceName: name }));
  return {
    instanceKey,
    fragment,
    browserEnd,
    instanceEnd,
    open,
    unmount,
    async answer(): Promise<{ session: Session; description: string }> {
      const { session, hello } = await respond(instanceEnd, s, await generateECDHKey(), PROTOCOL_VERSION, { secret, welcome });
      await session.receive();
      return { session, description: fromBinary(PairingHelloSchema, hello).description };
    },
  };
}

async function tell(session: Session, schema: DescMessage, init = {}) {
  await session.send(schema, create(schema, init));
}

describe('the pair page', () => {
  it('says a link with a bad fragment is broken, and nothing else', async () => {
    const open = vi.fn<() => Promise<PipeEnd>>();
    render(
      <MemoryRouter initialEntries={['/pair#not-a-link']}>
        <Pair open={open} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'This link is broken' })).toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
  });

  it('says to reload, or update shit, without connecting when a newer app changed the keys', async () => {
    await raiseVersion('shit-browser', 3);
    const link = await openLink();
    expect(await screen.findByRole('heading', { name: 'Reload this page' })).toBeInTheDocument();
    expect(link.open).not.toHaveBeenCalled();
  });

  it('shows the code, keeps the instance key before any answer, and says Paired on approval', async () => {
    const link = await openLink();
    expect(await screen.findByRole('status')).toHaveTextContent('Connecting to shit…');
    const { session, description } = await link.answer();
    expect(description).toBe(deviceDescription(navigator.userAgent));

    const code = await screen.findByRole('button', { name: /^Copy code / });
    expect(code.textContent).toMatch(/^[0-9]{4}$/);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Compare this code with the one shown where your agent runs.',
      'If they match, approve it there: type it into shit pair, or tell it to your agent.',
    ]);
    expect(screen.getByText(/^Approve only a code you see in your own browser/)).toBeInTheDocument();
    expect(screen.getByText(/^S\.H\.I\.T\. is for reviewing what your coding agent writes/)).toBeInTheDocument();
    expect(screen.getByText(/^Pairing lets this browser read and comment on the reviews/)).toHaveTextContent(
      'of the shit where your agent runs, and nothing else.',
    );
    // Connected to, and kept under, the id of the link's key.
    const id = await instanceId(link.instanceKey);
    expect(link.open).toHaveBeenCalledWith(id);
    const kept = await pinnedInstance(id);
    // IndexedDB hands back a Uint8Array of another realm than jsdom's.
    expect([toHex(kept!.key), kept!.name]).toEqual([toHex(link.instanceKey), 'laptop']);

    await tell(session, PairingApprovedSchema);
    expect(await screen.findByRole('heading', { name: 'Paired' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'What to do next' })).toHaveAttribute('href', '/');
    expect(link.browserEnd.closed).toBe(true);
  });

  function onPhone() {
    localStorage.clear();
    onDevice();
    offerInstall();
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      window.dispatchEvent(new Event('appinstalled'));
    });
  }

  it('on a phone, suggests installing the app once paired, not before', async () => {
    onPhone();
    const link = await openLink();
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    expect(screen.queryByRole('dialog')).toBeNull();

    await tell(session, PairingApprovedSchema);
    await screen.findByRole('heading', { name: 'Paired' });
    expect(screen.getByRole('dialog', { name: 'Install S.H.I.T.' })).toBeInTheDocument();
  });

  it('says it’s connecting, then waiting for the answer, each with a swipe', async () => {
    const link = await openLink();
    const connecting = await screen.findByRole('status');
    expect(connecting).toHaveTextContent('Connecting to shit…');
    expect(connecting).toHaveClass('busy-text');
    await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    const waiting = screen.getByText('Waiting for the answer…').closest('[role="status"]')!;
    expect(waiting).toHaveTextContent('Waiting for the answer…');
    expect(waiting).toHaveClass('busy-text');
  });

  describe('the code', () => {
    function clipboard(writeText: (text: string) => Promise<void>) {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      onTestFinished(() => void Reflect.deleteProperty(navigator, 'clipboard'));
    }

    async function shownCode() {
      const link = await openLink();
      await link.answer();
      const button = await screen.findByRole('button', { name: /^Copy code / });
      return { button, code: button.textContent! };
    }

    it('copies only the code when tapped, says Copied for 2s, and is named for copying', async () => {
      const writeText = vi.fn(async (_text: string) => {});
      clipboard(writeText);
      const { button, code } = await shownCode();
      expect(button).toHaveAccessibleName(`Copy code ${code}`);
      const status = screen.getAllByRole('status').find((s) => !s.classList.contains('busy-text'))!;
      expect(status).toBeEmptyDOMElement();

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => void vi.useRealTimers());
      await act(async () => fireEvent.click(button));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
      expect(status).toHaveTextContent('Copied');

      await act(async () => void vi.advanceTimersByTime(1999));
      expect(status).toHaveTextContent('Copied');
      await act(async () => void vi.advanceTimersByTime(1));
      expect(status).toBeEmptyDOMElement();
    });

    it('selects the code, saying nothing went wrong, when the clipboard refuses', async () => {
      clipboard(async () => {
        throw new DOMException('denied', 'NotAllowedError');
      });
      const { button, code } = await shownCode();
      await act(async () => fireEvent.click(button));
      expect(getSelection()!.toString()).toBe(code);
      expect(screen.queryByText('Copied')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('shows the instance’s name as text, never as markup', async () => {
    const name = '<img src=x onerror="alert(1)"><b>laptop</b>';
    const link = await openLink(name);
    await link.answer();
    expect(await screen.findByText(name)).toBeInTheDocument();
    expect(document.querySelector('img, b')).toBeNull();
  });

  it('says Denied when the owner denies the request', async () => {
    const link = await openLink();
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    await tell(session, PairingDeniedSchema);
    expect(await screen.findByRole('heading', { name: 'Denied' })).toBeInTheDocument();
  });

  it.each([
    [PairingRefused_Reason.EXPIRED, 'It expired.'],
    [PairingRefused_Reason.USED, 'It was already used to pair a browser.'],
    [PairingRefused_Reason.BUSY, 'Too many browsers are asking to pair with it.'],
    [PairingRefused_Reason.CODE_TAKEN, 'Another browser showed the same code with it.'],
  ])('words a refusal for reason %s itself, and says to open a new link', async (reason, text) => {
    const link = await openLink();
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    await tell(session, PairingRefusedSchema, { reason });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Run shit pair again where your agent runs, or ask your agent to.',
      'Open the new link in this browser.',
    ]);
  });

  it('opens the review a shared doc’s link names once approved', async () => {
    const link = await openLink('laptop', PROTOCOL_VERSION, '?review=PUBQAFNG');
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    expect(screen.getAllByRole('listitem').at(-1)).toHaveTextContent("Once it's approved, the doc your agent shared opens here.");
    await tell(session, PairingApprovedSchema);
    const id = await instanceId(link.instanceKey);
    expect(await screen.findByRole('heading', { name: `Opened /i/${id}/r/PUBQAFNG` })).toBeInTheDocument();
  });

  describe('on a link that names no review', () => {
    beforeEach(() => localStorage.clear());

    it('opens the review this browser was asked to pair for once approved, if of the same instance', async () => {
      const link = await openLink();
      const id = await instanceId(link.instanceKey);
      rememberReview(id, 'PUBQAFNG');
      const { session } = await link.answer();
      await tell(session, PairingApprovedSchema);
      expect(await screen.findByRole('heading', { name: `Opened /i/${id}/r/PUBQAFNG` })).toBeInTheDocument();
      expect(takeReview(id)).toBeUndefined();
    });

    it('says Paired, and forgets the review, when it pairs with another instance', async () => {
      rememberReview('q3JxV0d8pR2kM4tY7wNc9A', 'PUBQAFNG');
      const link = await openLink();
      const { session } = await link.answer();
      await tell(session, PairingApprovedSchema);
      expect(await screen.findByRole('heading', { name: 'Paired' })).toBeInTheDocument();
      expect(takeReview('q3JxV0d8pR2kM4tY7wNc9A')).toBeUndefined();
    });

    it('keeps the review when the request is denied', async () => {
      const link = await openLink();
      const id = await instanceId(link.instanceKey);
      rememberReview(id, 'PUBQAFNG');
      const { session } = await link.answer();
      await tell(session, PairingDeniedSchema);
      await screen.findByRole('heading', { name: 'Denied' });
      expect(takeReview(id)).toBe(`/i/${id}/r/PUBQAFNG`);
    });
  });

  it('opens the review its link names, not the one this browser remembers, and forgets that one', async () => {
    onTestFinished(() => localStorage.clear());
    const link = await openLink('laptop', PROTOCOL_VERSION, '?review=PUBQAFNG');
    const id = await instanceId(link.instanceKey);
    rememberReview(id, 'OTHER');
    const { session } = await link.answer();
    await tell(session, PairingApprovedSchema);
    expect(await screen.findByRole('heading', { name: `Opened /i/${id}/r/PUBQAFNG` })).toBeInTheDocument();
    expect(takeReview(id)).toBeUndefined();
  });

  it('on a phone, suggests installing the app on the review a shared doc’s link opens once paired', async () => {
    onPhone();
    const link = await openLink('laptop', PROTOCOL_VERSION, '?review=PUBQAFNG');
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    expect(screen.queryByRole('dialog')).toBeNull();

    await tell(session, PairingApprovedSchema);
    await screen.findByRole('heading', { name: /^Opened / });
    expect(screen.getByRole('dialog', { name: 'Install S.H.I.T.' })).toBeInTheDocument();
  });

  it.each(['//evil.example', '../../pair', 'https://evil.example/r/x', 'a/b'])(
    'opens no other page than a review, so ignores review=%s',
    async (review) => {
      const link = await openLink('laptop', PROTOCOL_VERSION, `?review=${encodeURIComponent(review)}`);
      const { session } = await link.answer();
      await screen.findByRole('button', { name: /^Copy code / });
      await tell(session, PairingApprovedSchema);
      expect(await screen.findByRole('heading', { name: 'Paired' })).toBeInTheDocument();
    },
  );

  it('says to share the doc again when a shared doc’s link expired', async () => {
    const link = await openLink('laptop', PROTOCOL_VERSION, '?review=PUBQAFNG');
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    await tell(session, PairingRefusedSchema, { reason: PairingRefused_Reason.EXPIRED });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('It expired.');
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Ask your agent to share the doc again.',
      'Open the new link in this browser.',
    ]);
  });

  it('says the link expired or isn’t valid when the instance doesn’t answer', async () => {
    const link = await openLink();
    await link.instanceEnd.receive();
    link.instanceEnd.close();
    expect(await screen.findByRole('heading', { name: "This link expired or isn't valid" })).toBeInTheDocument();
    expect(await pinnedInstance(await instanceId(link.instanceKey))).toBeUndefined();
  });

  it('says the server can’t be reached, not that the link expired, when the connection doesn’t open, and tries again', async () => {
    const instanceKey = await exportPublicKey((await generateECDHKey()).publicKey);
    const fragment = pairingFragment({ instanceKey, secret: crypto.getRandomValues(new Uint8Array(32)) });
    const [browserEnd, instanceEnd] = pipe();
    const open = vi
      .fn(async (_id: string): Promise<Transport> => browserEnd)
      .mockRejectedValueOnce(new TransportClosedError('WebSocket closed before it opened (1006)', 1006));
    render(
      <MemoryRouter initialEntries={[`/pair#${fragment}`]}>
        <Pair open={open} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Server unreachable' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent("Check this device's connection");
    expect(screen.queryByRole('heading', { name: "This link expired or isn't valid" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    // The handshake reaches the instance on the second attempt.
    await instanceEnd.receive();
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: 'Pair this browser' })).toBeInTheDocument();
  });

  // Opens the pair page on a link whose connection never opens; here is what the page's own /instance
  // answers.
  async function neverOpens(here = async (): Promise<string | undefined> => undefined) {
    onTestFinished(() => localStorage.clear());
    const instanceKey = await exportPublicKey((await generateECDHKey()).publicKey);
    const fragment = pairingFragment({ instanceKey, secret: crypto.getRandomValues(new Uint8Array(32)) });
    const open = vi.fn(async (_id: string): Promise<Transport> => {
      throw new TransportClosedError('WebSocket closed before it opened (1006)', 1006);
    });
    render(
      <MemoryRouter initialEntries={[`/pair#${fragment}`]}>
        <Pair open={open} here={here} />
      </MemoryRouter>,
    );
  }

  it('says the server can’t be reached when the page’s own origin doesn’t answer either', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const here = vi.fn(() => new Promise<undefined>(() => {}));
    await neverOpens(here);
    // Asked on load, and once the connection fails.
    await waitFor(() => expect(here).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(2000);
    expect(await screen.findByRole('heading', { name: 'Server unreachable' })).toBeInTheDocument();
  });

  it('says this device is offline when the connection doesn’t open and the browser has no network', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => onLine.mockRestore());
    await neverOpens();
    expect(await screen.findByRole('heading', { name: 'No connection' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent("Check this device's Wi-Fi or mobile data.");
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('says the instance is offline when the connection doesn’t open on loopback, where the daemon is the only server', async () => {
    onTestFinished(() => localStorage.clear());
    localStorage.setItem('shit.served-by-daemon', '');
    await neverOpens();
    expect(await screen.findByRole('heading', { name: 'Instance offline' })).toBeInTheDocument();
  });

  it('says the link expired when the connection doesn’t open and the daemon serving the page is another instance', async () => {
    await neverOpens(async () => 'another');
    expect(await screen.findByRole('heading', { name: "This link expired or isn't valid" })).toBeInTheDocument();
  });

  it('says the instance is offline, not that the link expired, when the relay closes with the offline code', async () => {
    const link = await openLink();
    await link.instanceEnd.receive();
    relayOffline(link.instanceEnd);
    expect(await screen.findByRole('heading', { name: 'Instance offline' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent("Open this link again once it's back.");
    expect(screen.queryByRole('heading', { name: "This link expired or isn't valid" })).not.toBeInTheDocument();
  });

  it('says the server is limiting this browser, not that the link expired, when the server closes with the limited code', async () => {
    const link = await openLink();
    relayLimited(link.instanceEnd);
    expect(await screen.findByRole('heading', { name: 'Server busy' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Open this link again in a minute.');
    expect(screen.queryByRole('heading', { name: "This link expired or isn't valid" })).not.toBeInTheDocument();
  });

  it('says the server closed the connection, not that the link expired, on its other close codes', async () => {
    const link = await openLink();
    await link.instanceEnd.receive();
    link.instanceEnd.closeWith(CloseCode.IDLE);
    expect(await screen.findByRole('heading', { name: 'The server closed the connection' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: "This link expired or isn't valid" })).not.toBeInTheDocument();
  });

  it('says the connection closed when it ends before an answer', async () => {
    const link = await openLink();
    await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    link.instanceEnd.close();
    expect(await screen.findByRole('heading', { name: 'The connection to shit closed before an answer' })).toBeInTheDocument();
  });

  it('links a shared doc’s review when the connection closes before an answer', async () => {
    const link = await openLink('laptop', PROTOCOL_VERSION, '?review=PUBQAFNG');
    await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    link.instanceEnd.close();
    const id = await instanceId(link.instanceKey);
    expect(await screen.findByRole('link', { name: 'open the doc' })).toHaveAttribute('href', `/i/${id}/r/PUBQAFNG`);
  });

  it('makes a guest of the instance the owner’s browser on approval, and only then', async () => {
    const link = await openLink();
    const id = await instanceId(link.instanceKey);
    await keepGuestOf(link.instanceKey);
    const { session } = await link.answer();
    await screen.findByRole('button', { name: /^Copy code / });
    expect(await guestOf(id)).toBeDefined();
    await tell(session, PairingApprovedSchema);
    await screen.findByRole('heading', { name: 'Paired' });
    expect(await guestOf(id)).toBeUndefined();
  });

  it('moves the same link to the instance’s line when it speaks another', async () => {
    const link = await openLink('laptop', PROTOCOL_VERSION + 1, '?review=PUBQAFNG');
    const moves = at(`/v/${PROTOCOL_VERSION}/pair?review=PUBQAFNG#${link.fragment}`);
    await link.answer().catch(() => {});
    await waitFor(() => expect(moves).toHaveBeenCalledExactlyOnceWith(`/v/${PROTOCOL_VERSION + 1}/pair?review=PUBQAFNG#${link.fragment}`));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says it can’t talk to shit when it was moved to the instance’s line and meets another', async () => {
    const link = await openLink('laptop', PROTOCOL_VERSION + 1);
    const moves = at(`/v/${PROTOCOL_VERSION}/pair#${link.fragment}`, true);
    await link.answer().catch(() => {});
    expect(await screen.findByRole('heading', { name: "This page and shit can't talk" })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Run shit update');
    expect(moves).not.toHaveBeenCalled();
    // Nothing the instance sends is shown but its name, its protocol version included.
    expect(screen.getByRole('alert')).not.toHaveTextContent(String(PROTOCOL_VERSION + 1));
  });

  it('closes the connection when it goes mid-handshake, so it holds none of the offer’s requests', async () => {
    const link = await openLink();
    await link.instanceEnd.receive();
    link.unmount();
    expect(link.browserEnd.closed).toBe(true);
  });
});
