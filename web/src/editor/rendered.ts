// Whether an edit opens in the rendered editor, as the doc reads, and how that editor reads and writes the
// block: only when nothing in it would show as markup, and turning it into the editor's content and back
// gives its markdown byte for byte, so the file changes only where the owner changed it.
// Pure, as the rest of the editor's core.
import type { Nodes } from 'mdast';

import { docToMarkdown, markdownToDoc, marksOf, NEW_BLOCK, type DocBlock } from '../commentEditor/markdown';
import { docFlavour } from '../commentEditor/schema';
import { frontmatterEnd, topLevel, type BlockKind, type SourceRange } from './blockAt';
import { NESTED_ITEM } from './preview';

// What an edit opens on: a block of the doc, or new text, a new list item's with the marker it starts with.
export type EditTarget = { kind: BlockKind; range: SourceRange } | { kind: 'new text'; marker?: string };

const RENDERED_KINDS: readonly BlockKind[] = ['paragraph', 'heading', 'list item', 'quote'];

// Whether the edit of target in source, with the draft kept for it if there is one, opens rendered.
export function opensRendered(source: string, target: EditTarget, draft?: string): boolean {
  const block = docBlock(source, target, draft);
  if (target.kind === 'new text') return keeps(draft ?? target.marker ?? '', block);
  // A draft an app from before the frontmatter was a block kept may be of a paragraph in it.
  if (!RENDERED_KINDS.includes(target.kind) || target.range.start < frontmatterEnd(source)) return false;
  return keeps(source.slice(target.range.start, target.range.end), block) && (draft === undefined || keeps(draft, block));
}

// How the rendered editor reads and writes target: with the marks its text has, the draft's first, which
// the editor opens on, and a nested item's indentation. New text's code boxes may hold a diagram, which is
// drawn once saved: no block of the doc holding one opens rendered, since the editor doesn't draw it.
export function docBlock(source: string, target: EditTarget, draft?: string): DocBlock {
  const own = target.kind === 'new text' ? target.marker : source.slice(target.range.start, target.range.end);
  const texts = [draft, own].filter((t) => t !== undefined);
  // A new item's indentation is its marker's, whatever was typed after it.
  const marker = target.kind === 'new text' ? target.marker : undefined;
  const indent = marker !== undefined ? /^[ \t]*/.exec(marker)![0] : (NESTED_ITEM.exec(texts[0] ?? '')?.[0] ?? '');
  const found = texts.map((t) => marksOf(t, indent)).reverse();
  return Object.assign({ ...NEW_BLOCK }, ...found, { indent, definitions: definitions(source) }, target.kind === 'new text' && { diagrams: true });
}

// What the editor lacks, such as an image, HTML or a task's box, it holds as its source, which is written
// back with the escapes that keep the doc from rendering it: a block holding any of it never comes back as
// it was.
export function keeps(markdown: string, block: DocBlock): boolean {
  return docToMarkdown(markdownToDoc(markdown, { flavour: docFlavour, block }), block) === markdown;
}

// The doc's link and footnote definitions, which make text in brackets naming one a link or a footnote.
function definitions(source: string): string {
  const found: string[] = [];
  const walk = (n: Nodes) => {
    if (n.type === 'definition') found.push(`[${n.label ?? n.identifier}]: #`);
    if (n.type === 'footnoteDefinition') found.push(`[^${n.label ?? n.identifier}]: #`);
    if ('children' in n) n.children.forEach(walk);
  };
  topLevel(source).forEach(walk);
  return found.join('\n');
}
