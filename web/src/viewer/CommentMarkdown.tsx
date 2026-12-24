// A comment's markdown as React elements, one kind of element per kind of node in its tree (commentText.ts),
// and no HTML string on the way: the card is in the page that holds the keys, so nothing a comment says
// becomes markup or makes a request.
import { useMemo, type MouseEvent, type ReactNode } from 'react';

import { FROM_PARAM, LINK_PARAM } from '../appPages';
import { placeOf } from '../reviewAddress';
import { commentTree, type Block, type Inline, type Item } from './commentText';
import { fileLinkOf, fragmentOf, linkTarget, parseFileLink, reopening } from './links';
import { PassageIcon } from './StatusIcon';
import { refTitle, targetPlace, type PassageRef, type PassageTarget, type Ref, type RefTarget } from './threadRefs';

// How a comment's links are followed: as the shared doc's are, and a reference within the review.
export interface CommentLinks {
  // The file the comment is on, from the review's root, which its links are resolved from.
  docPath: string;
  // That file again, unset for the shared doc.
  file?: string;
  onLink: (href: string) => void;
  // Where a reference leads in the review; none when its target isn't in it.
  target: (ref: Ref) => RefTarget | undefined;
  // Where a link to the passage id leads in the review; none when it isn't in it.
  passage: (id: bigint) => PassageTarget | undefined;
  // A reference followed.
  onRef: (target: RefTarget) => void;
  // A reference or a link to a passage clicked whose target isn't in the review.
  onMissing: (ref: Ref | PassageRef) => void;
  // A link to a place in a doc followed, a passage of the review or a heading of the file the comment is on, with
  // the link clicked, as the thread it's in stays where it is.
  onPlace: (to: PassageTarget | { fragment: string }, link: Element) => void;
}

export function CommentMarkdown({ text, links }: { text: string; links?: CommentLinks }) {
  const tree = useMemo(() => commentTree(text), [text]);
  return <>{blocks(tree, links)}</>;
}

function blocks(bs: Block[], links: CommentLinks | undefined): ReactNode[] {
  return bs.map((b, i) => <BlockView key={i} block={b} links={links} />);
}

function inlines(ns: Inline[], links: CommentLinks | undefined): ReactNode[] {
  return ns.map((n, i) => <InlineView key={i} node={n} links={links} />);
}

