// @vitest-environment node
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PlacementState, type Passage, type Thread } from '../api/threads';
import { commentTree, type Block, type Inline } from './commentText';
import { passageTargets, refTargets } from './threadRefs';

// The cases the instance runs too, so both find the same links.
interface Cases {
  cases: {
    name: string;
    text: string;
    links: { destination: string; reference?: { kind: 'thread' | 'comment' | 'passage'; id: string }; malformed?: true }[];
  }[];
}

const { cases } = JSON.parse(readFileSync(new URL('../../../internal/reviews/testdata/comment-links.json', import.meta.url), 'utf8')) as Cases;

// The shit: links of a comment's tree, in the order shown.
function shitLinks(tree: Block[]): Cases['cases'][number]['links'] {
  const out: Cases['cases'][number]['links'] = [];
  const inline = (n: Inline) => {
    if (n.type === 'text') return;
    if (n.type === 'link' && n.shit)
      out.push(n.shit === 'malformed' ? { destination: n.url, malformed: true } : { destination: n.url, reference: { kind: n.shit.kind, id: n.shit.id.toString() } });
    n.children.forEach(inline);
  };
  const block = (b: Block) => {
    switch (b.type) {
      case 'paragraph':
      case 'heading':
      case 'code':
        return b.children.forEach(inline);
      case 'quote':
        return b.children.forEach(block);
      case 'list':
        return b.items.forEach((i) => i.children.forEach(block));
      case 'table':
        return b.rows.forEach((r) => r.forEach((c) => c.forEach(inline)));
    }
  };
  tree.forEach(block);
  return out;
}

describe('the shared cases', () => {
  it.each(cases)('$name', ({ text, links }) => {
    expect(shitLinks(commentTree(text))).toEqual(links);
  });
});

describe('a reference’s target', () => {
  const thread = (id: bigint, comments: bigint[]) => ({ id, comments: comments.map((c) => ({ id: c, thread: id })) }) as unknown as Thread;
  const target = refTargets([thread(15n, [410n, 412n]), thread(18n, [413n])]);

  it('is the thread named, or the one holding the comment named', () => {
    expect(target({ kind: 'thread', id: 18n })).toEqual({ thread: 18n });
    expect(target({ kind: 'comment', id: 412n })).toEqual({ thread: 15n, comment: 412n });
  });

  it('is none for a thread or a comment not in the review, whatever the other kind holds that id', () => {
    expect(target({ kind: 'thread', id: 412n })).toBeUndefined();
    expect(target({ kind: 'comment', id: 15n })).toBeUndefined();
  });
});

describe('a passage’s target', () => {
  const passage = (id: bigint, over: Partial<Passage> = {}): Passage => ({ id, version: 3n, state: PlacementState.UNCHANGED, start: 0, end: 4, ...over });
  const target = passageTargets([passage(87n), passage(88n, { path: 'docs/plan.md', state: PlacementState.MOVED }), passage(89n, { state: PlacementState.DETACHED, start: 0, end: 0, at: 2 })]);

  it('is the file it’s on, and whether its text is gone', () => {
    expect(target(87n)).toEqual({ passage: 87n, gone: false });
    expect(target(88n)).toEqual({ passage: 88n, file: 'docs/plan.md', gone: false });
    expect(target(89n)).toEqual({ passage: 89n, gone: true });
  });

  it('is none for one not in the review, nor in a review whose shit sends none', () => {
    expect(target(90n)).toBeUndefined();
    expect(passageTargets(undefined)(87n)).toBeUndefined();
  });
});
