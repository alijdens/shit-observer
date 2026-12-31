import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';

import type { ContentBounds } from '../api/reviews';
import { PlacementState, type Author } from '../api/threads';
import { boxMarkdown, caretAtEnd, putCaret, typeInBox } from '../commentEditor/testing';
import { strokes } from '../frame/marker';
import { AgentNameContext } from './agentNameContext';
import { ContentBoundsContext } from './contentBounds';
import { serialise, type Part } from './replyParts';
import type { CommentLinks } from './CommentMarkdown';
import { Composer, Sheet, ThreadCard, ThreadList, type SheetStart } from './Threads';
import type { ShownComment, ShownThread } from './threadsModel';
import type { PassageTarget, Ref, RefTarget } from './threadRefs';

const thread: ShownThread = {
  key: 't7',
  id: 7n,
  kind: 'comment',
  quote: 'Spec',
  version: 1n,
  where: { kind: 'placed', start: 0, end: 4, state: PlacementState.UNCHANGED },
  comments: [{ key: 'c1', author: 'owner', text: 'Why?', isNew: false }],
  agentWorking: false,
};

// Each box's render, under the review's bounds when given, returns the texts it has sent so far.
const boxes: { name: string; field: string; send: string; render: (bounds?: ContentBounds) => () => string[] }[] = [
  {
    name: 'new comment',
    field: 'Comment',
    send: 'Comment',
    render: (bounds) => {
      const onPost = vi.fn((_text: string) => {});
      render(
        <ContentBoundsContext value={bounds}>
          <Composer quote="Spec" onPost={onPost} onClose={() => {}} onDiscard={() => {}} />
        </ContentBoundsContext>,
      );
      return () => onPost.mock.calls.map((c) => c[0]);
    },
  },
  {
    name: 'reply',
    field: 'Reply',
    send: 'Reply',
    render: (bounds) => {
      const onReply = vi.fn((_t: ShownThread, _text: string) => Promise.resolve());
      render(
        <ContentBoundsContext value={bounds}>
          <ThreadCard thread={thread} active readOnly={false} onReply={onReply} onResolve={() => {}} onReopen={() => {}} />
        </ContentBoundsContext>,
      );
      return () => onReply.mock.calls.map((c) => c[1]);
    },
  },
];

afterEach(() => vi.restoreAllMocks());

describe.each(boxes)('the $name box', (box) => {
  function type(text: string): HTMLElement {
    const field = screen.getByRole('textbox', { name: box.field });
    typeInBox(field, text);
    return field;
  }

  it.each([
    ['Ctrl', { ctrlKey: true }],
    ['Cmd', { metaKey: true }],
  ])('sends on %s+Enter', (_, modifier) => {
    const sent = box.render();
    fireEvent.keyDown(type('Looks good'), { key: 'Enter', ...modifier });
    expect(sent()).toEqual(['Looks good']);
  });

  it('adds a line on plain Enter instead of sending', () => {
    const sent = box.render();
    const field = type('Looks good');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(field.querySelectorAll('p')).toHaveLength(2);
    expect(sent()).toEqual([]);
  });

  it('leaves Escape to the page, unhandled', () => {
    box.render();
    expect(fireEvent.keyDown(type('Half'), { key: 'Escape', keyCode: 27 })).toBe(true);
  });

  it('sends nothing when the text is empty', () => {
    const sent = box.render();
    fireEvent.keyDown(type('  '), { key: 'Enter', ctrlKey: true });
    expect(sent()).toEqual([]);
  });

  it('sends nothing while an input method is composing', () => {
    const sent = box.render();
    const notCancelled = fireEvent.keyDown(type('にほん'), { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(notCancelled).toBe(true);
    expect(sent()).toEqual([]);
  });

  it.each([
    ['MacIntel', '⌘↵ to send', 'Meta+Enter'],
    ['Win32', 'Ctrl+↵ to send', 'Control+Enter'],
  ])('hints at the shortcut on %s', (platform, hint, shortcut) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    box.render();
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: box.field })).toHaveAttribute('aria-keyshortcuts', shortcut);
  });

  describe('under the review’s comment bound', () => {
    const bounds = { comment: 1000, quote: 4000 };
    const count = () => document.querySelector('.characters-left');
    const send = () => screen.getByRole('button', { name: box.send });

    it('counts the characters left down once fewer than 500 are, as the box’s description', () => {
      box.render(bounds);
      const field = type('a'.repeat(500));
      expect(count()).toBeNull();
      expect(field).not.toHaveAttribute('aria-describedby');
      type('a'.repeat(501));
      expect(count()).toHaveTextContent(/^499 characters left$/);
      expect(field).toHaveAccessibleDescription('499 characters left');
      type('a'.repeat(999));
      expect(count()).toHaveTextContent(/^1 character left$/);
      expect(send()).toBeEnabled();
    });

    it('sends a text at the bound', () => {
      const sent = box.render(bounds);
      fireEvent.keyDown(type('a'.repeat(1000)), { key: 'Enter', ctrlKey: true });
      expect(sent()).toEqual(['a'.repeat(1000)]);
    });

    it('keeps a text past it unsent, saying by how much, with its button off and no hint at the shortcut', () => {
      vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
      const sent = box.render(bounds);
      const field = type('a'.repeat(2234));
      expect(count()).toHaveTextContent(/^1,234 characters too many$/);
      expect(count()).toHaveClass('over');
      expect(send()).toBeDisabled();
      expect(screen.queryByText('Ctrl+↵ to send')).not.toBeInTheDocument();
      fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
      fireEvent.submit(field.closest('form')!);
      expect(sent()).toEqual([]);
      expect(boxMarkdown(field)).toBe('a'.repeat(2234));
    });

    it('limits nothing without one', () => {
      const sent = box.render();
      fireEvent.keyDown(type('a'.repeat(30000)), { key: 'Enter', ctrlKey: true });
      expect(count()).toBeNull();
      expect(sent()).toEqual(['a'.repeat(30000)]);
    });
  });
});

describe('a reply under the review’s comment bound', () => {
  it('counts what is sent: its text with the lines of the passages it quotes', () => {
    const parts: Part[] = [
      { kind: 'text', text: '' },
      { kind: 'quote', comment: 'c1', start: 0, end: 4, text: 'Why?' },
      { kind: 'text', text: 'a'.repeat(10) },
    ];
    // "> Why?", a blank line, then the text.
    expect(serialise(parts)).toHaveLength(18);
    render(
      <ContentBoundsContext value={{ comment: 20, quote: 4000 }}>
        <ThreadCard thread={thread} active readOnly={false} drafts={{ get: () => parts, set: () => {} }} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />
      </ContentBoundsContext>,
    );
    expect(document.querySelector('.characters-left')).toHaveTextContent(/^2 characters left$/);
  });
});