function BlockView({ block: b, links, check }: { block: Block; links?: CommentLinks; check?: ReactNode }): ReactNode {
  switch (b.type) {
    case 'paragraph':
      return (
        <p>
          {check}
          {inlines(b.children, links)}
        </p>
      );
    case 'heading':
      return <p className={`comment-heading level-${b.depth}`}>{inlines(b.children, links)}</p>;
    case 'code':
      return (
        <pre>
          <code className={b.highlighted ? 'hljs' : undefined}>{inlines(b.children, links)}</code>
        </pre>
      );
    case 'quote':
      return <blockquote className="quote whole">{blocks(b.children, links)}</blockquote>;
    case 'list': {
      const items = b.items.map((item, i) => <ItemView key={i} item={item} links={links} />);
      return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table': {
      const [head, ...body] = b.rows;
      const row = (cells: Inline[][], Cell: 'th' | 'td') =>
        cells.map((c, i) => (
          <Cell key={i} style={b.align[i] ? { textAlign: b.align[i] } : undefined}>
            {inlines(c, links)}
          </Cell>
        ));
      return (
        <div className="comment-table">
          <table>
            <thead>
              <tr>{row(head, 'th')}</tr>
            </thead>
            {body.length > 0 && (
              <tbody>
                {body.map((r, i) => (
                  <tr key={i}>{row(r, 'td')}</tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      );
    }
    case 'rule':
      return <hr />;
  }
}

// A task list item's box is a glyph, not an input: nothing in a comment can be ticked.
function ItemView({ item, links }: { item: Item; links?: CommentLinks }) {
  const check = item.checked !== undefined && <span className="task-check">{item.checked ? '☑' : '☐'}</span>;
  const [first, ...rest] = item.children;
  return (
    <li className={check ? 'task' : undefined}>
      {first?.type === 'paragraph' ? (
        <BlockView block={first} links={links} check={check} />
      ) : (
        <>
          {check}
          {first && <BlockView block={first} links={links} />}
        </>
      )}
      {blocks(rest, links)}
    </li>
  );
}

function InlineView({ node: n, links }: { node: Inline; links?: CommentLinks }): ReactNode {
  switch (n.type) {
    // Where each shown text starts in the raw text, for selections in it (commentSelection.ts).
    case 'text':
      return n.offset === undefined ? n.text : <span data-offset={n.offset}>{n.text}</span>;
    case 'emphasis':
      return <em>{inlines(n.children, links)}</em>;
    case 'strong':
      return <strong>{inlines(n.children, links)}</strong>;
    case 'delete':
      return <del>{inlines(n.children, links)}</del>;
    case 'inlineCode':
      return <code>{inlines(n.children, links)}</code>;
    case 'token':
      return <span className={n.className}>{inlines(n.children, links)}</span>;
    case 'link':
      return links && n.shit && n.shit !== 'malformed' ? (
        <Reference reference={n.shit} url={n.url} links={links}>
          {inlines(n.children, links)}
        </Reference>
      ) : (
        <Link url={n.url} links={links}>
          {inlines(n.children, links)}
        </Link>
      );
  }
}

// A reference's href is the review page's own address for its target, built from the ids parsed, never the
// comment's destination, so a new tab opens it too. The click is the
// link's alone: it doesn't also open a preview's thread or select the sentence on a phone. One to a passage gone
// from the doc looks broken before it's clicked.
function Reference({ reference, url, links, children }: { reference: Ref | PassageRef; url: string; links: CommentLinks; children: ReactNode }) {
  const target = reference.kind === 'passage' ? links.passage(reference.id) : links.target(reference);
  if (!target) {
    return (
      <a
        className="not-followed"
        title={url}
        onClick={(e) => {
          e.stopPropagation();
          links.onMissing(reference);
        }}
      >
        {children}
      </a>
    );
  }
  const follow = (e: MouseEvent) => {
    e.stopPropagation();
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if ('passage' in target) links.onPlace(target, e.currentTarget);
    else links.onRef(target);
  };
  const gone = 'passage' in target && target.gone;
  return (
    // The title is a screen reader's description of it too.
    <a href={targetPlace(target)} className={gone ? 'gone' : undefined} title={'passage' in target ? (gone ? GONE : undefined) : refTitle(target)} onClick={follow}>
      {gone && <PassageIcon state="detached" />}
      {children}
    </a>
  );
}

const GONE = 'This text was removed from the doc';

// The page showing the file link names, written in the file at from. Its empty query leaves out the page's own.
const fileHref = (from: string, link: string) => `?${placeOf({ [FROM_PARAM]: from, [LINK_PARAM]: link })}`;

// The page at the heading fragment names, in file or the shared doc. The page's fragment names the file it
// shows, so another file's heading is in the link to that file.
function headingHref(fragment: string, file: string | undefined): string {
  const heading = `#${encodeURIComponent(fragment)}`;
  if (file === undefined) return heading;
  const { from, link } = reopening(file);
  return fileHref(from, link + heading);
}

// A link to a file or a web link opens through the viewer, as one in the doc does;
// its href is the viewer's own address for the file, a link it wrote from the
// path, line and fragment it parsed, resolved by the instance from the file the comment is on, or the URL the
// viewer parsed and checked, never the comment's destination. A web link's click is its alone, as the page stays where it
// was, and so is one to a fragment's, which scrolls the doc to it; its href is the fragment as the viewer decoded
// it, encoded again (headingHref), which the click doesn't follow. Any other link has no href, so nothing follows it, not even a middle click;
// clicking it tells the owner where it goes.
function Link({ url, links, children }: { url: string; links?: CommentLinks; children: ReactNode }) {
  const fragment = links && fragmentOf(url);
  if (links && fragment !== undefined) {
    return (
      <a
        href={headingHref(fragment, links.file)}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          links.onPlace({ fragment }, e.currentTarget);
        }}
      >
        {children}
      </a>
    );
  }
  const target = links ? linkTarget(url) : undefined;
  if (target?.kind === 'web') {
    const follow = (e: MouseEvent) => {
      e.stopPropagation();
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      links!.onLink(url);
    };
    return (
      <a href={target.url} target="_blank" rel="noopener noreferrer" title={target.url} onClick={follow}>
        {children}
      </a>
    );
  }
  const file = target?.kind === 'file' ? parseFileLink(target.link) : undefined;
  if (file) {
    const link = fileLinkOf(file);
    const follow = (e: MouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      links!.onLink(link);
    };
    return (
      <a href={fileHref(links!.docPath, link)} onClick={follow}>
        {children}
      </a>
    );
  }
  return (
    <a className="not-followed" title={url} onClick={() => links?.onLink(url)}>
      {children}
    </a>
  );
}
