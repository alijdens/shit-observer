// Test helpers for pages that move to their instance's line (lineMove.ts).
import { onTestFinished, vi } from 'vitest';

import { MOVED_TO, navigation, takeMoveMark } from './lineMove';

// Puts the window at url, as the app's router does, and returns what catches the moves the page makes
// from there. With moved, the page at url was opened by a move, which another line's app made.
export function at(url: string, moved = false) {
  const go = navigation.go;
  onTestFinished(() => {
    navigation.go = go;
    history.replaceState(null, '', '/');
    sessionStorage.clear();
    takeMoveMark();
  });
  history.replaceState(null, '', url);
  if (moved) {
    sessionStorage.setItem(MOVED_TO, location.pathname + location.search);
    takeMoveMark();
  }
  const moves = vi.fn<(url: string) => void>();
  navigation.go = moves;
  return moves;
}
