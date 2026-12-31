// A doc's title: its first level 1 heading, or else its frontmatter's title, or else its file's name, as one
// line of plain text for where the page draws none of the doc.
import type { Nodes } from 'mdast';

import { headingText, parseDoc } from '../docMarkdown';
import { readProperties } from '../frame/properties';

const MAX_TITLE = 80;

// Direction-changing characters would reorder what the browser shows around the title.
function plain(text: string): string {
  const line = text
    .replace(/\p{Bidi_Control}/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return [...line].slice(0, MAX_TITLE).join('').trim();
}

const FRONTMATTER = /^---[ \t]*(?:\r\n|\n|\r)(?:[^]*?(?:\r\n|\n|\r))??---[ \t]*(?=[\r\n]|$)/;

// Where the frontmatter ends, 0 without one, and its title.
function frontmatter(source: string): { end: number; title?: string } {
  const block = FRONTMATTER.exec(source)?.[0];
  if (block === undefined || parseDoc(block).children[0]?.type !== 'yaml') return { end: 0 };
  const end = block.length;
  const title = readProperties(source, { start: 0, end })?.find((p) => p.key.text === 'title')?.value;
  return { end, title: title && 'text' in title ? plain(title.text) : undefined };
}

// A line that may make a level 1 heading, in a quote or a list too: # and a space, or an underline of =.
const MAY_HEAD = /^[ \t>*+\-\d.)]*(?:#(?:[ \t]|$)|=+[ \t]*$)/m;

// A link's or footnote's definition, which a heading may use from anywhere in the doc. A link's address may be on the next line.
const DEFINITION = /^ {0,3}\[[^\]\r\n]+\]:(?:[ \t]*(?:\r\n|\n|\r)[ \t]*(?=[^\s[]))?.*$/gm;

function firstHeading(n: Nodes): string | undefined {
  if (n.type === 'heading') return n.depth === 1 ? plain(headingText(n, ' ')) : undefined;
  if (!('children' in n) || n.type === 'footnoteDefinition') return undefined;
  for (const child of n.children) {
    const text = firstHeading(child);
    if (text) return text;
  }
  return undefined;
}

// The first level 1 heading with words. Parsing a long doc whole can hold the page for seconds, and a line's
// place in the doc's blocks depends only on what is above it, so this parses from the start only as far as it needs.
function heading(body: string): string | undefined {
  let definitions: string | undefined;
  for (let size = 4096, parsed = 0; MAY_HEAD.test(body.slice(parsed)); size *= 4) {
    const br = body.indexOf('\n', size);
    parsed = br < 0 ? body.length : br + 1;
    // Each on one line, which opens no block that outlasts it, and first, as the piece may end inside a code block.
    definitions ??= (body.match(DEFINITION) ?? []).map((d) => d.replace(/[\r\n]+/, ' ')).join('\n\n');
    const text = firstHeading(parseDoc(`${definitions}\n\n${body.slice(0, parsed)}`, false));
    if (text) return text;
  }
  return undefined;
}

// markdown is the doc's source, unset for a file that is none.
export function docTitle(path: string, markdown?: string): string {
  const name = plain(path.slice(path.lastIndexOf('/') + 1));
  if (markdown === undefined) return name;
  // The parser drops a byte order mark, which the instance sends as the file has it.
  const source = markdown.replace(/^\uFEFF/, '');
  const { end, title } = frontmatter(source);
  return heading(source.slice(end)) || title || name;
}