describe('a comment in a thread card', () => {
  const quoting = (text: string, resolved?: ShownThread['resolved']): ShownThread => ({
    ...thread,
    resolved,
    comments: [{ key: 'c3', author: 'agent', text, isNew: false }],
  });
  const card = (t: ShownThread, active = true) =>
    render(<ThreadCard thread={t} active={active} readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />);

  const commentText = (container: HTMLElement) => container.querySelector('[data-comment="c3"]')!;

  it('renders its markdown as elements, with where each shown text starts', () => {
    const { container } = card(quoting('About *this*:\n> `x`\n\n- [x] done\n\n```js\nlet a\n```'));
    const text = commentText(container);
    expect(text.querySelector('p em')).toHaveTextContent('this');
    expect(text.querySelector('blockquote.quote code')).toHaveTextContent('x');
    expect(text.querySelector('li')).toHaveTextContent('☑done');
    expect(text.querySelector('input')).toBeNull();
    expect(text.querySelector('pre code.hljs .hljs-keyword')).toHaveTextContent('let');
    expect([...text.querySelectorAll('[data-offset]')].map((e) => [e.getAttribute('data-offset'), e.textContent])).toEqual([
      ['0', 'About '],
      ['7', 'this'],
      ['12', ':'],
      ['17', 'x'],
      ['27', 'done'],
      ['39', 'let'],
      ['42', ' a'],
    ]);
  });

  it('renders HTML, scripts and images as their text, creating no such element', () => {
    const html = '<script>window.pwned = 1</script> <img src=x onerror="window.pwned = 1"> <iframe src="https://example.com"></iframe>';
    const { container } = card(quoting(`${html}\n\n![a cat](https://example.com/cat.png)`));
    const text = commentText(container);
    expect(text.textContent).toBe(`${html}a cat`);
    expect(text.querySelector('script, img, iframe, [onerror], [src]')).toBeNull();
  });

  describe('links', () => {
    const links = (over: Partial<CommentLinks>): CommentLinks => ({
      docPath: 'docs/spec.md',
      onLink: () => {},
      target: () => undefined,
      passage: () => undefined,
      onRef: () => {},
      onMissing: () => {},
      onPlace: () => {},
      ...over,
    });
    const linking = (onLink = vi.fn()) => {
      const t = quoting('See [the plan](../plan.md#steps), [the code](<src/main 1.go?raw=1#L5-L9>), [the site](<HTTPS://Example.com/a b>) and [the script](javascript:alert(1)).');
      const onActivate = vi.fn();
      const { container } = render(
        <ThreadCard
          thread={t}
          active
          readOnly={false}
          onActivate={onActivate}
          onReply={() => Promise.resolve()}
          onResolve={() => {}}
          onReopen={() => {}}
          links={links({ onLink })}
        />,
      );
      return { onLink, onActivate, link: (name: string) => within(commentText(container) as HTMLElement).getByText(name).closest('a')! };
    };

    it('opens one to a file through the viewer, as a doc link, at a link it writes from what it parsed and the file the comment is on', () => {
      const { onLink, link } = linking();
      expect(link('the plan')).toHaveAttribute('href', '?#from=docs%2Fspec.md&link=..%2Fplan.md%23steps');
      expect(fireEvent.click(link('the plan'))).toBe(false);
      expect(onLink).toHaveBeenCalledExactlyOnceWith('../plan.md#steps');

      expect(link('the code')).toHaveAttribute('href', '?#from=docs%2Fspec.md&link=src%2Fmain%25201.go%23L5');
      expect(fireEvent.click(link('the code'))).toBe(false);
      expect(onLink).toHaveBeenLastCalledWith('src/main%201.go#L5');

      // A middle or modified click is the browser's, at the same href.
      expect(fireEvent.click(link('the code'), { ctrlKey: true })).toBe(true);
      expect(onLink).toHaveBeenCalledTimes(2);
    });

    it('shows an image as its alt text, linking to the file as a doc link does', () => {
      const onLink = vi.fn();
      const t = quoting('See ![the chart](charts/q1.png).');
      const { container } = render(
        <ThreadCard thread={t} active readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} links={links({ onLink })} />,
      );
      const link = within(commentText(container) as HTMLElement).getByText('the chart').closest('a')!;
      expect(link).toHaveAttribute('href', '?#from=docs%2Fspec.md&link=charts%2Fq1.png');
      expect(fireEvent.click(link)).toBe(false);
      expect(onLink).toHaveBeenCalledExactlyOnceWith('charts/q1.png');
      expect(container.querySelector('img')).toBeNull();
    });

    it('opens a web link through the viewer, its href the URL as parsed, in a new tab', () => {
      const { onLink, onActivate, link } = linking();
      const site = link('the site');
      expect(site).toHaveAttribute('href', 'https://example.com/a%20b');
      expect(site).toHaveAttribute('title', 'https://example.com/a%20b');
      expect(site).toHaveAttribute('target', '_blank');
      expect(site).toHaveAttribute('rel', 'noopener noreferrer');
      expect(fireEvent.click(site)).toBe(false);
      expect(onLink).toHaveBeenCalledExactlyOnceWith('HTTPS://Example.com/a b');
      // The click is the link's alone.
      expect(onActivate).not.toHaveBeenCalled();

      // A middle or modified click is the browser's, at the same href.
      expect(fireEvent.click(site, { ctrlKey: true })).toBe(true);
      expect(onLink).toHaveBeenCalledOnce();
    });

    it('scrolls the doc to a fragment through the viewer, with an href built from the fragment it decoded', () => {
      const onPlace = vi.fn();
      const onActivate = vi.fn();
      const t = quoting('See [the café](#caf%C3%A9"onclick=x).');
      const { container } = render(
        <ThreadCard thread={t} active readOnly={false} onActivate={onActivate} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} links={links({ onPlace })} />,
      );
      const link = within(commentText(container) as HTMLElement).getByText('the café').closest('a')!;
      expect(link).toHaveAttribute('href', '#caf%C3%A9%22onclick%3Dx');
      expect(fireEvent.click(link)).toBe(false);
      expect(onPlace).toHaveBeenCalledExactlyOnceWith({ fragment: 'café"onclick=x' }, link);
      expect(onActivate).not.toHaveBeenCalled();
    });

    it('gives a fragment on another file an href that opens that file at it', () => {
      const t = quoting('See [the steps](#steps).');
      const { container } = render(
        <ThreadCard
          thread={t}
          active
          readOnly={false}
          onReply={() => Promise.resolve()}
          onResolve={() => {}}
          onReopen={() => {}}
          links={links({ docPath: 'docs/my plan.md', file: 'docs/my plan.md' })}
        />,
      );
      const link = within(commentText(container) as HTMLElement).getByText('the steps').closest('a')!;
      expect(link).toHaveAttribute('href', '?#from=docs%2Fmy+plan.md&link=my%2520plan.md%23steps');
    });

    it('shows any other with its URL as its title and no href, telling the viewer when clicked', () => {
      const { onLink, link } = linking();
      expect(link('the script')).not.toHaveAttribute('href');
      expect(link('the script')).toHaveAttribute('title', 'javascript:alert(1)');
      fireEvent.click(link('the script'));
      expect(onLink).toHaveBeenCalledWith('javascript:alert(1)');
    });

    describe('to a thread, a comment or a passage', () => {
      // Thread 15 holds comment 412, and the review has passage 87, passage 88 on another file and passage 89, whose
      // text is gone; thread 12, comment 400 and passage 412 aren't in it.
      const passages: Record<string, PassageTarget> = {
        87: { passage: 87n, gone: false },
        88: { passage: 88n, file: 'docs/my plan.md', gone: false },
        89: { passage: 89n, gone: true },
      };
      const target = (ref: Ref): RefTarget | undefined =>
        ref.kind === 'thread' ? (ref.id === 15n ? { thread: 15n } : undefined) : ref.id === 412n ? { thread: 15n, comment: 412n } : undefined;
      const referring = (text: string, collapsed = false) => {
        const onLink = vi.fn();
        const onRef = vi.fn();
        const onMissing = vi.fn();
        const onPlace = vi.fn();
        const onActivate = vi.fn();
        const { container } = render(
          <ThreadCard
            thread={quoting(text)}
            active={!collapsed}
            collapsed={collapsed}
            readOnly={false}
            onActivate={onActivate}
            onReply={() => Promise.resolve()}
            onResolve={() => {}}
            onReopen={() => {}}
            links={links({ onLink, target, passage: (id) => passages[id.toString()], onRef, onMissing, onPlace })}
          />,
        );
        return { container, onLink, onRef, onMissing, onPlace, onActivate, link: (name: string) => within(commentText(container) as HTMLElement).getByText(name).closest('a')! };
      };

      it.each([
        ['a thread', '[thread 15](shit:thread/15)', '?thread=15', 'Thread 15', { thread: 15n }],
        ['a comment', '[your choice](shit:comment/412)', '?comment=412', 'Comment 412 in thread 15', { thread: 15n, comment: 412n }],
        ['a thread, by reference, the scheme in capitals', '[thread 15][r]\n\n[r]: SHIT:thread/15 "Elsewhere"', '?thread=15', 'Thread 15', { thread: 15n }],
      ])('makes one to %s a link to the review page’s address for it, built from its ids, that a plain click follows', (_, text, href, title, to) => {
        const { onRef, onLink, link } = referring(text);
        const a = link(text.match(/^\[([^\]]+)\]/)![1]);
        expect(a).toHaveAttribute('href', href);
        expect(a).toHaveAttribute('title', title);
        expect(a).not.toHaveClass('not-followed');
        expect(fireEvent.click(a)).toBe(false);
        expect(onRef).toHaveBeenCalledWith(to);
        expect(onLink).not.toHaveBeenCalled();
      });

      it.each([
        ['a passage', 87, '?passage=87'],
        ['a passage on another file', 88, '?passage=88#file=docs%2Fmy+plan.md'],
        ['a passage gone from the doc', 89, '?passage=89'],
      ])('makes one to %s a link to the review page’s address for it, that a plain click follows with the link', (_, id, href) => {
        const { onPlace, onRef, onLink, link } = referring(`[the budget](SHIT:passage/${id} "Elsewhere")`);
        const a = link('the budget');
        expect(a).toHaveAttribute('href', href);
        expect(a).not.toHaveClass('not-followed');
        expect(fireEvent.click(a, { ctrlKey: true })).toBe(true);
        expect(onPlace).not.toHaveBeenCalled();
        expect(fireEvent.click(a)).toBe(false);
        expect(onPlace).toHaveBeenCalledExactlyOnceWith(passages[id], a);
        expect(onRef).not.toHaveBeenCalled();
        expect(onLink).not.toHaveBeenCalled();
      });

      it('shows one to a passage gone from the doc as broken, saying so in its tooltip and its description, and no other', () => {
        const { link } = referring('[now](shit:passage/87) [gone](shit:passage/89)');
        expect(link('gone').firstElementChild).toHaveClass('broken-link');
        expect(link('gone')).toHaveAttribute('title', 'This text was removed from the doc');
        expect(link('gone')).toHaveAccessibleDescription('This text was removed from the doc');
        expect(link('gone')).toHaveAccessibleName('gone');
        expect(link('now').querySelector('svg')).toBeNull();
        expect(link('now')).not.toHaveAttribute('title');
      });

      it.each([
        ['Ctrl', { ctrlKey: true }],
        ['Cmd', { metaKey: true }],
        ['Shift', { shiftKey: true }],
      ])('leaves a %s click to the browser, which opens its href in a new tab', (_, modifier) => {
        const { container, onRef, link } = referring('[thread 15](shit:thread/15)');
        // Whether the page left it to the browser, as jsdom can't open a tab: on React's root, after its
        // handlers, as the link stops the click there.
        let left: boolean | undefined;
        container.addEventListener('click', (e) => {
          left = !e.defaultPrevented;
          e.preventDefault();
        });
        fireEvent.click(link('thread 15'), modifier);
        expect(left).toBe(true);
        expect(onRef).not.toHaveBeenCalled();
      });

      it.each([
        ['a thread', '[thread 12](shit:thread/12)', 'thread 12', { kind: 'thread', id: 12n }],
        ['a comment', '[that](shit:comment/400)', 'that', { kind: 'comment', id: 400n }],
        ['a passage, whose id a comment has,', '[that](shit:passage/412)', 'that', { kind: 'passage', id: 412n }],
      ])('shows one to %s not in the review as a link not followed, telling the viewer when clicked', (_, text, name, ref) => {
        const { onMissing, link } = referring(text);
        expect(link(name)).not.toHaveAttribute('href');
        expect(link(name)).toHaveClass('not-followed');
        fireEvent.click(link(name));
        expect(onMissing).toHaveBeenCalledExactlyOnceWith(ref);
      });

      it('shows a malformed one as any link not followed', () => {
        const url = 'shit:threads/15';
        const { onMissing, onLink, link } = referring(`[that](${url})`);
        expect(link('that')).not.toHaveAttribute('href');
        expect(link('that')).toHaveClass('not-followed');
        fireEvent.click(link('that'));
        expect(onLink).toHaveBeenCalledWith(url);
        expect(onMissing).not.toHaveBeenCalled();
      });

      it.each([
        ['followed', '[thread 15](shit:thread/15)', 'thread 15'],
        ['to a passage', '[the budget](shit:passage/87)', 'the budget'],
        ['not in the review', '[thread 12](shit:thread/12)', 'thread 12'],
      ])('keeps the click on one %s from opening the preview it’s in', (_, text, name) => {
        const { onRef, onPlace, onMissing, onActivate, link } = referring(text, true);
        fireEvent.click(link(name));
        expect(onRef.mock.calls.length + onPlace.mock.calls.length + onMissing.mock.calls.length).toBe(1);
        expect(onActivate).not.toHaveBeenCalled();
      });
    });
  });

  it('shows a single line break as typed', () => {
    const { container } = card(quoting('Why?\nBecause.'));
    expect(commentText(container).querySelector('p')!.textContent).toBe('Why?\nBecause.');
  });
});

