// Keyboard shortcuts the viewer and the doc's frame share, as a Mac and anything else spell them.

export function isMac(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

// Comments on the doc's selection, as Google Docs does. Matched by the key's place, not its character:
// Option on a Mac, and AltGr (Ctrl+Alt) on some layouts elsewhere, turn M into another character.
export function isCommentShortcut(e: KeyboardEvent): boolean {
  if (e.code !== 'KeyM' || !e.altKey || e.shiftKey) return false;
  return isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

// How the comment shortcut shows, and its aria-keyshortcuts.
export function commentShortcut(): { hint: string; keys: string } {
  return isMac() ? { hint: '⌘⌥M', keys: 'Meta+Alt+M' } : { hint: 'Ctrl+Alt+M', keys: 'Control+Alt+M' };
}

// Opens the block holding the selection or caret for editing, by the key's character as the steps below are.
export function isEditShortcut(e: KeyboardEvent): boolean {
  return e.key === 'e' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

// Takes the doc to the open thread's passage, by the key's character as the steps below are.
export function isPassageShortcut(e: KeyboardEvent): boolean {
  return e.key === 'g' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

// Puts the caret in the open thread's reply box, by the key's character too.
export function isReplyShortcut(e: KeyboardEvent): boolean {
  return e.key === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}

// A step to the next or previous thread, or with unread to the next or previous one with an unseen reply.
export interface Step {
  to: 'next' | 'previous';
  unread: boolean;
}

// Steps to the next thread (j) or the previous one (k), as Gmail and GitHub do, and to the next unread
// one (n) or the previous (Shift+n). By the key's character: a layout that has no J, K or N there has no
// shortcut.
export function stepShortcut(e: KeyboardEvent): Step | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey) return undefined;
  if (e.shiftKey) return e.key === 'N' ? { to: 'previous', unread: true } : undefined;
  if (e.key === 'n') return { to: 'next', unread: true };
  return e.key === 'j' ? { to: 'next', unread: false } : e.key === 'k' ? { to: 'previous', unread: false } : undefined;
}
