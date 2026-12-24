// The review a browser that isn't paired was asked to open, kept in this browser so that the pairing
// page, likely in another tab, goes on to it once paired.

const KEY = 'shit.review-to-open';

// The instance's pairing offer lifetime: a review remembered longer ago than an offer can last is no
// longer what the owner pairs for.
export const REMEMBERED_FOR_MS = 15 * 60_000;

/** What a review's handle may hold, so that a path built from one is always a review's. */
export const REVIEW_HANDLE = /^[A-Za-z0-9_-]{1,64}$/;

export function rememberReview(instance: string, review: string) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ instance, review, at: Date.now() }));
  } catch {
    // The pairing page then ends on Paired, as without it.
  }
}

/** Forgets the remembered review, and returns its path if it is a recent one of instance. */
export function takeReview(instance: string): string | undefined {
  let stored;
  try {
    stored = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
  } catch {
    return undefined;
  }
  let m: unknown;
  try {
    m = JSON.parse(stored ?? 'null');
  } catch {
    return undefined;
  }
  if (typeof m !== 'object' || m === null) return undefined;
  const { instance: i, review, at } = m as Record<string, unknown>;
  if (i !== instance || typeof review !== 'string' || !REVIEW_HANDLE.test(review) || typeof at !== 'number') return undefined;
  const age = Date.now() - at;
  if (age < 0 || age > REMEMBERED_FOR_MS) return undefined;
  return `/i/${instance}/r/${review}`;
}