describe('a collapsed card', () => {
  const comment = (key: string, author: Author, text: string, over: Partial<ShownComment> = {}): ShownComment => ({ key, author, text, isNew: false, ...over });
  const why = comment('c1', 'owner', 'Why?');
  const speed = comment('c2', 'agent', 'Speed.');
  const how = comment('c3', 'owner', 'How fast?');
  const done = comment('c4', 'agent', 'Fast enough.');

  function renderCard(over: Partial<ShownThread>, glows?: string[]) {
    const onActivate = vi.fn();
    const props = { thread: { ...thread, ...over }, readOnly: false, glows: glows && new Map(glows.map((k) => [k, 1])), onActivate, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
    const { container, rerender } = render(<ThreadCard {...props} active={false} collapsed />);
    return { card: container.querySelector('article')!, onActivate, open: () => rerender(<ThreadCard {...props} active collapsed={false} />) };
  }

  // The text of each comment shown, and the line for those hidden.
  const shown = (card: Element) =>
    [...card.querySelectorAll('.comments > li')].map((li) => (li.classList.contains('more-replies') ? li.textContent : li.querySelector('.comment-text')!.textContent));

  it.each([
    ['one comment', [why], ['Why?']],
    ['two comments', [why, speed], ['Why?', 'Speed.']],
    ['three comments', [why, speed, done], ['Why?', '1 more reply', 'Fast enough.']],
    ['several comments', [why, speed, how, done], ['Why?', '2 more replies', 'Fast enough.']],
  ])('with %s shows the first and the last, with a line for any between them', (_, comments, expected) => {
    const { card } = renderCard({ comments });
    expect(card).toHaveClass('thread', 'preview');
    expect(card).not.toHaveClass('collapsed');
    expect(shown(card)).toEqual(expected);
    expect(within(card).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
  });

  it('says how many of the replies it hides are new, and shows the New badge of its last comment', () => {
    const { card } = renderCard({ comments: [why, { ...speed, isNew: true }, how, { ...done, isNew: true }] });
    expect(shown(card)).toEqual(['Why?', '2 more replies, 1 new', 'Fast enough.']);
    const badges = within(card).getAllByText('New');
    expect(badges).toHaveLength(1);
    expect(badges[0].closest('li')).toHaveTextContent('Fast enough.');
  });

  it('shows its passage note, the delivery state of the comments it shows, and that the agent is working', () => {
    const { card } = renderCard({
      where: { kind: 'placed', start: 0, end: 4, state: PlacementState.EDITED },
      comments: [{ ...why, delivery: 'pickedUp' }, speed, { ...how, delivery: 'sending' }, comment('c5', 'owner', 'Well?', { delivery: 'waiting' })],
      agentWorking: true,
    });
    expect(card).toHaveTextContent('Changed since your comment');
    expect(within(card).queryByText('Picked up by the agent')).not.toBeInTheDocument();
    expect(within(card).getByText('Not picked up yet')).toBeInTheDocument();
    expect(within(card).queryByText('Sending…')).not.toBeInTheDocument();
    expect(within(card).getByText('The agent is working on this')).toBeInTheDocument();
  });

  it('marks each comment and report it cuts as going on, and none once open', () => {
    // jsdom lays nothing out: a text holding "long" overflows its cut.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.textContent!.includes('long') ? 90 : 60;
    });
    const report = comment('c0', 'device', 'A long report', { device: 'Chrome' });
    const { card, open } = renderCard({ kind: 'render_problem', comments: [report, speed, comment('c5', 'agent', 'A long answer')] });
    const marked = () => [...card.querySelectorAll('.comments > li.comment')].map((li) => [li.querySelector('[data-more]')?.textContent, within(li as HTMLElement).queryByText('…more') !== null]);
    expect(marked()).toEqual([
      ['A long report', true],
      ['A long answer', true],
    ]);
    open();
    expect(marked()).toEqual([
      [undefined, false],
      [undefined, false],
      [undefined, false],
    ]);
  });

  describe('status lines', () => {
    const icon = (line: HTMLElement) => line.querySelector('svg');

    it.each([
      ['sending', 'Sending…', 'icon send'],
      ['waiting', 'Not picked up yet', 'icon hourglass'],
    ] as const)('starts a %s comment’s line with the phone marker’s icon', (delivery, words, icons) => {
      const { card } = renderCard({ comments: [{ ...why, delivery }] });
      const line = within(card).getByText(words);
      expect(line).toHaveClass('status-line');
      expect(line.firstElementChild).toBe(icon(line));
      expect(icon(line)).toHaveAttribute('class', icons);
      expect(icon(line)).toHaveAttribute('aria-hidden', 'true');
      expect(line).toHaveTextContent(words);
    });

    it('starts the line of the agent working with the pen, and has no line for a comment it picked up', () => {
      const { card } = renderCard({ comments: [{ ...why, delivery: 'pickedUp' }], agentWorking: true });
      const lines = card.querySelectorAll<HTMLElement>('.status-line');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toHaveTextContent('The agent is working on this');
      expect(icon(lines[0])).toHaveAttribute('class', 'icon pen');
      expect(icon(lines[0])).toHaveAttribute('aria-hidden', 'true');
    });

    it('starts the line of a comment picked up by an agent no longer working with the pen', () => {
      const { card } = renderCard({ comments: [{ ...why, delivery: 'pickedUp' }] });
      const lines = card.querySelectorAll<HTMLElement>('.status-line');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toHaveTextContent('Picked up by the agent');
      expect(icon(lines[0])).toHaveAttribute('class', 'icon pen');
      expect(icon(lines[0])).toHaveAttribute('aria-hidden', 'true');
    });

    it('has no line once the agent replied to the comment it picked up, nor on a resolved thread', () => {
      expect(renderCard({ comments: [{ ...why, delivery: 'pickedUp' }, speed] }).card.querySelector('.status-line')).toBeNull();
      const resolved = renderCard({ comments: [{ ...why, delivery: 'pickedUp' }], resolved: { by: 'owner' } });
      resolved.open();
      expect(resolved.card).toHaveClass('resolved');
      expect(resolved.card.querySelector('.status-line')).toBeNull();
    });
  });

  describe('the count of new replies', () => {
    const badge = (card: Element) => within(card as HTMLElement).queryByRole('img', { name: /new repl/ });

    it('is a badge on the card with the number of the thread’s new replies, those a preview hides included', () => {
      const { card } = renderCard({ comments: [why, { ...speed, isNew: true }, how, { ...done, isNew: true }] });
      expect(badge(card)).toHaveTextContent('2');
      expect(badge(card)).toHaveAccessibleName('2 new replies');
      expect(badge(card)).toHaveClass('new-count');
      expect(within(card).getAllByText('New')).toHaveLength(1);
    });

    it('says one new reply in the singular, and is not there without any', () => {
      const { card } = renderCard({ comments: [why, { ...speed, isNew: true }] });
      expect(badge(card)).toHaveAccessibleName('1 new reply');
      const { card: none } = renderCard({ comments: [why, speed] });
      expect(badge(none)).toBeNull();
    });

    it('says new comments, not replies, on a thread the agent opened that the owner hasn’t', () => {
      const { card } = renderCard({ comments: [{ ...speed, isNew: true }, { ...done, isNew: true }] });
      expect(within(card).getByRole('img', { name: '2 new comments' })).toHaveTextContent('2');
      expect(badge(card)).toBeNull();
    });

    it('is not on a phone’s sheet, which has its marker', () => {
      const { container } = render(<ThreadCard thread={{ ...thread, comments: [{ key: 'c2', author: 'agent', text: 'Speed.', isNew: true }] }} active cutQuote readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />);
      expect(container.querySelector('.new-count')).toBeNull();
    });
  });

  it('opens on a click, showing every comment, its first and last the same elements, and the reply box', () => {
    const { card, onActivate, open } = renderCard({ comments: [why, speed, how, done] });
    const [first, last] = [card.querySelector('[data-comment="c1"]')!.closest('li'), card.querySelector('[data-comment="c4"]')!.closest('li')];
    act(() => card.click());
    expect(onActivate).toHaveBeenCalled();
    open();
    expect(card).not.toHaveClass('preview');
    expect(shown(card)).toEqual(['Why?', 'Speed.', 'How fast?', 'Fast enough.']);
    expect(card.querySelector('[data-comment="c1"]')!.closest('li')).toBe(first);
    expect(card.querySelector('[data-comment="c4"]')!.closest('li')).toBe(last);
    expect(within(card).getByRole('textbox', { name: 'Reply' })).toBeInTheDocument();
  });

  it('asks for all of its replies when its line for those it hides is clicked', () => {
    const { card, onActivate } = renderCard({ comments: [why, speed, how, done] });
    act(() => within(card).getByText('2 more replies').click());
    expect(onActivate.mock.calls).toEqual([[true]]);
    act(() => within(card).getByText('Why?').click());
    expect(onActivate.mock.calls.at(-1)).toEqual([]);
  });

  it('opens from the keyboard on Enter or Space while it holds the focus, and leaves a key on a button inside it to the button', () => {
    const { card, onActivate, open } = renderCard({ where: { kind: 'placed', start: 0, end: 4, state: PlacementState.EDITED }, comments: [why, speed] });
    fireEvent.keyDown(within(card).getByRole('button', { name: 'Compare' }), { key: 'Enter' });
    expect(onActivate).not.toHaveBeenCalled();
    fireEvent.keyDown(card, { key: 'Tab' });
    expect(onActivate).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(card, { key: 'Enter' })).toBe(false);
    expect(fireEvent.keyDown(card, { key: ' ' })).toBe(false);
    expect(onActivate.mock.calls).toEqual([
      [false, true],
      [false, true],
    ]);
    open();
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(onActivate).toHaveBeenCalledTimes(2);
  });

  it('shows a resolved thread as a preview with who resolved it, Reopen and the New pill, and all of it once open', () => {
    const onReopen = vi.fn();
    const onActivate = vi.fn();
    const t = { ...thread, comments: [why, speed, how, { ...done, isNew: true }], resolved: { by: 'agent' as const } };
    const props = { thread: t, readOnly: false, onActivate, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen };
    const { container, rerender } = render(<ThreadCard {...props} active={false} collapsed />);
    const card = container.querySelector('article')!;
    expect(card).toHaveClass('resolved', 'preview');
    expect(shown(card)).toEqual(['Why?', '2 more replies', 'Fast enough.']);
    expect(card.querySelector('.new-count')).toHaveTextContent('1');
    expect(card.querySelector('.resolved-by')).toHaveTextContent('Resolved by the agent');
    act(() => within(card).getByRole('button', { name: 'Reopen' }).click());
    expect(onReopen).toHaveBeenCalledWith(t);
    expect(onActivate).not.toHaveBeenCalled();

    rerender(<ThreadCard {...props} active collapsed={false} />);
    expect(card).not.toHaveClass('preview');
    expect(shown(card)).toEqual(['Why?', 'Speed.', 'How fast?', 'Fast enough.']);
    expect(card.querySelector('.resolved-by')).toHaveTextContent('Resolved by the agent');
    expect(within(card).queryByRole('textbox', { name: 'Reply' })).not.toBeInTheDocument();
  });

  // The comments that glow, by their text.
  const glowing = (card: Element) => [...card.querySelectorAll('.comments > li.glow')].map((li) => li.querySelector('.comment-text')!.textContent);

  it.each([
    ['a reply it hides', [why, speed, how, done], 'c2', 'Fast enough.'],
    ['its last comment', [why, speed, how, done], 'c4', 'Fast enough.'],
    ['a reply it shows', [why, speed], 'c2', 'Speed.'],
  ])('glowing for %s, makes its last comment glow, not the card', (_, comments, glows, expected) => {
    const { card } = renderCard({ comments }, [glows]);
    expect(glowing(card)).toEqual([expected]);
    expect(card).not.toHaveClass('glow');
  });
});

describe('a card open in the desktop column', () => {
  const comment = (key: string, text: string): ShownComment => ({ key, author: 'agent', text, isNew: false });
  const comments = [comment('c1', 'Why?'), comment('c2', 'Speed.'), comment('c3', 'How fast?'), comment('c4', 'Fast enough.')];
  const shown = (card: Element) => [...card.querySelectorAll('.comments > li')].map((li) => (li.querySelector('.comment-text') ?? li).textContent);

  function renderCard(over: Partial<ComponentProps<typeof ThreadCard>>) {
    const { container } = render(
      <ThreadCard thread={{ ...thread, comments }} active readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} {...over} />,
    );
    return container.querySelector('article')!;
  }

  it.each([
    ['its reply box', false, (card: HTMLElement) => within(card).getByRole('textbox', { name: 'Reply' })],
    ['the card, which has no reply box on a read-only review', true, (card: HTMLElement) => card],
  ])('opened from the keyboard, takes the focus to %s', (_, readOnly, focused) => {
    const onReplyFocusTaken = vi.fn();
    const card = renderCard({ readOnly, focusReply: { card: true }, onReplyFocusTaken });
    expect(focused(card)).toHaveFocus();
    expect(onReplyFocusTaken).toHaveBeenCalledTimes(1);
  });

  it('folds the comments it is given behind a divider saying how many, which shows them', () => {
    const onUnfold = vi.fn();
    const card = renderCard({ inColumn: true, folded: new Set(['c2', 'c3']), onUnfold });
    expect(shown(card)).toEqual(['Why?', '2 other replies', 'Fast enough.']);
    act(() => within(card).getByRole('button', { name: '2 other replies' }).click());
    expect(onUnfold).toHaveBeenCalledTimes(1);
  });

  it('folds by key, those it is given wherever they sit', () => {
    const card = renderCard({ inColumn: true, folded: new Set(['c2', 'c4']) });
    expect(shown(card)).toEqual(['Why?', '2 other replies', 'How fast?']);
  });

  it('keeps "…more" clear of the scrollbar a long comment gets once opened from a preview', () => {
    // jsdom lays nothing out: a text holding "long" overflows, and has a 15 px scrollbar where it scrolls.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.textContent!.includes('long') ? 90 : 60;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.closest('.scrolls-long') ? 185 : 200;
    });
    const props = { thread: { ...thread, comments: [comment('c1', 'A long answer')] }, readOnly: false, inColumn: true, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
    const { container, rerender } = render(<ThreadCard {...props} active={false} collapsed />);
    const label = () => container.querySelector<HTMLElement>('.more-label')!;
    expect(label().style.right).toBe('0px');
    rerender(<ThreadCard {...props} active collapsed={false} />);
    expect(label().style.right).toBe('15px');
  });

  it('says one other reply in the singular', () => {
    const card = renderCard({ inColumn: true, folded: new Set(['c2']) });
    expect(within(card).getByRole('button', { name: '1 other reply' })).toBeInTheDocument();
  });

  it.each([
    ['has its long comments scroll inside themselves', { inColumn: true }, true],
    ['doesn’t on a phone’s sheet', {}, false],
    ['doesn’t as a preview', { inColumn: true, active: false, collapsed: true }, false],
  ])('%s', (_, over, scrolls) => {
    expect(renderCard(over).classList.contains('scrolls-long')).toBe(scrolls);
  });

  it('folds nothing on a phone’s sheet', () => {
    const card = renderCard({ folded: new Set(['c2', 'c3']) });
    expect(shown(card)).toHaveLength(4);
  });
});

