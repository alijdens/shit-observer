// The one parse of a doc's markdown, GitHub flavoured, its YAML frontmatter a node of its own, so the frame,
// the editor and its preview agree on where the body starts.
// Comments aren't docs and have their own. Imported by both the frame and the page, so it touches no DOM.
import type { Code, Nodes, Root, Yaml } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { frontmatterFromMarkdown } from 'mdast-util-frontmatter';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { frontmatter } from 'micromark-extension-frontmatter';
import { gfm } from 'micromark-extension-gfm';

// fromStart is whether source starts where the doc does: anywhere else, what looks like frontmatter is markdown.
export function parseDoc(source: string, fromStart = true): Root {
  return fromMarkdown(source, {
    extensions: fromStart ? [gfm(), frontmatter('yaml')] : [gfm()],
    mdastExtensions: fromStart ? [gfmFromMarkdown(), frontmatterFromMarkdown('yaml')] : [gfmFromMarkdown()],
  });
}

// The text of a heading as it reads: its raw HTML tags and images' alt text are no part of it. lineBreak stands
// for each hard line break in it.
export function headingText(n: Nodes, lineBreak = ''): string {
  if (n.type === 'text' || n.type === 'inlineCode') return n.value;
  if (n.type === 'break' || (n.type === 'html' && /^<br\b/i.test(n.value))) return lineBreak;
  if (n.type === 'html' || n.type === 'image') return '';
  return 'children' in n ? n.children.map((c) => headingText(c, lineBreak)).join('') : '';
}

// How many lines of n's source, region, come before its value's: its opening fence, which indented code lacks.
export function fenceLines(n: Code | Yaml, region: string): number {
  return n.type === 'yaml' || /^(`{3,}|~{3,})/.test(region) ? 1 : 0;
}
