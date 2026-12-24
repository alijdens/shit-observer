// What the preview under the editor's field renders: the draft on
// its own, with what it needs of the rest of the latest version to read as it will there. Imported by the
// frame, so it touches no DOM.
import type { Nodes } from 'mdast';

import { parseDoc } from '../docMarkdown';
import type { SourceRange } from './blockAt';

interface Outline {
  // The link and footnote definitions, which reference links and footnotes anywhere in the doc point at.
  definitions: SourceRange[];
  lists: SourceRange[];
}

let parsed: { source: string; outline: Outline } | undefined;

// Kept for the last source: the preview asks again as the owner types.
function outline(source: string): Outline {
  if (parsed?.source !== source) {
    const found: Outline = { definitions: [], lists: [] };
    const walk = (n: Nodes) => {
      const at = n.position && { start: n.position.start.offset!, end: n.position.end.offset! };
      if (at && (n.type === 'definition' || n.type === 'footnoteDefinition')) found.definitions.push(at);
      if (at && n.type === 'list') found.lists.push(at);
      if ('children' in n) n.children.forEach(walk);
    };
    walk(parseDoc(source));
    parsed = { source, outline: found };
  }
  return parsed.outline;
}

// A nested list item's indentation, which its text starts with.
export const NESTED_ITEM = /^[ \t]+(?=(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/;

// A footnote renders only where it's referenced, so its text shows alone.
const FOOTNOTE = /^\[\^[^\]\s]+\]:[ \t]*/;

// The markdown the preview draws for draft, typed over range of content, or at it where the range is empty.
export function previewSource(content: string, range: SourceRange, draft: string): string {
  const { definitions, lists } = outline(content);
  let text = draft.replace(FOOTNOTE, '');
  if (text !== draft) text = text.replace(/\n {4}/g, '\n');
  // A nested item's indentation on its own would make it a code block.
  const indent = lists.some((l) => l.start <= range.start && range.start <= l.end) ? NESTED_ITEM.exec(text)?.[0] : undefined;
  if (indent) {
    text = text
      .split('\n')
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
      .join('\n');
  }
  // Those in the range are the draft's to give.
  const others = definitions.filter((d) => d.end <= range.start || d.start >= range.end);
  if (others.length === 0) return text;
  // Frontmatter is only that at the very start.
  const first = range.start === 0 ? parseDoc(text).children[0] : undefined;
  const body = first?.type === 'yaml' ? first.position!.end.offset! : 0;
  const lead = body ? `${text.slice(0, body)}\n\n` : '';
  // Ahead of the draft, where an unclosed fence in it can't swallow them. The comment ends the last one, which
  // an indented draft would otherwise continue.
  return `${lead}${others.map((d) => content.slice(d.start, d.end)).join('\n\n')}\n\n<!-- -->\n\n${text.slice(body)}`;
}