describe('the start of its quote, as a phone’s sheet shows it', () => {
  const placed = (state: PlacementState): ShownThread['where'] => ({ kind: 'placed', start: 0, end: 4, state });

  function renderCard(over: Partial<ShownThread> = {}, cutQuote = true) {
    const { container } = render(
      <ThreadCard thread={{ ...thread, ...over }} active readOnly={false} cutQuote={cutQuote} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />,
    );
    return container.querySelector('article')!;
  }

  it('shows above the first comment cut, and whole once tapped until tapped again', () => {
    const card = renderCard();
    const quote = within(card).getByRole('button', { name: 'Spec' });
    expect(quote.compareDocumentPosition(within(card).getByText('Why?')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(quote).toHaveClass('quote', 'cut-quote');
    expect(quote).not.toHaveClass('whole');
    expect(quote).toHaveAttribute('aria-expanded', 'false');

    act(() => quote.click());
    expect(quote).toHaveClass('whole');
    expect(quote).toHaveAttribute('aria-expanded', 'true');
    act(() => quote.click());
    expect(quote).not.toHaveClass('whole');
  });

  it.each([
    ['moved', placed(PlacementState.MOVED)],
    ['placing', { kind: 'placing' } as const],
  ])('shows once, cut, for a passage %s', (_, where) => {
    const card = renderCard({ where });
    const quotes = card.querySelectorAll('.quote');
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toHaveClass('cut-quote');
  });

  it.each([
    ['edited', placed(PlacementState.EDITED)],
    ['rewritten', placed(PlacementState.REWRITTEN)],
    ['detached', { kind: 'detached' } as const],
  ])('isn’t shown for a passage %s, whose note says so', (_, where) => {
    const card = renderCard({ where });
    expect(card.querySelector('.passage-flag')).not.toBeNull();
    expect(card.querySelector('.quote')).toBeNull();
  });

  it('isn’t in a card without it, as a desktop’s column has', () => {
    expect(renderCard({}, false).querySelector('.quote')).toBeNull();
  });

  // jsdom lays nothing out: every range is one line.
  function layOutOneLine() {
    const line = { left: 0, top: -20, right: 100, bottom: 0, width: 100, height: 20 } as DOMRect;
    Range.prototype.getClientRects = () => [line] as unknown as DOMRectList;
    onTestFinished(() => void Reflect.deleteProperty(Range.prototype, 'getClientRects'));
  }

  it('has an open thread’s marker strokes, hidden from assistive technology, and a quote inside a comment none', () => {
    layOutOneLine();
    const card = renderCard({ comments: [{ key: 'c1', author: 'agent', text: '> Could it be five?\n\nYes.', isNew: false }] });
    const layer = card.querySelector('.passage-quote .passage-strokes')!;
    expect(layer).toHaveAttribute('aria-hidden', 'true');
    expect(Array.from(layer.querySelectorAll('svg path'), (p) => p.getAttribute('d'))).toEqual(strokes('7', 0, true));
    const inComment = card.querySelector('.comment-text blockquote')!;
    expect(inComment).toHaveTextContent('Could it be five?');
    expect(inComment.querySelector('svg')).toBeNull();
  });

  it.each([
    ['a phone’s sheet', null, 1],
    ['a desktop’s card', undefined, 0],
  ])('marks a new comment’s quote with strokes in %s only', (_, actionsIn, marked) => {
    layOutOneLine();
    const { container } = render(<Composer quote="Spec" actionsIn={actionsIn} onPost={() => {}} onClose={() => {}} onDiscard={() => {}} />);
    expect(container.querySelectorAll('.passage-strokes > svg')).toHaveLength(marked);
  });
});

describe('the passage note', () => {
  const placed = (state: PlacementState): ShownThread['where'] => ({ kind: 'placed', start: 0, end: 4, state });
  const changed: Partial<ShownThread> = {
    quote: 'The cache is Redis.',
    version: 2n,
    where: placed(PlacementState.REWRITTEN),
    now: { version: 5n, text: 'The cache is Valkey now.' },
  };
  const asked: ShownComment = { key: 'c1', author: 'agent', text: 'Postgres instead?', isNew: false };

  function renderCard(over: Partial<ShownThread>, shown: { active?: boolean; collapsed?: boolean } = { active: true }) {
    const onActivate = vi.fn();
    const onShowInDoc = vi.fn();
    const props = { thread: { ...thread, ...over }, readOnly: false, onActivate, onShowInDoc, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
    const { container, rerender } = render(<ThreadCard {...props} active={!!shown.active} collapsed={shown.collapsed} />);
    const card = container.querySelector('article')!;
    return {
      card,
      onActivate,
      onShowInDoc,
      toggle: () => within(card).getByRole('button', { name: /^(Compare|View original quote)$/ }),
      panel: () => card.querySelector('.passage-compare'),
      show: (s: { active?: boolean; collapsed?: boolean }) => rerender(<ThreadCard {...props} active={!!s.active} collapsed={s.collapsed} />),
    };
  }

  it.each([
    ['edited', { where: placed(PlacementState.EDITED) }, 'not-equal', 'Changed since your comment', 'Compare'],
    ['rewritten', { where: placed(PlacementState.REWRITTEN) }, 'not-equal', 'Changed since your comment', 'Compare'],
    ['detached', { where: { kind: 'detached' } as const }, 'broken-link', 'Text removed since your comment', 'View original quote'],
    ['an edited thread the agent opened', { where: placed(PlacementState.EDITED), comments: [asked] }, 'not-equal', 'Changed since the agent’s comment', 'Compare'],
    ['a detached thread the agent opened', { where: { kind: 'detached' } as const, comments: [asked] }, 'broken-link', 'Text removed since the agent’s comment', 'View original quote'],
    [
      'an edited thread a guest started',
      { where: placed(PlacementState.EDITED), comments: [{ key: 'c1', author: 'guest' as const, guestName: 'Ana', text: 'Postgres instead?', isNew: false }] },
      'not-equal',
      'Changed since the first comment',
      'Compare',
    ],
    ['an edited render problem', { kind: 'render_problem' as const, where: placed(PlacementState.EDITED) }, 'not-equal', 'Changed since it was reported', 'Compare'],
    [
      'a detached render problem',
      { kind: 'render_problem' as const, where: { kind: 'detached' } as const },
      'broken-link',
      'Text removed since it was reported',
      'View original quote',
    ],
  ])('for %s is one line, its icon, words and toggle, closed, and no quote', (_, over, icon, words, label) => {
    const { card, toggle, panel } = renderCard(over);
    const flag = card.querySelector('.passage-flag')!;
    expect(flag.querySelector(`svg.icon.${icon}`)).not.toBeNull();
    expect(flag).toHaveTextContent(new RegExp(`^${words}${label}$`));
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).toBeNull();
    expect(card.querySelector('.quote')).toBeNull();
  });

  it('says a placement this app doesn’t know takes a newer app, never showing it as unchanged', () => {
    const { card } = renderCard({ where: placed(99 as PlacementState) });
    expect(card.querySelector('.passage-flag')).toHaveTextContent(/^Placed in a way only a newer app shows: reload the page$/);
  });

  it('says whose comment by the name the review has for the agent, on a thread it opened', () => {
    const props = { thread: { ...thread, where: placed(PlacementState.EDITED), comments: [asked] }, active: true, readOnly: false, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
    const { container } = render(<ThreadCard {...props} />, { wrapper: ({ children }) => <AgentNameContext.Provider value="Claude">{children}</AgentNameContext.Provider> });
    expect(container.querySelector('.passage-flag-text')).toHaveTextContent(/^Changed since Claude’s comment$/);
  });

  it.each([
    ['unchanged', PlacementState.UNCHANGED],
    ['moved', PlacementState.MOVED],
  ])('isn’t there for a passage %s', (_, state) => {
    const { card } = renderCard({ where: placed(state) });
    expect(card.querySelector('.passage-note, .quote')).toBeNull();
  });

  it('keeps a new comment’s note on a version since changed, with what was selected', () => {
    const { card } = renderCard({ where: { kind: 'placing' }, draft: 'comment' });
    expect(card.querySelector('.passage-note')).toHaveTextContent('The doc changed since you selected this; it is placed once sent. You selected:Spec');
    expect(card.querySelector('.passage-flag')).toBeNull();
  });

  it('opens Then, with the words gone struck, and Now, with the new ones tinted, each whole, and closes again', () => {
    const { toggle, panel } = renderCard(changed);
    act(() => toggle().click());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    const labels = [...panel()!.querySelectorAll('.compare-label')].map((l) => l.textContent);
    expect(labels).toEqual(['Then · v2', 'Now · v5']);
    const [then, now] = panel()!.querySelectorAll('.compare-text');
    expect(then).toHaveTextContent('The cache is Redis.');
    expect([...then.querySelectorAll('del')].map((d) => d.textContent)).toEqual(['Redis']);
    expect(then.querySelector('ins')).toBeNull();
    expect(now).toHaveTextContent('The cache is Valkey now.');
    expect([...now.querySelectorAll('ins')].map((d) => d.textContent)).toEqual(['Valkey now']);
    expect(now.querySelector('del')).toBeNull();

    act(() => toggle().click());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).toBeNull();
  });

  it('shows a detached thread’s Then alone, with nothing struck', () => {
    const { toggle, panel } = renderCard({ ...changed, where: { kind: 'detached' }, now: undefined });
    act(() => toggle().click());
    expect([...panel()!.querySelectorAll('.compare-label')].map((l) => l.textContent)).toEqual(['Then · v2']);
    expect(panel()!.querySelector('.compare-text')).toHaveTextContent('The cache is Redis.');
    expect(panel()!.querySelector('del, ins')).toBeNull();
  });

  it.each([
    ['a changed passage', changed],
    ['a detached thread with the point where its passage was', { ...changed, where: { kind: 'detached', at: 12 } as const, now: undefined }],
  ])('ends the panel with Show in doc for %s, which asks for the thread in the doc without opening the card again', (_, over) => {
    const { toggle, panel, onShowInDoc, onActivate } = renderCard(over);
    act(() => toggle().click());
    const button = within(panel() as HTMLElement).getByRole('button', { name: 'Show in doc' });
    expect(panel()!.lastElementChild).toBe(button);
    expect(button.querySelector('svg.icon.not-equal')).not.toBeNull();
    act(() => button.click());
    expect(onShowInDoc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: thread.key }));
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('has no Show in doc for a detached thread with no point', () => {
    const { toggle, panel } = renderCard({ ...changed, where: { kind: 'detached' }, now: undefined });
    act(() => toggle().click());
    expect(panel()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Show in doc' })).not.toBeInTheDocument();
  });

  it('in a preview opens the thread with the panel open, and starts closed each time it is a preview or opens', () => {
    const { toggle, panel, onActivate, show } = renderCard(changed, { collapsed: true });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    act(() => toggle().click());
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(panel()).toBeNull();
    show({ active: true });
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(panel()).not.toBeNull();

    show({ collapsed: true });
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(panel()).toBeNull();
    show({ active: true });
    expect(panel()).toBeNull();
  });
});

describe('a comment added to the open card', () => {
  const why = thread.comments[0];
  const more = (author: Author, key = 'c2'): ShownComment => ({ key, author, text: 'More', isNew: false });
  type Props = ComponentProps<typeof ThreadCard>;
  // The box the card scrolls in, as high as the window, and where it is asked to scroll to.
  let box: HTMLElement;
  let scrollTo: Mock<() => void>;
  const scrollEnds = () => act(() => void box.dispatchEvent(new Event('scrollend')));

  // Lays out, in a window 768 tall, the card and the comment c2 or s2 added to it.
  function layout(card: [top: number, height: number], added: [top: number, height: number]) {
    box = document.createElement('section');
    scrollTo = vi.fn();
    box.scrollTo = scrollTo;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === box) return new DOMRect(0, 0, 400, 768);
      if (this.matches('article')) return new DOMRect(0, card[0], 300, card[1]);
      if (this.matches('li') && this.querySelector('[data-comment="c2"], [data-comment="s2"]')) return new DOMRect(0, added[0], 300, added[1]);
      return new DOMRect();
    });
  }

  // The card with one comment; then shows it with these comments.
  function renderCard(over: Partial<Props> = {}) {
    const props: Props = { thread, active: true, readOnly: false, follows: true, scroller: { current: box }, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {}, ...over };
    const { container, rerender } = render(<ThreadCard {...props} />);
    const then = (comments: ShownComment[], more: Partial<Props> = {}) => rerender(<ThreadCard {...props} {...more} thread={{ ...thread, comments }} />);
    return { card: container.querySelector('article')!, then };
  }

  it.each([
    ['the owner’s reply', 'owner'],
    ['an agent reply', 'agent'],
  ] as const)('scrolls just enough to show %s and the reply box when they end below the window', (_, author) => {
    layout([500, 400], [780, 60]);
    const { then } = renderCard();
    then([why, more(author)]);
    expect(scrollTo.mock.calls).toEqual([[{ top: 900 - 768, behavior: 'smooth' }]]);
  });

  it('shows the top of a comment too tall to show with the reply box', () => {
    layout([500, 1200], [700, 900]);
    renderCard().then([why, more('agent')]);
    expect(scrollTo.mock.calls).toEqual([[{ top: 700, behavior: 'smooth' }]]);
  });

  it('scrolls once for the owner’s reply, not again when it’s confirmed under the instance’s key', () => {
    layout([500, 400], [780, 60]);
    const { then } = renderCard();
    then([why, { ...more('owner', 's2'), delivery: 'sending' }]);
    then([why, { ...more('owner'), delivery: 'waiting' }]);
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['when it’s already in view', [100, 300], {}],
    ['when the card is out of sight', [800, 400], {}],
    ['in a card that isn’t active', [500, 400], { active: false, collapsed: true }],
  ] as const)('scrolls nothing %s', (_, card, over) => {
    layout([...card], [300, 50]);
    renderCard(over).then([why, more('agent')]);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('finds the comment added past the divider for the other replies', () => {
    layout([500, 400], [780, 60]);
    const shown = [why, more('agent', 'ca'), more('agent', 'cb'), more('owner', 'cd')];
    const { then } = renderCard({ thread: { ...thread, comments: shown }, inColumn: true, folded: new Set(['ca', 'cb']) });
    then([...shown, more('agent')]);
    expect(scrollTo.mock.calls).toEqual([[{ top: 900 - 768, behavior: 'smooth' }]]);
  });

  it('plays the glow of the new comments that glow again once the scroll ends', () => {
    layout([500, 400], [780, 60]);
    const glowAgain = vi.fn();
    const { then } = renderCard({ glowAgain });
    then([why, more('agent'), more('agent', 'c3')], { glows: new Map([['c3', 1]]) });
    expect(glowAgain).not.toHaveBeenCalled();
    scrollEnds();
    expect(glowAgain.mock.calls).toEqual([[['c3']]]);

    then([why, more('agent'), more('agent', 'c3'), more('owner', 'c4')]);
    scrollEnds();
    expect(glowAgain).toHaveBeenCalledTimes(1);
  });

  it('plays a comment’s glow again from the start when another is set on it', () => {
    const { card, then } = renderCard();
    then([why], { glows: new Map([['c1', 1]]) });
    const li = card.querySelector('.comments > li')!;
    const classes = new MutationObserver(() => {});
    classes.observe(li, { attributeFilter: ['class'] });
    then([why], { glows: new Map([['c1', 1]]) });
    expect(classes.takeRecords()).toEqual([]);
    then([why], { glows: new Map([['c1', 2]]) });
    expect(classes.takeRecords().length).toBeGreaterThanOrEqual(2);
    expect(li).toHaveClass('glow');
  });
});

describe('quoting a comment in the reply', () => {
  // Shown texts: "So every instance sees the same count." at 0, the quote "Why Redis?" at 42, "We noted that
  // cost." at 54.
  const agentSays = 'So every instance sees the same count.\n\n> Why Redis?\n\nWe noted that cost.';
  const quotable: ShownThread = {
    ...thread,
    comments: [
      { key: 'c1', author: 'owner', text: 'Why?', isNew: false },
      { key: 'c2', author: 'agent', text: agentSays, isNew: false },
    ],
  };

  // jsdom lays nothing out, and has no Range.getBoundingClientRect.
  beforeAll(() => {
    Range.prototype.getBoundingClientRect = () => new DOMRect(10, 40, 50, 16);
  });
  afterAll(() => {
    delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  });
  afterEach(() => document.getSelection()!.removeAllRanges());

  // A collapsed card is one in the column, which collapses while it isn't active.
  function renderCard(
    over: { thread?: ShownThread; active?: boolean; collapsed?: boolean; readOnly?: boolean; onReply?: (t: ShownThread, text: string) => Promise<void>; links?: CommentLinks } = {},
  ) {
    const onReply = vi.fn(over.onReply ?? (() => Promise.resolve()));
    const onActivate = vi.fn();
    const onReplyBox = vi.fn();
    const props = { thread: over.thread ?? quotable, readOnly: over.readOnly ?? false, onActivate, onReplyBox, onReply, onResolve: () => {}, onReopen: () => {}, links: over.links };
    const { container, rerender } = render(<ThreadCard {...props} active={over.active ?? true} collapsed={over.collapsed} />);
    const setActive = (active: boolean) => rerender(<ThreadCard {...props} active={active} collapsed={over.collapsed && !active} />);
    return { container, onReply, onActivate, onReplyBox, setActive };
  }

  // The text node of the piece of comment that starts at offset.
  const piece = (comment: string, offset: number) => document.querySelector(`[data-comment="${comment}"] [data-offset="${offset}"]`)!.firstChild!;

  // Selects from one point to another, and waits for the selectionchange jsdom fires later.
  async function select(from: [Node, number], to: [Node, number]) {
    const changed = new Promise((r) => document.addEventListener('selectionchange', r, { once: true }));
    await act(async () => {
      const range = document.createRange();
      range.setStart(...from);
      range.setEnd(...to);
      const s = document.getSelection()!;
      s.removeAllRanges();
      s.addRange(range);
      await changed;
    });
  }

  const selectIn = (comment: string, offset: number, from: number, to: number) => select([piece(comment, offset), from], [piece(comment, offset), to]);
  const quoteButton = () => screen.queryByRole('button', { name: 'Quote' });
  const field = (name: string) => screen.getByRole('textbox', { name });
  const quotesInBox = () => [...document.querySelectorAll('.reply-box blockquote')].map((q) => q.textContent);

  it('shows a Quote button, like the Comment button, under a selection in one comment, until the selection is cleared', async () => {
    renderCard();
    await selectIn('c2', 0, 3, 17);
    const button = quoteButton()!;
    expect(button).toHaveClass('comment');
    // Under the selection's rect (top 40, height 16), the card being at 0, 0.
    expect(button.style.top).toBe('60px');
    expect(button.style.left).toBe('10px');
    // Pressing it takes neither the focus nor the selection.
    expect([fireEvent.mouseDown(button), fireEvent.pointerDown(button)]).toEqual([false, false]);

    const cleared = new Promise((r) => document.addEventListener('selectionchange', r, { once: true }));
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      await cleared;
    });
    expect(quoteButton()).toBeNull();
  });

  it('clears a selection in a comment on Escape, taking it from the rest of the page, unless the card is hidden', async () => {
    const { container } = renderCard();
    const escape = () => fireEvent.keyDown(window, { key: 'Escape' });
    await selectIn('c2', 0, 3, 17);
    container.hidden = true;
    expect(escape()).toBe(true);
    expect(document.getSelection()!.isCollapsed).toBe(false);

    container.hidden = false;
    expect(escape()).toBe(false);
    expect(document.getSelection()!.isCollapsed).toBe(true);
    expect(quoteButton()).toBeNull();
    // Without a selection, Escape is the page's.
    expect(escape()).toBe(true);
  });

  it.each([
    ['spans two comments', {}, () => select([piece('c1', 0), 1], [piece('c2', 0), 5])],
    ['is outside comment text', {}, () => select([screen.getAllByText('Agent')[0].firstChild!, 0], [piece('c2', 0), 5])],
    ['is in a resolved thread', { thread: { ...quotable, resolved: { by: 'agent' as const } } }, () => selectIn('c2', 0, 3, 17)],
    ['is in an ended review', { readOnly: true }, () => selectIn('c2', 0, 3, 17)],
    [
      'covers only the space between two paragraphs',
      { thread: { ...quotable, comments: [{ key: 'c3', author: 'agent' as const, text: 'a\n\nb', isNew: false }] } },
      () => select([piece('c3', 0), 1], [piece('c3', 3), 0]),
    ],
  ])('shows no Quote button for a selection that %s', async (_, over, doSelect) => {
    renderCard(over);
    await doSelect();
    expect(quoteButton()).toBeNull();
  });

  it('puts the selection in the reply box as a quote, focusing the text under it, and sends it as markdown', async () => {
    const { onReply, onReplyBox } = renderCard();
    typeInBox(field('Reply'), 'Two things.');
    await selectIn('c2', 0, 3, 17);
    onReplyBox.mockClear();
    act(() => quoteButton()!.click());

    expect(onReplyBox).toHaveBeenCalledTimes(1);
    expect(quotesInBox()).toEqual(['every instance']);
    expect(field('Reply')).toHaveAttribute('aria-placeholder', 'Reply…');
    const under = field('Reply under quote 1');
    expect(under).toHaveAttribute('aria-placeholder', 'Answer this part…');
    expect(under).toHaveFocus();

    typeInBox(under, 'Even replicas?');
    fireEvent.keyDown(under, { key: 'Enter', ctrlKey: true });
    expect(onReply.mock.calls.map((c) => c[1])).toEqual(['Two things.\n\n> every instance\n\nEven replicas?']);
    expect(quotesInBox()).toEqual([]);
    expect(boxMarkdown(field('Reply'))).toBe('');
  });

  it('keeps the focus in the box it empties once sent', () => {
    renderCard();
    const reply = field('Reply');
    typeInBox(reply, 'Thanks.');
    act(() => reply.focus());
    fireEvent.keyDown(reply, { key: 'Enter', ctrlKey: true });
    expect(field('Reply')).toBe(reply);
    expect(reply).toHaveFocus();
    expect(boxMarkdown(reply)).toBe('');
  });

  it('opens the reply box of a card that wasn’t active, and focuses the text under the quote', async () => {
    const { onActivate, setActive } = renderCard({ active: false });
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    expect(onActivate).toHaveBeenCalled();
    setActive(true);
    expect(quotesInBox()).toEqual(['every instance']);
    expect(field('Reply under quote 1')).toHaveFocus();
  });

  describe('in a collapsed card', () => {
    // The agent's comment last, behind one the card hides.
    const longer: ShownThread = { ...quotable, comments: [quotable.comments[0], { key: 'c5', author: 'owner', text: 'Really?', isNew: false }, quotable.comments[1]] };

    it('opens its reply box with the quote of the text it shows', async () => {
      const { onActivate, setActive } = renderCard({ thread: longer, active: false, collapsed: true });
      expect(screen.getByText('1 more reply')).toBeInTheDocument();
      await selectIn('c2', 0, 3, 17);
      act(() => quoteButton()!.click());
      expect(onActivate).toHaveBeenCalled();
      setActive(true);
      expect(quotesInBox()).toEqual(['every instance']);
      expect(field('Reply under quote 1')).toHaveFocus();
    });

    it('moves the Quote button with the selection when the card opens, as the comment moves down', async () => {
      const observing = new Set<() => void>();
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: () => void) {}
          observe() {
            observing.add(this.callback);
          }
          disconnect() {
            observing.delete(this.callback);
          }
        },
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const { setActive } = renderCard({ thread: longer, active: false, collapsed: true });
      await selectIn('c2', 0, 3, 17);
      expect(quoteButton()!.style.top).toBe('60px');
      vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 100, 50, 16));
      setActive(true);
      act(() => observing.forEach((r) => r()));
      expect(quoteButton()!.style.top).toBe('120px');
    });
  });

  // The caret after "Before ", in the box's document.
  function writeWithCaret(reply: HTMLElement) {
    typeInBox(reply, 'Before after');
    act(() => reply.focus());
    putCaret(reply, 8);
  }

  it('puts the quote at the caret the box last had, splitting its text', async () => {
    renderCard();
    writeWithCaret(field('Reply'));
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    expect(boxMarkdown(field('Reply'))).toBe('Before');
    expect(boxMarkdown(field('Reply under quote 1'))).toBe('after');
  });

  it('splits the text at the caret where the box shows an empty line its markdown doesn’t keep', async () => {
    renderCard();
    const reply = field('Reply');
    typeInBox(reply, 'a\n\nbcdef');
    act(() => reply.focus());
    // An empty paragraph after "a", then the caret after "bc".
    putCaret(reply, 2);
    fireEvent.keyDown(reply, { key: 'Enter' });
    putCaret(reply, 8);
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    expect(boxMarkdown(field('Reply'))).toBe('a\n\nbc');
    expect(boxMarkdown(field('Reply under quote 1'))).toBe('def');
  });

  it('leaves out of undo what the box puts in its editors: a split, a join and a send', async () => {
    renderCard();
    const undo = () => fireEvent.keyDown(field('Reply'), { key: 'z', ctrlKey: true });
    writeWithCaret(field('Reply'));
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    undo();
    expect(boxMarkdown(field('Reply'))).toBe('Before');

    act(() => screen.getByRole('button', { name: 'Remove quote' }).click());
    undo();
    expect(boxMarkdown(field('Reply'))).toBe('Before\n\nafter');

    fireEvent.keyDown(field('Reply'), { key: 'Enter', ctrlKey: true });
    undo();
    expect(boxMarkdown(field('Reply'))).toBe('');
  });

  it('splits after a list the caret is in, not inside it, and joins what it split once the quote is removed', async () => {
    renderCard();
    const reply = field('Reply');
    typeInBox(reply, '- one\n- two\n\nThen');
    act(() => reply.focus());
    // In "one".
    putCaret(reply, 4);
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    expect(boxMarkdown(field('Reply'))).toBe('- one\n- two');
    expect(field('Reply').querySelectorAll('li')).toHaveLength(2);
    expect(boxMarkdown(field('Reply under quote 1'))).toBe('Then');

    act(() => screen.getByRole('button', { name: 'Remove quote' }).click());
    expect(boxMarkdown(field('Reply'))).toBe('- one\n- two\n\nThen');
    expect(field('Reply')).toHaveFocus();
  });

  it('forgets the caret once the card closes, putting the next quote at the end', async () => {
    const { setActive } = renderCard();
    writeWithCaret(field('Reply'));
    setActive(false);
    setActive(true);
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    expect(boxMarkdown(field('Reply'))).toBe('Before after');
  });

  it('quotes the shown words of the comment’s quote block, not its > marks', async () => {
    renderCard();
    await select([piece('c2', 0), 23], [piece('c2', 42), 3]);
    act(() => quoteButton()!.click());
    expect(quotesInBox()).toEqual(['the same count.\nWhy']);
  });

  // Shown texts: "Use " at 0, "Redis" at 6, " for " at 13, "counts" at 19, ", then." at 26.
  const marked: ShownThread = { ...thread, comments: [{ key: 'c3', author: 'agent', text: 'Use **Redis** for `counts`, then.', isNew: false }] };

  it('quotes a selection across emphasis and code as the text shown', async () => {
    renderCard({ thread: marked });
    await select([piece('c3', 0), 1], [piece('c3', 19), 6]);
    act(() => quoteButton()!.click());
    expect(quotesInBox()).toEqual(['se Redis for counts']);
  });

  // Shown texts: "See " at 0, "thread 15" at 5, " now." at 31; the link is followed.
  const referring: ShownThread = { ...thread, comments: [{ key: 'c3', author: 'agent', text: 'See [thread 15](shit:thread/15) now.', isNew: false }] };
  const toThread15: CommentLinks = { docPath: 'spec.md', onLink: () => {}, target: () => ({ thread: 15n }), passage: () => undefined, onRef: vi.fn(), onMissing: () => {}, onPlace: () => {} };

  it('quotes a selection inside a link to a thread as the text shown', async () => {
    renderCard({ thread: referring, links: toThread15 });
    expect(piece('c3', 5).parentElement!.closest('a')).toHaveAttribute('href', '?thread=15');
    await select([piece('c3', 5), 0], [piece('c3', 31), 4]);
    act(() => quoteButton()!.click());
    expect(quotesInBox()).toEqual(['thread 15 now']);
  });

  it('extends a quote with a selection overlapping it, focusing the end of the text under it', async () => {
    renderCard();
    await selectIn('c2', 0, 3, 8);
    act(() => quoteButton()!.click());
    typeInBox(field('Reply under quote 1'), 'Yes.');
    // An empty line, which its markdown doesn't keep.
    fireEvent.keyDown(field('Reply under quote 1'), { key: 'Enter' });
    act(() => field('Reply').focus());
    await selectIn('c2', 0, 6, 17);
    act(() => quoteButton()!.click());
    expect(quotesInBox()).toEqual(['every instance']);
    expect(boxMarkdown(field('Reply under quote 1'))).toBe('Yes.');
    expect(field('Reply under quote 1')).toHaveFocus();
    expect(caretAtEnd(field('Reply under quote 1'))).toBe(true);
  });

  describe('tapping a sentence', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      delete (document as Partial<Document>).caretPositionFromPoint;
    });

    const pointer = (coarse: boolean) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: coarse && q === '(pointer: coarse)' }));

    // Taps target where the caret is at, as jsdom lays nothing out to find it from the tap's point.
    function tap(target: Element, at: [Node, number]) {
      document.caretPositionFromPoint = () => ({ offsetNode: at[0], offset: at[1] }) as CaretPosition;
      fireEvent.pointerDown(target);
      fireEvent.click(target, { clientX: 1, clientY: 1 });
    }

    const selectedText = () => document.getSelection()!.toString();

    it('on a touch screen, selects the sentence under the tap, ready to quote, and activates the card', async () => {
      pointer(true);
      const { onActivate } = renderCard();
      const changed = new Promise((r) => document.addEventListener('selectionchange', r, { once: true }));
      await act(async () => {
        tap(piece('c2', 54).parentElement!, [piece('c2', 54), 6]);
        await changed;
      });
      expect(onActivate).toHaveBeenCalled();
      expect(selectedText()).toBe('We noted that cost.');
      act(() => quoteButton()!.click());
      expect(quotesInBox()).toEqual(['We noted that cost.']);
    });

    it.each([
      ['with a fine pointer', false, {}, () => {}, () => piece('c2', 0).parentElement!],
      ['outside comment text', true, {}, () => {}, () => screen.getAllByText('Agent')[0]],
      ['that ends a selection', true, {}, () => selectIn('c1', 0, 0, 3), () => piece('c2', 0).parentElement!],
      ['in a resolved thread', true, { thread: { ...quotable, resolved: { by: 'agent' as const } } }, () => {}, () => piece('c2', 0).parentElement!],
      ['in an ended review', true, { readOnly: true }, () => {}, () => piece('c2', 0).parentElement!],
    ])('selects nothing on a tap %s', async (_, coarse, over, before, target) => {
      pointer(coarse);
      const { onActivate } = renderCard(over);
      await before();
      const was = selectedText();
      tap(target(), [piece('c2', 0), 5]);
      expect(selectedText()).toBe(was);
      expect(onActivate).toHaveBeenCalled();
    });

    it('leaves a tap on a link to a thread to the link, selecting nothing', () => {
      pointer(true);
      const { onActivate } = renderCard({ thread: referring, links: toThread15, active: false });
      tap(piece('c3', 5).parentElement!, [piece('c3', 5), 3]);
      expect(selectedText()).toBe('');
      expect(onActivate).not.toHaveBeenCalled();
      expect(toThread15.onRef).toHaveBeenCalledWith({ thread: 15n });
    });

    it('focuses the text under a quote in the reply box tapped, selecting nothing', async () => {
      pointer(true);
      renderCard();
      await selectIn('c2', 0, 3, 17);
      act(() => quoteButton()!.click());
      act(() => field('Reply').focus());
      act(() => tap(document.querySelector('.reply-box blockquote')!, [piece('c2', 0), 5]));
      expect(field('Reply under quote 1')).toHaveFocus();
      expect(selectedText()).toBe('');
    });
  });

  it('removes a quote with its ×, joining the text around it', async () => {
    renderCard();
    typeInBox(field('Reply'), 'Above');
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    typeInBox(field('Reply under quote 1'), 'Below');
    act(() => screen.getByRole('button', { name: 'Remove quote' }).click());
    expect(quotesInBox()).toEqual([]);
    expect(boxMarkdown(field('Reply'))).toBe('Above\n\nBelow');
  });

  it('focuses the text under a quote clicked', async () => {
    renderCard();
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    act(() => field('Reply').focus());
    act(() => (document.querySelector('.reply-box blockquote') as HTMLElement).click());
    expect(field('Reply under quote 1')).toHaveFocus();
  });

  it('enables Reply only once some text is written besides quotes', async () => {
    renderCard();
    await selectIn('c2', 0, 3, 17);
    act(() => quoteButton()!.click());
    const send = within(document.querySelector('form')!).getByRole('button', { name: 'Reply' });
    expect(send).toBeDisabled();
    typeInBox(field('Reply under quote 1'), 'Why?');
    expect(send).toBeEnabled();
  });

  it('puts back the quotes and text of a reply that wasn’t kept, unless a new one was started', async () => {
    const rejections: (() => void)[] = [];
    renderCard({ onReply: () => new Promise((_, reject) => rejections.push(() => reject(new Error('not kept')))) });
    const quoteAndSend = async (text: string) => {
      await selectIn('c2', 0, 3, 17);
      act(() => quoteButton()!.click());
      typeInBox(field('Reply under quote 1'), text);
      fireEvent.keyDown(field('Reply under quote 1'), { key: 'Enter', ctrlKey: true });
    };

    await quoteAndSend('First');
    await act(async () => rejections[0]());
    expect(quotesInBox()).toEqual(['every instance']);
    expect(boxMarkdown(field('Reply under quote 1'))).toBe('First');
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent');

    fireEvent.keyDown(field('Reply under quote 1'), { key: 'Enter', ctrlKey: true });
    const anew = field('Reply');
    typeInBox(anew, 'Started anew');
    await act(async () => rejections[1]());
    expect(quotesInBox()).toEqual([]);
    expect(boxMarkdown(field('Reply'))).toBe('Started anew');
    // The editor being typed in stays, not started anew.
    expect(field('Reply')).toBe(anew);
  });
});

