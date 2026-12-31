// The name this browser's user gives in the reviews shared with them, kept for the next one.
import { MAX_PERSON_NAME } from './api/threads';

const KEY = 'shit.guest-name';

// The page's own copy, for a browser that gives it no storage.
let kept: string | undefined;

export function guestName(): string | undefined {
  let name = kept;
  try {
    name = localStorage.getItem(KEY) ?? kept;
  } catch {
    // The page's own copy, then.
  }
  return name !== undefined && nameProblem(name) === undefined ? name : undefined;
}

export function keepGuestName(name: string) {
  try {
    localStorage.setItem(KEY, name);
    kept = undefined;
  } catch {
    kept = name;
  }
}

// What an instance takes in no name: control and direction-changing characters, line separators, and half a
// character (PersonName in internal/config/ownername.go).
const REFUSED = /[\p{Cc}\p{Bidi_Control}\p{Cs}\u2028\u2029\uFFFD]/u;

/** Why name, without the spaces around it, can't be a person's, or undefined when it can. */
export function nameProblem(name: string): string | undefined {
  if (name === '') return 'Type your name first.';
  if (REFUSED.test(name)) return 'This name has characters that don’t show. Type it without them.';
  if ([...name].length > MAX_PERSON_NAME) return `A name has at most ${MAX_PERSON_NAME} characters.`;
  return undefined;
}
