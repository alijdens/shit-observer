import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { AccessRequest_Reason, OpenFileRefusal_Reason, type FileOutcome } from '../api/files';
import { LinkedDocRefusal_Reason, type LinkedDocOutcome } from '../api/linkedDocs';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { PROTOCOL_VERSION } from '../channel/session';
import { NotifyMe } from '../push/NotifyMe';
import { Author, ThreadKind } from '../protogen/shit/app/v1/thread_pb';
import { ScriptedReview } from './scriptedReview';
import { busyText, commentMessage, doc, frame, frameReady, fromFrame, liveScreen, location, media, nextCall, rendered, reviewOf, settle, showScreen, threadMessage } from './screenTesting';

// The notice named name, with its Details expanded.
function expanded(name: string): HTMLElement {
  const notice = screen.getByRole('status', { name });
  fireEvent.click(within(notice).getByRole('button', { name: 'Details' }));
  return notice;
}

// The header holds a link home and the text size button, and nothing of a page's, among its actions either.
function expectLogoAlone() {
  const header = screen.getByRole('banner');
  expect(within(header).getByRole('link', { name: 'S.H.I.T.' })).toHaveAttribute('href', '/');
  expect(within(header).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Text size']);
  const slots = [...header.querySelectorAll('.header-slots')];
  expect(slots.map((s) => s.childElementCount)).toEqual([0, 0, 0, 0]);
}

// Answers the page's next opening of a file, and returns the file the link is in and the link.
async function opened(review: ScriptedReview, outcome: FileOutcome) {
  const call = await nextCall(review, 'openFile');
  await settle(() => call.answer(outcome));
  return call.args;
}

const markdown = (path: string, content: string) => ({ kind: 'markdown', path, content, sharedDoc: false, fragment: '', line: 0 }) satisfies FileOutcome;

// Answers the page's next opening of a file as a shit without OpenFile does.
async function lacking(review: ScriptedReview) {
  const call = await nextCall(review, 'openFile');
  await settle(() => call.refuse(ErrorCode.UNKNOWN_METHOD, 'unknown method'));
  return call;
}

// Answers the page's next opening of a linked doc, and returns the path asked for.
async function linked(review: ScriptedReview, outcome: LinkedDocOutcome) {
  const call = await nextCall(review, 'openLinked');
  await settle(() => call.answer(outcome));
  return call.args[0];
}

const linkedDoc = (path: string, content: string): LinkedDocOutcome => ({ kind: 'doc', path, content, sharedDoc: false });

describe('the review page', () => {
  it('renders the doc in a sandboxed frame, with its path, version and the agent’s state, and follows its changes live, read-only once ended on a released shit', () => {
    const { review, posted } = liveScreen();
    expect(screen.getByText('spec.md')).toBeInTheDocument();
    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
    expect(screen.getByText('v2')).toBeInTheDocument();
    expect(screen.getByText(/Agent busy/)).toHaveTextContent('Agent busy · comments wait until it checks again');
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame().getAttribute('src')).toBe(`/v/${PROTOCOL_VERSION}/frame.html`);
    expect(rendered(posted)).toEqual(['# Spec v2']);

    act(() => review.event({ kind: 'docChanged', doc: doc(3n, '# Spec v3') }));
    expect(rendered(posted)).toEqual(['# Spec v2', '# Spec v3']);
    expect(screen.getByText('v3')).toBeInTheDocument();

    act(() => review.event({ kind: 'listeningChanged', listening: true }));
    expect(screen.getByText('Agent listening')).toBeInTheDocument();

    act(() => review.event({ kind: 'reviewEnded' }));
    expect(screen.getByText('Agent session ended · read-only')).toBeInTheDocument();
    const ended = expanded('Session ended');
    expect(ended).toHaveTextContent('The agent session ended, so this review is read-only.');
    expect(ended).toHaveTextContent('To keep going, ask a new agent session to share the doc.');
    expect(screen.queryByText('Agent listening')).not.toBeInTheDocument();
  });

  it('says the agent is disconnected once ended on a shit that keeps the review open, and goes back when an agent connects', () => {
    const { review } = liveScreen([], { staysOpen: true });

    act(() => review.event({ kind: 'reviewEnded' }));
    expect(screen.getByText(/Agent disconnected/)).toHaveTextContent('Agent disconnected · comments wait until an agent picks the review up');
    expect(screen.queryByText(/read-only/)).not.toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Session ended' })).not.toBeInTheDocument();
    expect(screen.queryByText(/share the doc/)).not.toBeInTheDocument();

    act(() => review.event({ kind: 'reviewConnected' }));
    expect(screen.getByText(/Agent busy/)).toBeInTheDocument();
    expect(screen.queryByText(/Agent disconnected/)).not.toBeInTheDocument();
    act(() => review.event({ kind: 'listeningChanged', listening: true }));
    expect(screen.getByText('Agent listening')).toBeInTheDocument();
  });

  it('shows the instance’s warning about the agent’s plugin in the bar’s notices while the review is open, its words under Details', () => {
    const warning = 'the S.H.I.T. plugin in this session is from 1.4.0 and `shit` is 1.5.0: restart the session';
    const { review } = liveScreen([], { agentWarning: warning });
    const owner = 'Restart your agent session to finish updating S.H.I.T.';
    const shown = screen.getByRole('status', { name: 'Agent warning' });
    expect(shown).toHaveTextContent(owner);
    expect(screen.getByRole('banner')).toContainElement(shown);
    expect(shown).not.toHaveTextContent('plugin');
    expect(expanded('Agent warning')).toHaveTextContent(warning);

    act(() => review.event({ kind: 'agentWarningChanged', warning: '' }));
    expect(screen.queryByRole('status', { name: 'Agent warning' })).not.toBeInTheDocument();

    act(() => review.event({ kind: 'agentWarningChanged', warning }));
    expect(screen.getByRole('status', { name: 'Agent warning' })).toHaveTextContent(owner);

    act(() => review.event({ kind: 'reviewEnded' }));
    expect(screen.getByText('Agent session ended · read-only')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Agent warning' })).not.toBeInTheDocument();
  });

  it('keeps the agent’s warning dismissed while the page is open, until another warning comes', () => {
    const warning = 'the S.H.I.T. plugin in this session is from 1.4.0 and `shit` is 1.5.0: restart the session';
    const { review } = liveScreen([], { agentWarning: warning });
    const shown = screen.getByRole('status', { name: 'Agent warning' });
    fireEvent.click(within(shown).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status', { name: 'Agent warning' })).not.toBeInTheDocument();

    act(() => review.event({ kind: 'listeningChanged', listening: true }));
    expect(screen.getByText('Agent listening')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Agent warning' })).not.toBeInTheDocument();

    act(() => review.event({ kind: 'agentWarningChanged', warning: `${warning}, again` }));
    expect(screen.getByRole('status', { name: 'Agent warning' })).toBeInTheDocument();
  });

  it('shows the cached review while offline, saying what the agent does is unknown, and nothing of the instance once it is back', () => {
    const review = new ScriptedReview({ review: reviewOf([], { listening: true }), status: 'offline' });
    const { setProps } = showScreen(review, { props: { connection: 'server-unreachable' } });
    expect(screen.getByRole('status', { name: 'Viewing the offline version' })).toBeInTheDocument();
    expect(rendered(frameReady())).toEqual(['# Spec v2']);
    expect(within(screen.getByRole('banner')).getByRole('img', { name: "shit can't be reached" })).toBeInTheDocument();
    expect(screen.getByText('Agent: unknown while offline')).toBeInTheDocument();
    expect(screen.queryByText('Agent listening')).not.toBeInTheDocument();

    act(() => review.setStatus('live'));
    setProps({});
    expect(screen.queryByRole('status', { name: 'Viewing the offline version' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: "shit can't be reached" })).not.toBeInTheDocument();
    expect(screen.getByText('Agent listening')).toBeInTheDocument();
  });

  it('says it is connecting over the cached review, which it shows', () => {
    const review = new ScriptedReview({ review: reviewOf(), status: 'offline' });
    showScreen(review, { props: { connection: 'connecting' } });
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    expect(screen.getByText('spec.md')).toBeInTheDocument();
    expect(screen.queryByText(/can't be reached/)).not.toBeInTheDocument();
  });

  it('leaves the wait to the placeholder while connecting with nothing cached', () => {
    showScreen(new ScriptedReview({ status: 'offline' }), { props: { connection: 'connecting' } });
    expect(screen.getByText('Opening the review…')).toBeInTheDocument();
    expect(screen.queryByText('Connecting…')).not.toBeInTheDocument();
  });

  it('puts the doc’s path, state, version chip and view switch in the app’s header, and Notify me in its ⋯', () => {
    liveScreen([], {}, { props: { notify: <NotifyMe state={{ kind: 'unavailable', why: "This browser can't show notifications." }} turnOn={() => {}} turnOff={() => {}} /> } });
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('heading', { level: 1 })).toHaveTextContent('docs/specs/spec.md');
    expect(within(header).getByText(/Agent busy/)).toBeInTheDocument();
    expect(within(header).getByRole('group', { name: 'Show the doc' })).toBeInTheDocument();
    // ⋯ in the text size control's place, its panel's items rendered only while it's open.
    const buttons = within(header).getAllByRole('button');
    expect(buttons.at(-1)).toHaveAccessibleName('More');
    expect(within(header).queryByRole('button', { name: 'Text size' })).not.toBeInTheDocument();
    expect(within(header).queryByRole('switch', { name: 'Notify me' })).not.toBeInTheDocument();
    act(() => buttons.at(-1)!.click());
    const more = within(header).getByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(within(panel).getByRole('switch', { name: 'Notify me' })).toHaveAccessibleDescription("This browser can't show notifications.");
    act(() => more.click());
    expect(within(header).queryByRole('switch', { name: 'Notify me' })).not.toBeInTheDocument();
    expect(within(header).getByRole('link', { name: 'S.H.I.T.' })).toHaveAttribute('href', '/');
    // By its text: testing-library's name for it drops the space before the dot.
    const chip = within(header).getByRole('button', { name: /^v2/ });
    expect(chip).toHaveTextContent(/^v2 · /);
    expect(chip).toHaveAttribute('aria-haspopup', 'menu');
    expect(screen.getAllByRole('banner')).toHaveLength(1);
  });

  for (const wide of [true, false]) {
    it(`opens on a placeholder of the page ${wide ? 'with' : 'without'} the threads column, saying so with a swipe, until the review arrives`, () => {
      media({ wide });
      const review = new ScriptedReview({ status: 'opening' });
      showScreen(review);
      expect(busyText(screen.getByText('Opening the review…'))).toBeInTheDocument();
      // The header's placeholder is drawn, not read, among its actions too, Threads' with the column beside
      // the doc: the logo and ⋯ are all a screen reader finds in it.
      const drawn = [...screen.getByRole('banner').querySelectorAll('.header-slots')].flatMap((s) => [...s.children]);
      expect(drawn.map((c) => c.getAttribute('aria-hidden'))).toEqual(wide ? ['true', 'true', 'true'] : ['true', 'true']);
      expect(screen.getByRole('banner').querySelectorAll('.placeholder-threads-button')).toHaveLength(wide ? 1 : 0);
      expect(within(screen.getByRole('banner')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['More']);
      expect(document.querySelector('.review-body')).toHaveClass(wide ? 'wide' : 'narrow');
      expect(document.querySelectorAll('.placeholder-card')).toHaveLength(wide ? 2 : 0);

      act(() => review.replace(reviewOf()));
      act(() => review.setStatus('live'));
      expect(within(screen.getByRole('banner')).getByRole('heading', { level: 1 })).toHaveTextContent('docs/specs/spec.md');
      expect(screen.queryByText('Opening the review…')).not.toBeInTheDocument();
      // The doc's place waits on its frame, which never loads here.
      expect(document.querySelector('[class*="placeholder"]:not(.placeholder-doc, .placeholder-doc *)')).toBeNull();
      expect(document.querySelector('.placeholder-doc')).toHaveTextContent('Opening the doc…');
    });
  }

  it('shows the logo alone in the header when the review can’t be opened', () => {
    showScreen(new ScriptedReview({ status: 'failed' }));
    expect(screen.getByRole('heading', { name: "This review can't be opened" })).toBeInTheDocument();
    expectLogoAlone();
  });

  it('keeps a deleted or moved doc’s last version readable under a notice', () => {
    const { posted } = liveScreen([], { unavailable: 'the file no longer exists' });
    const notice = screen.getByRole('status', { name: 'Doc unavailable' });
    expect(notice).toHaveTextContent('This doc was deleted or moved.');
    expect(notice).not.toHaveTextContent('the file no longer exists');
    expanded('Doc unavailable');
    expect(notice).toHaveTextContent('This is the last version shit could read (v2).');
    expect(notice).toHaveTextContent('the file no longer exists');
    expect(rendered(posted)).toEqual(['# Spec v2']);
  });

  it('says a deleted review no longer exists', () => {
    showScreen(new ScriptedReview({ status: 'deleted' }));
    expect(screen.getByRole('heading', { name: 'This review no longer exists' })).toBeInTheDocument();
    expectLogoAlone();
  });
});

// What a newer shit of the page's line may send that this app doesn't know, shown as unknown, never as
// something it knows.
describe('from a newer shit', () => {
  const NEWER = 99;

  it('shows a comment by an author this app doesn’t know as from an unknown author, waiting on nobody', () => {
    liveScreen([threadMessage(7n, [commentMessage(1n, NEWER as Author, 'Built by someone new')])]);
    const card = screen.getByRole('article', { name: 'Thread on “Spec”' });
    const comment = within(card).getAllByRole('listitem')[0];
    expect(within(comment).getByText('Unknown author')).toBeInTheDocument();
    for (const known of ['You', 'The agent', 'A device', 'Device report']) expect(within(comment).queryByText(known)).not.toBeInTheDocument();
    expect(comment).not.toHaveClass('owner', 'agent', 'device');
    expect(comment).toHaveTextContent('Built by someone new');
    expect(within(card).queryByText(/Not picked up yet|Picked up by/)).not.toBeInTheDocument();
  });

  it('shows a thread of a kind this app doesn’t know as needing a newer app, never as a comment thread, with nothing to do on it', () => {
    liveScreen([{ ...threadMessage(7n, [commentMessage(1n, Author.OWNER, 'Why?')]), kind: NEWER as ThreadKind }]);
    const card = screen.getByRole('article', { name: 'Unknown thread on “Spec”' });
    expect(screen.queryByRole('article', { name: /^Thread on/ })).not.toBeInTheDocument();
    act(() => card.click());
    expect(within(card).getByText(/only a newer app shows in full: reload the page/)).toBeInTheDocument();
    expect(within(card).getByText('Why?')).toBeInTheDocument();
    expect(within(card).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /^(Reply|Resolve)$/ })).not.toBeInTheDocument();
  });

  it('says the review needs a newer app, offering a reload, in place of the review', () => {
    showScreen(new ScriptedReview({ review: reviewOf(), status: 'newer' }));
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading', { name: 'This review needs a newer app' })).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(screen.queryByText('Opening the review…')).not.toBeInTheDocument();
  });
});

describe('links in the doc', () => {
  it('open a file through the instance, from the file the link is in, read-only, with a way back to the file it came from', async () => {
    const { review } = liveScreen([], {}, { router: 'browser' });
    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    expect(await opened(review, markdown('docs/notes/plan.md', '# Plan'))).toEqual(['docs/specs/spec.md', '../notes/plan.md']);
    expect(location()).toBe('/r/r1#file=docs%2Fnotes%2Fplan.md');
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('title', 'docs/notes/plan.md');
    const posted = frameReady();
    expect(rendered(posted)).toEqual(['# Plan']);
    expect(posted.filter((m) => (m as { kind: string }).kind === 'anchor')).toEqual([]);

    // A link in it is the instance's to resolve, from that file.
    fromFrame({ kind: 'link', href: '/abs/main.go:3' });
    expect(await opened(review, markdown('docs/notes/other.md', '# Other'))).toEqual(['docs/notes/plan.md', '/abs/main.go:3']);
    expect(location()).toBe('/r/r1#file=docs%2Fnotes%2Fother.md');
    // An entry pushed on the file since, as a thread opened on it would be, keeping its way back.
    const { usr, idx } = window.history.state as { usr: unknown; idx: number };
    window.history.pushState({ usr, key: 'thread', idx: idx + 1 }, '', window.location.href);
    act(() => void window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state as unknown })));
    // And a sheet's over it, with its index (backCloses.ts).
    window.history.pushState({ ...(window.history.state as object), sheet: true }, '', window.location.href);

    // The way back names the file it came from, and goes Back to it, past the entry pushed, adding none.
    const entries = window.history.length;
    const back = (name: string) =>
      act(async () => {
        const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
        screen.getByRole('link', { name }).click();
        await popped;
      });
    await back('Back to plan.md');
    expect(location()).toBe('/r/r1#file=docs%2Fnotes%2Fplan.md');
    await opened(review, markdown('docs/notes/plan.md', '# Plan'));
    await back('Back to spec.md');
    expect(location()).toBe('/r/r1');
    expect(window.history.length).toBe(entries);
    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
  });

  it('scroll another doc to the fragment its link names, once it shows', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'other.md#usage' });
    await opened(review, { ...markdown('docs/specs/other.md', '# Other'), fragment: 'usage' });
    const posted = frameReady();
    expect(rendered(posted)).toEqual(['# Other']);
    fromFrame({ kind: 'positions', seq: 1, positions: [] });
    expect(posted.filter((m) => (m as { kind: string }).kind === 'anchor')).toEqual([{ kind: 'anchor', seq: 1, id: 1, fragment: 'usage' }]);
  });

  it('show code and other text as its source, read-only and with no view switch, scrolled to the line its link names', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'main.go:3' });
    await opened(review, { kind: 'text', path: 'docs/specs/main.go', content: 'package main\n\n// <b>x</b>\n', line: 3 });
    expect(location()).toBe('/r/r1#file=docs%2Fspecs%2Fmain.go');
    const bar = screen.getByRole('banner');
    expect(within(bar).getByText('Read-only')).toBeInTheDocument();
    expect(within(bar).queryByRole('button', { name: 'Source' })).not.toBeInTheDocument();
    const posted = frameReady();
    const render = posted.find((m) => (m as { kind: string }).kind === 'render');
    expect(render).toMatchObject({ source: 'package main\n\n// <b>x</b>\n', view: 'source' });
    expect(posted.filter((m) => (m as { kind: string }).kind === 'anchor')).toEqual([]);
    fromFrame({ kind: 'positions', seq: 1, positions: [] });
    expect(posted.filter((m) => (m as { kind: string }).kind === 'anchor')).toEqual([{ kind: 'anchor', seq: 1, id: 1, fragment: '', line: 3 }]);
  });

  it('show the shared doc when a link leads back to it', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'other.md' });
    await opened(review, markdown('docs/specs/other.md', '# Other'));
    frameReady();
    fromFrame({ kind: 'link', href: '../specs/./spec.md' });
    await opened(review, { ...markdown('docs/specs/spec.md', '# Spec v2'), sharedDoc: true });
    expect(location()).toBe('/r/r1');
    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
    expect(screen.queryByText('Read-only')).not.toBeInTheDocument();
  });

  it('open a file again from its address after a reload: from itself by its name, or a ~/… or absolute path as the link', async () => {
    for (const [path, args] of [
      ['docs/notes/my plan.md', ['docs/notes/my plan.md', 'my%20plan.md']],
      ['~/other/plan.md', ['', '~/other/plan.md']],
      ['/tmp/plan.md', ['', '/tmp/plan.md']],
    ] as const) {
      const review = new ScriptedReview({ review: reviewOf() });
      const { unmount } = showScreen(review, { path: `/r/r1#${new URLSearchParams({ file: path })}` });
      expect(await opened(review, markdown(path, '# Plan')), path).toEqual(args);
      expect(rendered(frameReady())).toEqual(['# Plan']);
      expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('title', path);
      unmount();
    }
  });

  it('show no other file at a file’s address, when its name now leads elsewhere', async () => {
    const review = new ScriptedReview({ review: reviewOf() });
    showScreen(review, { path: '/r/r1#file=.github%2Fnotes.md' });
    await opened(review, markdown('docs/specs/notes.md', '# Other notes'));
    expect(location()).toBe('/r/r1#file=.github%2Fnotes.md');
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading')).toHaveTextContent(".github/notes.md can't be opened");
    expect(alert).toHaveTextContent('Its address no longer leads to it: open it again from its link.');
    expect(screen.queryByTitle('docs/specs/notes.md')).not.toBeInTheDocument();
  });

  it('say with a swipe that the file is opening, until it arrives, the link in the bar meanwhile', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    expect(location()).toBe('/r/r1#from=docs%2Fspecs%2Fspec.md&link=..%2Fnotes%2Fplan.md');
    expect(busyText(screen.getByText('Opening ../notes/plan.md…'))).not.toBeNull();
    const bar = screen.getByRole('banner');
    expect(within(bar).getByTitle('../notes/plan.md')).toHaveTextContent('../notes/plan.md');
    expect(within(bar).getByRole('link', { name: 'Back to spec.md' })).toBeInTheDocument();
    expect(within(bar).queryByText('Read-only')).not.toBeInTheDocument();
    await opened(review, markdown('docs/notes/plan.md', '# Plan'));
    expect(within(bar).getByText('Read-only')).toBeInTheDocument();
    expect(screen.queryByText('Opening ../notes/plan.md…')).not.toBeInTheDocument();
  });

  it('show why a file was refused, in the page’s words, at its address', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'big.log' });
    await opened(review, { kind: 'refused', reason: OpenFileRefusal_Reason.TOO_LARGE, message: '<b>large</b>', path: 'docs/specs/big.log' });
    expect(location()).toBe('/r/r1#file=docs%2Fspecs%2Fbig.log');
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading')).toHaveTextContent("docs/specs/big.log can't be opened");
    expect(alert).toHaveTextContent("shit won't open it: it's larger than shit opens.");
    expect(screen.queryByText('Opening big.log…')).not.toBeInTheDocument();
  });

  it('draw an image in the frame, never the page, and a file waiting for approval links to no page but a web one', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'diagram.png' });
    const content = new Uint8Array([1]);
    await opened(review, { kind: 'image', path: 'docs/specs/diagram.png', mediaType: 'image/png', content });
    const posted = frameReady();
    expect(rendered(posted)).toEqual(['![diagram.png](<diagram.png>)\n']);
    fromFrame({ kind: 'images', srcs: ['diagram.png'] });
    expect(await opened(review, { kind: 'image', path: 'docs/specs/diagram.png', mediaType: 'image/png', content })).toEqual(['docs/specs/diagram.png', 'diagram.png', true]);
    expect(posted.at(-1)).toEqual({ kind: 'images', seq: 1, reset: false, images: [{ src: 'diagram.png', state: 'drawn', type: 'image/png', content }] });
    expect(within(screen.getByRole('banner')).getByText('Read-only')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();

    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    frameReady();
    fromFrame({ kind: 'link', href: '~/.env' });
    const request = { id: 'a1', number: 1, path: '~/.env', reason: AccessRequest_Reason.OUTSIDE, pattern: '', extension: '', approvalUrl: 'javascript:alert(1)', expiresAt: new Date(0) };
    await opened(review, { kind: 'waiting', request });
    expect(screen.getByRole('heading', { level: 1, name: '~/.env needs your approval' })).toBeInTheDocument();
    expect(screen.getByText("It's outside the project.")).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Approve it here' })).not.toBeInTheDocument();
  });

  describe('with a shit without OpenFile', () => {
    it('open a relative markdown link as a linked doc, from the shared doc’s directory, as before', async () => {
      const { review } = liveScreen();
      fromFrame({ kind: 'link', href: '../notes/plan.md#goals' });
      await lacking(review);
      expect(await linked(review, linkedDoc('docs/notes/plan.md', '# Plan'))).toBe('../notes/plan.md');
      expect(location()).toBe('/r/r1#doc=..%2Fnotes%2Fplan.md');
      expect(screen.getByText('Read-only')).toBeInTheDocument();
      expect(rendered(frameReady())).toEqual(['# Plan']);

      // A link in the linked doc resolves from its directory.
      fromFrame({ kind: 'link', href: 'other.md' });
      expect((await lacking(review)).args).toEqual(['docs/notes/plan.md', 'other.md']);
      expect(await linked(review, linkedDoc('docs/notes/other.md', '# Other'))).toBe('../notes/other.md');
    });

    it('show why a linked doc was refused', async () => {
      const { review } = liveScreen();
      fromFrame({ kind: 'link', href: '../../../outside.md' });
      await lacking(review);
      await linked(review, { kind: 'refused', reason: LinkedDocRefusal_Reason.OUTSIDE_ROOT, message: '<b>outside</b>' });
      expect(screen.getByRole('alert')).toHaveTextContent("shit won't open it: it's outside the agent's working directory.");
    });

    it('say opening any other file needs a newer shit', async () => {
      const { review } = liveScreen();
      fromFrame({ kind: 'link', href: 'main.go' });
      await lacking(review);
      const alert = screen.getByRole('alert');
      expect(within(alert).getByRole('heading')).toHaveTextContent("main.go can't be opened");
      expect(alert).toHaveTextContent('Opening this file needs a newer shit: run shit update');
      expect(review.waiting('openLinked')).toEqual([]);
    });
  });

  it('ask nothing on an ended review: another doc says why, and the shared doc goes back to it', async () => {
    const { review } = liveScreen();
    act(() => review.event({ kind: 'reviewEnded' }));
    expect(screen.getByText('Agent session ended · read-only')).toBeInTheDocument();

    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading')).toHaveTextContent("../notes/plan.md can't be opened");
    expect(alert).toHaveTextContent("Linked docs aren't available once a review ended.");

    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    frameReady();
    fromFrame({ kind: 'link', href: 'main.go' });
    expect(screen.getByRole('alert')).toHaveTextContent("main.go can't be openedOpening this file needs a newer shit");

    act(() => screen.getByRole('link', { name: 'Back to spec.md' }).click());
    frameReady();
    fromFrame({ kind: 'link', href: '../specs/./spec.md#goals' });
    expect(location()).toBe('/r/r1');
    expect(screen.getByText('docs/specs/')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => {});
    expect(review.calls).toEqual([]);
  });

  it('open on a review that ended on a shit that keeps it open', async () => {
    const { review } = liveScreen([], { staysOpen: true });
    act(() => review.event({ kind: 'reviewEnded' }));
    expect(screen.getByText(/Agent disconnected/)).toBeInTheDocument();

    fromFrame({ kind: 'link', href: '../notes/plan.md' });
    await opened(review, markdown('docs/notes/plan.md', '# Plan'));
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('say an outcome this app doesn’t know needs a newer app, offering a reload', async () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'newer.md' });
    await opened(review, { kind: 'newer' });
    const alert = screen.getByRole('alert');
    expect(within(alert).getByRole('heading')).toHaveTextContent('newer.md needs a newer app');
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('open a web link in a new tab, at the URL as parsed, the page staying where it was', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'javascript:alert(1)' });
    expect(screen.getByRole('status', { name: 'Link not opened' })).toBeInTheDocument();

    fromFrame({ kind: 'link', href: 'HTTPS://Example.com/a b' });
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/a%20b', '_blank', 'noopener,noreferrer');
    // A notice about an earlier link goes, as when a doc link opens.
    expect(screen.queryByRole('status', { name: 'Link not opened' })).not.toBeInTheDocument();
    expect(location()).toBe('/r/r1');
    expect(review.calls).toEqual([]);
  });

  it('show other targets without following them', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    liveScreen();
    fromFrame({ kind: 'link', href: 'ftp://example.com/<b>x</b>' });
    expect(screen.getByRole('status', { name: 'Link not opened' })).toHaveTextContent("This link doesn't open here.");
    expect(expanded('Link not opened')).toHaveTextContent('Only web links and links to files open here. This one goes to ftp://example.com/<b>x</b>.');
    expect(open).not.toHaveBeenCalled();
    expect(location()).toBe('/r/r1');
    fireEvent.click(within(screen.getByRole('status', { name: 'Link not opened' })).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status', { name: 'Link not opened' })).not.toBeInTheDocument();
  });

  it('come only from the frame, as one of the expected kinds', () => {
    const { review } = liveScreen();
    fromFrame({ kind: 'link', href: 'other.md' }, window);
    fromFrame({ kind: 'navigate', href: 'other.md' });
    fromFrame({ kind: 'link', href: 42 });
    fromFrame('link');
    fromFrame({ kind: 'link', href: 'ftp://example.com' });
    expect(screen.getByRole('status', { name: 'Link not opened' })).toBeInTheDocument();
    expect(expanded('Link not opened')).toHaveTextContent('This one goes to ftp://example.com.');
    expect(location()).toBe('/r/r1');
    expect(review.calls).toEqual([]);
  });
});