describe('a sheet and the on-screen keyboard', () => {
  // A window 800 tall, the browser showing all of it until a keyboard opens. The sheet is 300 tall,
  // from 150 once lifted, its field from 500 to 560 and the field's form, with its button, to 610.
  function open() {
    // Put back for the next test, whatever this one sets it to.
    const height = window.innerHeight;
    onTestFinished(() => void Object.defineProperty(window, 'innerHeight', { value: height, configurable: true }));
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height: 800, scale: 1 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    onTestFinished(() => void delete (window as { visualViewport?: unknown }).visualViewport);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.sheet')) return new DOMRect(0, 150, 400, 300);
      if (this.matches('textarea')) return new DOMRect(0, 500, 400, 60);
      if (this.matches('form')) return new DOMRect(0, 500, 400, 110);
      return new DOMRect();
    });
    const onHeight = vi.fn<(height: number | undefined) => void>();
    render(
      <Sheet label="Thread" onClose={() => {}} onHeight={onHeight}>
        <form>
          <textarea aria-label="Reply" />
          <button type="submit">Reply</button>
        </form>
      </Sheet>,
    );
    const sheet = screen.getByRole('dialog');
    sheet.scrollTo = vi.fn() as typeof sheet.scrollTo;
    const show = (offsetTop: number, height: number, scale = 1, event = 'resize') =>
      act(() => {
        Object.assign(vv, { offsetTop, height, scale });
        vv.dispatchEvent(new Event(event));
      });
    const place = () => [sheet.style.getPropertyValue('--sheet-lift'), sheet.style.getPropertyValue('--sheet-room')];
    return { sheet, show, place, covers: () => onHeight.mock.lastCall?.[0] };
  }

  it('sits above the keyboard, no taller than what shows above it, and back at the bottom once it closes', () => {
    const { sheet, show, place, covers } = open();
    expect(place()).toEqual(['', '']);
    expect(covers()).toBe(300);

    show(0, 450);
    expect(place()).toEqual(['350px', '450px']);
    expect(covers()).toBe(300 + 350);
    show(100, 450, 1, 'scroll');
    expect(place()).toEqual(['250px', '450px']);

    show(0, 800);
    expect(place()).toEqual(['', '']);
    expect(covers()).toBe(300);
    expect(sheet.scrollTo).not.toHaveBeenCalled();
  });

  it('stays put for a pinch zoom', () => {
    const { show, place } = open();
    show(100, 400, 2);
    expect(place()).toEqual(['', '']);
  });

  it("stays put while the browser's toolbars hide or show", () => {
    const { show, place } = open();
    show(0, 800 - 120);
    expect(place()).toEqual(['', '']);
  });

  it('scrolls the field being typed in and its send button back into view once lifted', () => {
    const { sheet, show } = open();
    screen.getByRole('textbox', { name: 'Reply' }).focus();
    show(0, 450);
    expect(sheet.scrollTo).toHaveBeenCalledWith({ top: 610 - 450, behavior: 'smooth' });
  });

  // Chrome on Android with interactive-widget=resizes-content: the window is as tall as what shows.
  it('leaves the sheet to a browser that shrinks the window for the keyboard, and still shows the send button', () => {
    const { sheet, show, place, covers } = open();
    screen.getByRole('textbox', { name: 'Reply' }).focus();
    Object.defineProperty(window, 'innerHeight', { value: 450, configurable: true });
    show(0, 450);
    expect(place()).toEqual(['', '']);
    expect(covers()).toBe(300);
    expect(sheet.scrollTo).toHaveBeenCalledWith({ top: 610 - 450, behavior: 'smooth' });
  });

  it('lets go of the sheet when the window shrinks after what the browser shows did', () => {
    const { show, place } = open();
    show(0, 450);
    expect(place()).toEqual(['350px', '450px']);
    Object.defineProperty(window, 'innerHeight', { value: 450, configurable: true });
    act(() => void window.dispatchEvent(new Event('resize')));
    expect(place()).toEqual(['', '']);
  });
});

