// The path every page and file of the app is under, /v/<its line>/, its line being the protocol number
// it speaks. The router's paths are below it.
export const APP_BASE: string = import.meta.env.BASE_URL;

// The path on the origin of the router's path page, such as /pair.
export function appPath(page: string): string {
  return APP_BASE + page.replace(/^\//, '');
}

// The paths App routes to a page, as the service worker matches a navigation's path and query: the home
// page, the pair page, the page a share link opens and a review. Every other path, the endpoints among them, isn't the app's.
export const APP_PAGES = [new RegExp(`^${APP_BASE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?:(?:pair|join|i/[^/?]+/r/[^/?]+)/?)?(?:\\?.*)?$`)];

// A review link's query says what to open on load: a thread, by its id, the thread holding a comment, by
// the comment's id, a passage comments link, by its id, or the doc's changes since the version last shown on
// this browser.
export const THREAD_PARAM = 'thread';
export const COMMENT_PARAM = 'comment';
export const PASSAGE_PARAM = 'passage';
export const CHANGES_PARAM = 'changes';

// Its fragment, which browsers never send (reviewAddress.ts), may open another file: a link (the link as written) in a file (from, as an answer gave its path),
// shown once OpenFile answers at the path it answered (file), or, with a shit without OpenFile, a linked
// doc's path relative to the shared doc's folder (doc).
export const LINK_PARAM = 'link';
export const FROM_PARAM = 'from';
export const FILE_PARAM = 'file';
export const DOC_PARAM = 'doc';

export type ReviewOpening ={ thread: bigint } | 'changes';

// The review's page on the app's origin, opening a thread or the doc's changes when asked.
export function reviewPath(instance: string, review: string, opening?: ReviewOpening): string {
  const path = `/i/${encodeURIComponent(instance)}/r/${encodeURIComponent(review)}`;
  if (opening === 'changes') return `${path}?${CHANGES_PARAM}`;
  if (opening) return `${path}?${THREAD_PARAM}=${opening.thread}`;
  return path;
}

// The event on the window that has the open review show who asks to join, once a notification of it is tapped:
// what would cover its bar closes.
export const SHOW_WHO_ASKS = 'show-who-asks';
