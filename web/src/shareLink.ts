// The share link a tab opened, while it joins. Its secret
// leaves the address and the history as the page reads it, so the tab's own storage holds it until the owner
// answered: a reload goes on where it was.

const KEY = 'shit.share-link';

/** What a waiting page shows, which a reload shows again before the instance answers. */
export interface Waiting {
  code: string;
  ownerName?: string;
  /** The name the browser asked under, unset when it kept none. */
  name?: string;
}

export interface KeptLink {
  // The link's fragment, with its '#'.
  fragment: string;
  waiting?: Waiting;
}

// The page's own copy, for a browser that gives it no storage.
let kept: KeptLink | undefined;

export function keepLink(link: KeptLink) {
  kept = link;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(link));
  } catch {
    // A reload then says that the link doesn't work, and opening it again does.
  }
}

export function keptLink(): KeptLink | undefined {
  try {
    const stored = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as KeptLink | null;
    if (typeof stored?.fragment === 'string') return stored;
  } catch {
    // Not one this app wrote.
  }
  return kept;
}

export function dropLink() {
  kept = undefined;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was stored either.
  }
}
