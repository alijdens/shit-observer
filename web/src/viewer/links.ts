// Which links in a doc or a comment the viewer follows: fragments, scrolled to in the doc they're in, paths,
// opened read-only through the instance, which resolves them and decides which files open,
// and web and mail links, opened in a new tab.
// Every other target is shown, not followed.

export type LinkTarget =
  // A path, relative, absolute or ~/…: the link as written, which OpenFile resolves.
  | { kind: 'file'; link: string }
  // The URL to open in a new tab, serialized from the parsed link, never the link as written.
  | { kind: 'web'; url: string }
  | { kind: 'other'; href: string };

const WEB_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const NOT_FILES = new Set(['javascript:', 'vbscript:', 'data:', 'file:', 'tel:', 'sms:']);

function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

// p's segments with "." and ".." resolved; ".." that climb above the start are kept.
function segments(p: string): string[] {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
    else out.push(s);
  }
  return out;
}

// The path to target from the directory dir, both relative to the same root.
function relative(dir: string, target: string): string {
  const from = segments(dir);
  const to = segments(target);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/');
}

// The extension matches in any ASCII case and nothing else.
function isMarkdown(path: string): boolean {
  return /\.[mM][dD]$/.test(path);
}

// s percent-decoded, or as it is when it isn't, such as a name with a % of its own.
function unescape(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Whether path, relative to the shared doc's directory as linkedDocPath's is, names the shared doc
// itself. It goes by the name: the instance alone knows where symlinks lead.
export function isSharedDoc(path: string, sharedDocPath: string): boolean {
  return segments([dirname(sharedDocPath), path].filter(Boolean).join('/')).join('/') === segments(sharedDocPath).join('/');
}

// Whether path, as a link in the file at from writes it (parseFileLink), names the shared doc, with from and sharedDocPath
// as the instance gives them. It is tried where OpenFile tries it: from the file's folder, then from the project's root.
// It goes by the name, as isSharedDoc does.
export function namesSharedDoc(path: string, from: string, sharedDocPath: string): boolean {
  const normal = (p: string) => (p.startsWith('/') ? '/' : '') + segments(p).join('/');
  const tried = /^~?\//.test(path) ? [path] : [from.slice(0, from.lastIndexOf('/') + 1) + path, path];
  return tried.some((p) => normal(p) === normal(sharedDocPath));
}

// The fragment of a link to a place in the doc it's in (#section, a footnote), decoded and without its #,
// or undefined for a link anywhere else.
export function fragmentOf(href: string): string | undefined {
  if (!href.startsWith('#')) return undefined;
  return unescape(href.slice(1));
}

// What a link with href does when clicked, wherever it is.
export function linkTarget(href: string): LinkTarget {
  const other = { kind: 'other', href } as const;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
    let url: URL | undefined;
    try {
      url = new URL(href);
    } catch {
      // Not a URL.
    }
    if (url && WEB_PROTOCOLS.has(url.protocol)) return { kind: 'web', url: url.href };
    // A name and a line, as main.go:42, reads as a scheme too, unless the scheme is a known one.
    if (url && NOT_FILES.has(url.protocol)) return other;
    return /^[^:/?#]+:[1-9][0-9]{0,8}(?:[?#].*)?$/s.test(href) ? { kind: 'file', link: href } : other;
  }
  // A host, or a Windows path.
  if (href.startsWith('//') || href.startsWith('\\')) return other;
  return parseFileLink(href) ? { kind: 'file', link: href } : other;
}

// A link to a file, as the instance reads it.
export interface FileLink {
  // Percent-decoded, without the line, query or fragment.
  path: string;
  // From 1; 0 for none.
  line: number;
  // Percent-decoded, without its #; '' for none or a line.
  fragment: string;
}

const LINE_SUFFIX = /^(.+):([1-9][0-9]{0,8})$/;
const LINE_FRAGMENT = /^L([1-9][0-9]{0,8})(?:-L?[0-9]+)?$/;

// Reads a link to a file as OpenFile does (internal/reviews/openfile.go, parseLink): its path, then
// :<line>, ?<query> (ignored), and #L<line>, #L<line>-L<line> or #<fragment>. Undefined for one that names
// no file.
export function parseFileLink(link: string): FileLink | undefined {
  const hash = link.indexOf('#');
  let rest = hash < 0 ? link : link.slice(0, hash);
  const fragment = hash < 0 ? '' : link.slice(hash + 1);
  const query = rest.indexOf('?');
  if (query >= 0) rest = rest.slice(0, query);
  const l: FileLink = { path: '', line: 0, fragment: '' };
  const lineFragment = LINE_FRAGMENT.exec(fragment);
  if (lineFragment) l.line = Number(lineFragment[1]);
  else l.fragment = unescape(fragment);
  const lineSuffix = LINE_SUFFIX.exec(rest);
  if (lineSuffix) {
    rest = lineSuffix[1];
    if (!l.line) l.line = Number(lineSuffix[2]);
  }
  l.path = unescape(rest);
  return l.path ? l : undefined;
}

// p with each segment percent-encoded, so OpenFile reads it back as p: a : or # in a name is no line or
// fragment.
function encodePath(p: string): string {
  return p.split('/').map(encodeURIComponent).join('/');
}

// The link OpenFile reads as l, written by the viewer: what a comment's link becomes, whatever it wrote.
// A line is #L<line> unless a fragment takes the #, so a name such as data doesn't read as a scheme (data:3).
export function fileLinkOf(l: FileLink): string {
  const line = !l.line ? '' : l.fragment ? `:${l.line}` : `#L${l.line}`;
  return encodePath(l.path) + line + (l.fragment ? `#${encodeURIComponent(l.fragment)}` : '');
}

// What OpenFile is asked to open the file at path, as an answer gave it, again: a ~/… or absolute path is
// a link of its own; one from the project's root is from, with its name as the link, since a link alone
// is resolved from the shared doc's folder first.
export function reopening(path: string): { from: string; link: string } {
  if (path.startsWith('/') || path.startsWith('~/')) return { from: '', link: encodePath(path) };
  return { from: path, link: encodeURIComponent(path.slice(path.lastIndexOf('/') + 1)) };
}

// For a shit without OpenFile: the path OpenLinkedDoc takes for link, written in the file at from, both
// paths relative to the review's root, or undefined when it opens only relative links to markdown files.
// sharedDocPath is the shared doc's.
export function linkedDocPath(link: string, from: string, sharedDocPath: string): string | undefined {
  if (link.startsWith('/') || link.startsWith('\\')) return undefined;
  const bare = link.replace(/[?#].*$/s, '');
  let path: string;
  try {
    path = decodeURIComponent(bare);
  } catch {
    return undefined;
  }
  if (!path || !isMarkdown(path)) return undefined;
  const target = segments([dirname(from), path].filter(Boolean).join('/')).join('/');
  return relative(dirname(sharedDocPath), target);
}