describe('a sheet that minimizes', () => {
  // A sheet 300 tall, 60 once minimized to its header, and 800, the window's height, at full screen.
  function open(minimizable = true) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (!this.matches('.sheet')) return new DOMRect();
      if (this.matches('.full')) return new DOMRect(0, 0, 400, 800);
      return this.matches('.minimized') ? new DOMRect(0, 740, 400, 60) : new DOMRect(0, 500, 400, 300);
    });
    const onClose = vi.fn();
    function Minimizable({ start }: { start?: SheetStart }) {
      const [minimized, setMinimized] = useState(false);
      const [full, setFull] = useState(false);
      return (
        <Sheet
          label="Thread"
          onClose={onClose}
          minimized={minimized}
          onMinimize={minimizable ? setMinimized : undefined}
          full={full}
          onFull={setFull}
          start={start}
        >
          <textarea aria-label="Reply" />
        </Sheet>
      );
    }
    const { rerender } = render(<Minimizable />);
    const sheet = screen.getByRole('dialog');
    const header = sheet.querySelector('header')!;
    // A finger on the header at each [y, ms after it went down] in turn.
    const drag = (...at: [number, number][]) =>
      at.forEach(([y, ms], i) => {
        const e = new PointerEvent(i === 0 ? 'pointerdown' : 'pointermove', { clientY: y, bubbles: true });
        // React takes a time of 0 for none.
        Object.defineProperty(e, 'timeStamp', { value: 1000 + ms });
        fireEvent(header, e);
      });
    const letGo = () => fireEvent.pointerUp(header);
    const slide = (...at: [number, number][]) => {
      drag(...at);
      letGo();
    };
    const press = (el: HTMLElement) => {
      fireEvent.pointerDown(el);
      fireEvent.pointerUp(el);
      fireEvent.click(el, { detail: 1 });
    };
    const minimized = () => sheet.classList.contains('minimized');
    const full = () => sheet.classList.contains('full');
    const tap = () => press(within(header).getByRole('heading'));
    const button = (name: string) => press(within(header).getByRole('button', { name }));
    const startAt = (start: SheetStart) => rerender(<Minimizable start={start} />);
    return { sheet, header, drag, letGo, slide, minimized, full, tap, button, onClose, startAt, reply: () => screen.getByRole('textbox', { name: 'Reply', hidden: true }) };
  }

  it('starts where it is asked to once laid out open: at once when expanded from minimized, and once per ask', () => {
    const { sheet, button, tap, startAt } = open();
    const scrollTo = vi.fn();
    sheet.scrollTo = scrollTo;
    // Below the open sheet's bottom, at 800: brought up the least that shows it.
    const below = (): SheetStart => ({ at: () => ({ top: 900, bottom: 960 }) });

    button('Minimize');
    const start = below();
    startAt(start);
    expect(scrollTo).not.toHaveBeenCalled();
    tap();
    expect(scrollTo.mock.calls).toEqual([[{ top: 160, behavior: 'instant' }]]);
    // The same ask isn't applied again.
    button('Minimize');
    tap();
    expect(scrollTo).toHaveBeenCalledTimes(1);

    startAt(below());
    expect(scrollTo.mock.calls).toEqual([[{ top: 160, behavior: 'instant' }], [{ top: 160, behavior: 'smooth' }]]);
  });

  it('follows the finger down, and springs back when let go short of a third of its height', () => {
    const { sheet, drag, letGo, minimized } = open();
    drag([500, 0], [550, 100], [590, 200]);
    expect(sheet.style.transform).toBe('translateY(90px)');
    letGo();
    expect(minimized()).toBe(false);
    expect(sheet.style.transform).toBe('');
    expect(sheet).toHaveClass('settling');
  });

  it('goes to full screen slid up past a third of its height, or on a flick up, its content coming up with the finger, and springs back short of it', () => {
    const { sheet, drag, letGo, slide, full, button } = open();
    // Laid out at full screen, it's drawn 500 lower, the difference in height, so it rises from where it was.
    drag([500, 0], [490, 100], [480, 200]);
    expect(full()).toBe(true);
    expect(sheet.style.transform).toBe('translateY(480px)');
    letGo();
    expect(full()).toBe(false);
    expect(sheet.style.transform).toBe('');

    slide([500, 0], [450, 200], [390, 400]);
    expect(full()).toBe(true);
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toHaveAttribute('aria-expanded', 'true');
    // No higher than where it sits at full screen.
    drag([10, 0], [-100, 100]);
    expect(sheet.style.transform).toBe('translateY(0px)');
    letGo();
    expect(full()).toBe(true);

    button('Exit full screen');
    slide([500, 0], [480, 10]);
    expect(full()).toBe(true);
  });

  it('goes a step down per slide from full screen, past a third of its height or on a flick: to open, then minimized, then closed', () => {
    const { slide, full, minimized, button, onClose } = open();
    button('Full screen');
    // A third of the window's 800 is about 267.
    slide([10, 0], [100, 300], [190, 600]);
    expect(full()).toBe(true);
    slide([10, 0], [150, 400], [290, 800]);
    expect([full(), minimized()]).toEqual([false, false]);
    button('Full screen');
    slide([10, 0], [30, 10]);
    expect([full(), minimized()]).toEqual([false, false]);
    slide([500, 0], [520, 10]);
    expect(minimized()).toBe(true);
    // Slid up, it comes back a step, open.
    slide([760, 0], [740, 100], [600, 200]);
    expect([full(), minimized()]).toEqual([false, false]);
    slide([500, 0], [520, 10]);
    slide([760, 0], [780, 10]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('goes to full screen and back with its expand button, which shows only while it isn’t minimized, and from full screen its grabber takes it to open', () => {
    const { sheet, header, full, minimized, button, tap } = open();
    button('Full screen');
    expect(full()).toBe(true);
    button('Exit full screen');
    expect(full()).toBe(false);
    expect(screen.getByRole('button', { name: 'Full screen' })).toHaveAttribute('aria-expanded', 'false');

    button('Full screen');
    act(() => header.querySelector<HTMLElement>('.sheet-grabber')!.click());
    expect([full(), minimized()]).toEqual([false, false]);

    button('Minimize');
    expect(screen.queryByRole('button', { name: 'Full screen' })).not.toBeInTheDocument();
    tap();
    expect(sheet).not.toHaveClass('minimized');
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument();
  });

  // With the keyboard open, both fill what the browser shows above it.
  it('goes to full screen on a slide up when it is as tall there as open', () => {
    const { sheet, slide, full } = open();
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return this.matches('.sheet') ? new DOMRect(0, 500, 400, 300) : new DOMRect();
    });
    slide([500, 0], [450, 200], [390, 400]);
    expect(full()).toBe(true);
    expect(sheet.style.transform).toBe('');
  });

  it('minimizes to its header past a third of its height, or on a flick down, keeping what is being written', () => {
    const { slide, minimized, tap, reply } = open();
    fireEvent.change(reply(), { target: { value: 'Half a thought' } });
    reply().focus();

    slide([500, 0], [560, 100], [610, 200]);
    expect(minimized()).toBe(true);
    expect(reply()).not.toBeVisible();
    // Its keyboard would cover the doc.
    expect(reply()).not.toHaveFocus();
    expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false');

    tap();
    expect(minimized()).toBe(false);
    expect(reply()).toBeVisible();
    expect(reply()).toHaveValue('Half a thought');

    slide([500, 0], [520, 10]);
    expect(minimized()).toBe(true);
  });

  it('opens again on a tap on its header, a slide up or Expand by key, but not on the click that ends a slide', () => {
    const { slide, minimized, tap, button } = open();
    const minimize = () => button('Minimize');

    minimize();
    tap();
    expect(minimized()).toBe(false);

    minimize();
    slide([760, 0], [740, 100], [735, 200]);
    expect(minimized()).toBe(false);

    minimize();
    slide([760, 0], [770, 100], [775, 200]);
    fireEvent.click(screen.getByRole('heading'), { detail: 1 });
    expect(minimized()).toBe(true);
    tap();
    expect(minimized()).toBe(false);

    // A touch that slid made no click to take the drag's place.
    minimize();
    slide([760, 0], [770, 100], [775, 200]);
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    expect(minimized()).toBe(false);
  });

  it('comes up with its content when slid up from minimized, and springs back to minimized short of opening', () => {
    const { sheet, drag, letGo, minimized, button, reply } = open();
    button('Minimize');
    // Laid out open, it's drawn 240 lower, the difference in height, so it rises from where its header was.
    drag([760, 0], [750, 100]);
    expect(minimized()).toBe(false);
    expect(reply()).toBeVisible();
    expect(sheet.style.transform).toBe('translateY(230px)');
    const styles = new MutationObserver(() => {});
    styles.observe(sheet, { attributeFilter: ['style'], attributeOldValue: true });
    letGo();
    expect(minimized()).toBe(true);
    expect(reply()).not.toBeVisible();
    // It settles once, from where the finger left it, 10 above its header.
    const written = [...styles.takeRecords().slice(1).map((r) => r.oldValue), sheet.getAttribute('style')];
    expect(written).toEqual(['transform: translateY(-10px);', '']);

    // No higher than where it sits open.
    drag([760, 0], [750, 100], [400, 200]);
    expect(sheet.style.transform).toBe('translateY(0px)');
    letGo();
    expect(minimized()).toBe(false);
    expect(reply()).toBeVisible();
    expect(sheet.style.transform).toBe('');
  });

  it('opens again scrolled where it was', () => {
    const { sheet, button, tap } = open();
    let top = 0;
    Object.defineProperty(sheet, 'scrollTop', { get: () => top, set: (to: number) => void (top = to), configurable: true });
    const scroll = (to: number) => {
      top = to;
      fireEvent.scroll(sheet);
    };
    scroll(800);
    button('Minimize');
    // As the browser clamps it to the header's height.
    scroll(0);
    tap();
    expect(sheet.scrollTop).toBe(800);
  });

  it('closes on a slide down once minimized, and on Close either way', () => {
    const { slide, button, onClose } = open();
    button('Close');
    expect(onClose).toHaveBeenCalledTimes(1);

    slide([500, 0], [560, 100], [610, 200]);
    button('Close');
    expect(onClose).toHaveBeenCalledTimes(2);
    slide([760, 0], [780, 100], [790, 200]);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('stays put under a drag, with no grabber, unless it can minimize', () => {
    const { sheet, slide, minimized, onClose } = open(false);
    slide([500, 0], [560, 100], [700, 200]);
    expect(sheet.style.transform).toBe('');
    expect(minimized()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Minimize' })).not.toBeInTheDocument();
  });
});

describe('a render problem’s card', () => {
  const problem: ShownThread = {
    ...thread,
    kind: 'render_problem',
    reporter: 'Chrome on Android',
    comments: [
      { key: 'c1', author: 'device', device: 'Chrome on Android', text: 'Mermaid couldn’t draw this diagram: *Parse* error\n----^', delivery: 'waiting', isNew: false },
      { key: 'c2', author: 'agent', text: 'Fixed the arrow.', isNew: false },
    ],
  };

  it('reads as a device’s report, never as the owner’s words, and shows its text as it came', () => {
    render(<ThreadCard thread={problem} active readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />);
    const card = screen.getByRole('article', { name: 'Render problem on “Spec”' });
    expect(card).toHaveClass('render-problem');
    expect(within(card).getByText(/a device couldn’t draw this block/)).toBeInTheDocument();
    const report = within(card).getAllByRole('listitem')[0];
    expect(report).toHaveClass('device');
    expect(within(report).getByText('Chrome on Android')).toBeInTheDocument();
    expect(within(report).getByText('Device report')).toBeInTheDocument();
    expect(within(report).queryByText('You')).not.toBeInTheDocument();
    // Plain text, not markdown: no emphasis made of the renderer’s output.
    expect(report.querySelector('.report-text')!.textContent).toBe('Mermaid couldn’t draw this diagram: *Parse* error\n----^');
    expect(report.querySelector('em')).toBeNull();
    expect(within(report).getByText('Not picked up yet')).toBeInTheDocument();
  });

  it('says it was resolved because it draws now on the device that reported it', () => {
    const resolved = { ...problem, resolved: { by: 'device' as Author } };
    render(<ThreadCard thread={resolved} active={false} readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />);
    expect(screen.getByText('Resolved: it draws now on Chrome on Android')).toBeInTheDocument();
  });
});

describe('the thread’s number', () => {
  const props = { readOnly: false, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
  const two: ShownThread = { ...thread, comments: [...thread.comments, { key: 'c2', author: 'agent', text: 'Speed.', isNew: true }] };
  const number = (el: HTMLElement) => el.querySelector('.thread-number');
  const draft: ShownThread = { ...thread, key: 'u1', id: undefined, draft: 'comment' };
  const sending: ShownThread = { ...thread, key: 's1', id: undefined, delivery: 'd1' };

  it.each([
    ['a preview', { active: false, collapsed: true }],
    ['an open card', { active: true }],
  ])('shows on %s’s first comment, read as “Thread 7”', (_, how) => {
    render(<ThreadCard thread={two} {...props} {...how} />);
    const [first, last] = screen.getAllByRole('listitem').filter((li) => li.classList.contains('comment'));
    const n = within(first).getByRole('img', { name: 'Thread 7' });
    expect(n).toHaveTextContent(/^#7$/);
    expect(n.closest('.comment-meta')).not.toBeNull();
    expect(number(last)).toBeNull();
  });

  it.each([
    ['a new comment not sent', draft],
    ['a comment sending', sending],
  ])('doesn’t show on %s', (_, t) => {
    const { container } = render(<ThreadCard thread={t} active={false} collapsed {...props} />);
    expect(number(container)).toBeNull();
  });

  it.each([false, true])('shows in a phone’s sheet’s header (minimized: %s), read as “Thread 7”, rather than on its card', (minimized) => {
    const { container } = render(
      <Sheet label="Thread" number={7n} onClose={() => {}} onMinimize={() => {}} minimized={minimized}>
        <ThreadCard thread={two} active cutQuote {...props} />
      </Sheet>,
    );
    const header = screen.getByRole('heading', { level: 2 });
    expect(header).toHaveTextContent(/^#7$/);
    expect(header).toHaveAccessibleName('Thread 7');
    expect(number(container.querySelector('article')!)).toBeNull();
  });

  it('isn’t in a sheet’s header without one', () => {
    render(
      <Sheet label="New comment" onClose={() => {}}>
        <p />
      </Sheet>,
    );
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/^New comment$/);
  });

  it('shows on each list row before its state, read as “Thread 7”, and not on a draft’s', () => {
    const answered = { ...two, comments: two.comments.map((c) => ({ ...c, isNew: false })) };
    render(<ThreadList threads={[answered, { ...draft, quote: 'Draft' }]} onOpen={() => {}} />);
    const row = screen.getByRole('button', { name: /Spec/ });
    expect(row).toHaveAccessibleName(/Thread 7 · The agent replied$/);
    expect(row.querySelector('.state-line')).toHaveTextContent(/^#7 · The agent replied$/);
    expect(number(screen.getByRole('button', { name: /Draft/ }))).toBeNull();
  });
});

describe('a card of a kind this app doesn’t know', () => {
  it('offers no Reopen once resolved, as what reopening it does isn’t known', () => {
    const resolved: ShownThread = { ...thread, kind: 'unknown', resolved: { by: 'unknown' } };
    render(<ThreadCard thread={resolved} active readOnly={false} onReply={() => Promise.resolve()} onResolve={() => {}} onReopen={() => {}} />);
    const card = screen.getByRole('article', { name: 'Unknown thread on “Spec”' });
    expect(within(card).getByText('Resolved')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();
  });
});

describe('a reply draft', () => {
  const props = { thread, active: true, readOnly: false, onReply: () => Promise.resolve(), onResolve: () => {}, onReopen: () => {} };
  const reply = () => screen.getByRole('textbox', { name: 'Reply' });
  const drafts = (text?: string) => ({ get: () => (text === undefined ? undefined : [{ kind: 'text' as const, text }]), set: vi.fn() });

  it('starts the reply box, hands it every change, and is taken up once loaded only while the box is empty', () => {
    const first = drafts('Kept');
    const { rerender } = render(<ThreadCard {...props} drafts={first} />);
    expect(boxMarkdown(reply())).toBe('Kept');
    typeInBox(reply(), '');
    expect(first.set).toHaveBeenLastCalledWith(thread, [{ kind: 'text', text: '' }]);

    rerender(<ThreadCard {...props} drafts={drafts('Loaded')} />);
    expect(boxMarkdown(reply())).toBe('Loaded');
    typeInBox(reply(), 'Typed');
    rerender(<ThreadCard {...props} drafts={drafts('Loaded later')} />);
    expect(boxMarkdown(reply())).toBe('Typed');
  });

  it('reads a draft kept as typed in a plain field as markdown, sending it as the box shows it', () => {
    const onReply = vi.fn(() => Promise.resolve());
    render(<ThreadCard {...props} onReply={onReply} drafts={drafts('Two *small* things:\n* one\n* two  ')} />);
    expect(reply().querySelector('em')).toHaveTextContent('small');
    expect(reply().querySelectorAll('li')).toHaveLength(2);
    fireEvent.keyDown(reply(), { key: 'Enter', ctrlKey: true });
    expect(onReply).toHaveBeenCalledWith(thread, 'Two _small_ things:\n\n- one\n- two');
  });

  it('tells whether a reply is being written only when that changes, whatever function it is given to tell', () => {
    const told: boolean[] = [];
    const card = () => <ThreadCard {...props} onWriting={(w) => void told.push(w)} />;
    const { rerender } = render(card());
    rerender(card());
    expect(told).toEqual([false]);
    typeInBox(reply(), 'Half');
    rerender(card());
    typeInBox(reply(), 'Half a reply');
    expect(told).toEqual([false, true]);
    typeInBox(reply(), '');
    rerender(card());
    expect(told).toEqual([false, true, false]);
  });
});

describe('the thread list', () => {
  const at = (key: string, where: ShownThread['where'], more: Partial<ShownThread> = {}): ShownThread => ({ ...thread, key, quote: key, where, ...more });
  const placed = (start: number): ShownThread['where'] => ({ kind: 'placed', start, end: start + 1, state: PlacementState.UNCHANGED });
  const detached: ShownThread['where'] = { kind: 'detached' };
  const threads = [
    at('lost first', detached),
    at('late', placed(20)),
    at('placing', { kind: 'placing' }),
    at('lost second', detached),
    at('early', placed(5)),
    at('lost resolved', detached, { resolved: { by: 'agent' } }),
    at('done', placed(1), { resolved: { by: 'owner' } }),
  ];
  const tabs = () => screen.getAllByRole('tab').map((t) => t.textContent);
  const rows = () => within(screen.getByRole('tabpanel')).queryAllByRole('button').map((b) => b.querySelector('.quote')!.textContent);
  const choose = (name: RegExp) => act(() => screen.getByRole('tab', { name }).click());

  it('has New, Open, Resolved and Detached tabs with their counts, Detached only while there is one', () => {
    const { rerender } = render(<ThreadList threads={threads} newThreads={[threads[1]]} onOpen={() => {}} />);
    expect(tabs()).toEqual(['New (1)', 'Open (3)', 'Resolved (2)', 'Detached (2)']);
    rerender(<ThreadList threads={threads.filter((t) => t.where.kind !== 'detached' || t.resolved)} onOpen={() => {}} />);
    expect(tabs()).toEqual(['Open (3)', 'Resolved (2)']);
  });

  it('marks a thread of a kind this app doesn’t know as needing a newer app', () => {
    render(<ThreadList threads={[at('newer', placed(1), { kind: 'unknown' }), at('known', placed(2))]} onOpen={() => {}} />);
    expect(screen.getByRole('button', { name: /newer/ }).querySelector('.thread-kind')).toHaveTextContent(/^Needs a newer app$/);
    expect(screen.getByRole('button', { name: /known/ }).querySelector('.thread-kind')).toBeNull();
  });

  it('marks an edit conflict, saying the agent is merging one it hasn’t answered', () => {
    const conflict = { kind: 'edit_conflict' as const, conflict: { base: 'A.', mine: 'B.', theirs: 'C.' } };
    const declined = { key: 'c1', author: 'agent' as const, text: 'Which one?', isNew: false };
    render(<ThreadList threads={[at('merging', placed(1), { ...conflict, comments: [] }), at('declined', placed(2), { ...conflict, comments: [declined] })]} onOpen={() => {}} />);
    const row = (name: string) => screen.getByRole('button', { name: new RegExp(name) });
    for (const name of ['merging', 'declined']) expect(row(name).querySelector('.thread-kind')).toHaveTextContent(/^Edit conflict$/);
    expect(row('merging').querySelector('.state')).toHaveTextContent(/^The agent is merging it$/);
    expect(row('declined').querySelector('.state')).toHaveTextContent(/^The agent commented$/);
  });

  it('says the agent replied by the name the review has for it, or as the agent without one', () => {
    const answered = at('answered', placed(1), { comments: [...thread.comments, { key: 'c2', author: 'agent', text: 'Speed.', isNew: false }] });
    const state = () => screen.getByRole('button', { name: /answered/ }).querySelector('.state');
    const { rerender } = render(<ThreadList threads={[answered]} onOpen={() => {}} />);
    expect(state()).toHaveTextContent(/^The agent replied$/);
    rerender(
      <AgentNameContext.Provider value="Claude">
        <ThreadList threads={[answered]} onOpen={() => {}} />
      </AgentNameContext.Provider>,
    );
    expect(state()).toHaveTextContent(/^Claude replied$/);
  });

  it('says the agent commented, not replied, on a thread it opened, and counts its unseen comment as a new comment', () => {
    const asked: ShownComment = { key: 'c1', author: 'agent', text: 'Postgres instead?', isNew: false };
    const state = (name: RegExp) => screen.getByRole('button', { name }).querySelector('.state');
    render(
      <AgentNameContext.Provider value="Claude">
        <ThreadList threads={[at('read', placed(1), { comments: [asked] }), at('unseen', placed(2), { comments: [{ ...asked, isNew: true }] })]} onOpen={() => {}} />
      </AgentNameContext.Provider>,
    );
    expect(state(/^read/)).toHaveTextContent(/^Claude commented$/);
    expect(state(/^unseen/)).toHaveTextContent(/^1 new comment$/);
    expect(screen.getByRole('button', { name: /^read/ }).querySelector('.latest')).toHaveTextContent('Claude: Postgres instead?');
  });

  it('lists the open threads placed or placing on Open, the detached ones by creation on Detached, and every resolved one on Resolved', () => {
    render(<ThreadList threads={threads} onOpen={() => {}} />);
    expect(rows()).toEqual(['early', 'late', 'placing']);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    choose(/^Detached/);
    expect(rows()).toEqual(['lost first', 'lost second']);
    choose(/^Resolved/);
    expect(rows()).toEqual(['done', 'lost resolved']);
    expect(screen.getByRole('button', { name: /lost resolved/ }).querySelector('.state')).toHaveTextContent(/^Detached · /);
  });

  it('opens on Detached when asked, or on Open once there is none, and opens a thread chosen there', () => {
    const onOpen = vi.fn();
    const { rerender } = render(<ThreadList threads={threads} onOpen={onOpen} initialTab="detached" />);
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Detached (2)');
    act(() => screen.getByRole('button', { name: /lost second/ }).click());
    expect(onOpen).toHaveBeenCalledWith(threads[3]);

    rerender(<ThreadList threads={threads.filter((t) => t.where.kind !== 'detached')} onOpen={onOpen} initialTab="detached" />);
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Open (3)');
  });
});
