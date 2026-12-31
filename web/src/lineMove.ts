import { APP_BASE } from './appPages';

// On a version mismatch the page moves to the same path under the line its instance speaks: the page and
// the instance settle the line between them, and the server serves that line's app or says it doesn't
// have it. A page that was moved and meets another mismatch stays and
// says so instead of moving again, so nothing moves round in a loop.

// The path and query a move went to, in the tab's session storage, which the lines share, until the page
// there takes it as it loads. Not the fragment, which may hold a pairing link's secret.
export const MOVED_TO = 'shit-moved-to';

let arrived = false;

// What a move does: the moved page takes this one's place in the history. Tests replace it.
export const navigation = { go: (url: string) => location.replace(url) };

/** Takes the mark a move left for this page, as it loads (main.tsx): the page was moved here if it is
 * where the move went. */
export function takeMoveMark(): void {
  let to: string | null = null;
  try {
    to = sessionStorage.getItem(MOVED_TO);
    sessionStorage.removeItem(MOVED_TO);
  } catch {
    // Without storage no move was marked, and none is made.
  }
  arrived = to !== null && to === location.pathname + location.search;
}

/** Moves the page to the same path, query and fragment under line, its instance's, and returns true. hash is
 * the fragment to take there when the page took its own out of the address. A page that was moved here stays
 * and returns false, as does one that can't mark its move or isn't under its line's path. */
export function moveToLine(line: number, hash = location.hash): boolean {
  const { pathname, search } = location;
  if (arrived || !Number.isSafeInteger(line) || line < 1 || !pathname.startsWith(APP_BASE)) return false;
  const path = `/v/${line}/${pathname.slice(APP_BASE.length)}`;
  try {
    sessionStorage.setItem(MOVED_TO, path + search);
  } catch {
    return false;
  }
  navigation.go(path + search + hash);
  return true;
}
