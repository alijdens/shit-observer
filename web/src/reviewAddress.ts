// A review page's place: its address after the path. The query names a thread, a comment, a passage or the doc's changes.
// What names a file is in the fragment, which a browser never sends, since a path can say something of the
// project and our server and Cloudflare see the rest of the address.
import { parsePath } from 'react-router';

import { APP_BASE, DOC_PARAM, FILE_PARAM, FROM_PARAM, LINK_PARAM } from './appPages';

const FILE_PARAMS = [FROM_PARAM, LINK_PARAM, FILE_PARAM, DOC_PARAM];

// A link to a heading is a fragment too (#file, #from), but its = is always encoded.
const NAMES_FILE = new RegExp(`^#(?:${FILE_PARAMS.join('|')})=`);

// What a fragment says of the file to show; empty for none, as in a link to a heading.
export function fileParams(hash: string): URLSearchParams {
  return new URLSearchParams(NAMES_FILE.test(hash) ? hash.slice(1) : '');
}

// The place with query's names in its query and file's, which say what file it shows, in its fragment.
export function placeOf(file: Record<string, string>, query: Record<string, string> = {}): string {
  const q = new URLSearchParams(query).toString();
  const f = new URLSearchParams(file).toString();
  return (q && `?${q}`) + (f && `#${f}`);
}

// place with what names a file moved from its query to its fragment, for one from before they were there.
export function withPathsInFragment(place: string): string {
  const { search = '', hash = '' } = parsePath(place);
  const query = new URLSearchParams(search);
  const file = new URLSearchParams();
  for (const name of FILE_PARAMS) {
    const value = query.get(name);
    if (value !== null) file.set(name, value);
    query.delete(name);
  }
  if (file.size === 0) return place;
  const q = query.toString();
  return (q && `?${q}`) + (NAMES_FILE.test(hash) ? hash : `#${file}`);
}

const REVIEW = /^i\/[^/]+\/r\/[^/]+\/?$/;

// Moves the paths in the query of the window's address to its fragment, in the same history entry. Runs before
// the router reads the address, as the app loads and as Back or Forward comes to an entry from before.
export function movePathsToFragment(): void {
  const { pathname, search, hash } = window.location;
  if (!pathname.startsWith(APP_BASE) || !REVIEW.test(pathname.slice(APP_BASE.length))) return;
  const place = withPathsInFragment(search + hash);
  if (place !== search + hash) window.history.replaceState(window.history.state, '', pathname + place);
}
