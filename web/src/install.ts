import { useSyncExternalStore } from 'react';

import { appPath } from './appPages';
import { wide } from './viewer/wide';

// Chrome's offer to install the page as an app, which TypeScript's DOM types don't have.
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
}

/** How a browser installs the app: through Chrome's own dialog, or by the owner's Share, then Add to
 * Home Screen, on iOS Safari. */
export type InstallWay = 'prompt' | 'share';

const SUGGESTED = 'shit.install-suggested';

/** The router state a pairing opens a shared doc's review with, so the review makes the suggestion. */
export const AFTER_PAIRING = { suggestInstall: true };

let offer: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Keeps Chrome's offer to install the app, which it makes once early in a page's life, until the
 * suggestion after pairing uses it. Called once, at load. */
export function catchInstallOffer() {
  window.addEventListener('beforeinstallprompt', (e) => {
    // Chrome's own bar would suggest it as well, so it's held back only on a page that may still make
    // ours: a pairing, on a phone's tab, in a browser not suggested yet.
    if (location.pathname === appPath('/pair') && phoneTab() && !wasSuggested()) e.preventDefault();
    offer = e as BeforeInstallPromptEvent;
    changed();
  });
  window.addEventListener('appinstalled', () => {
    offer = null;
    changed();
  });
}

/** Opens Chrome's install dialog, which an offer can do once. */
export function promptInstall() {
  void offer?.prompt().catch(() => {});
  offer = null;
  changed();
}

/** How this browser can install the app, when it's a phone's browser tab that can; null otherwise. */
export function useInstallWay(): InstallWay | null {
  return useSyncExternalStore(subscribe, installWay);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function installWay(): InstallWay | null {
  if (!phoneTab()) return null;
  if (offer) return 'prompt';
  if (isIPhoneSafari(navigator.userAgent)) return 'share';
  return null;
}

// A browser tab, not the installed app, on a narrow touch screen.
function phoneTab() {
  const media = (q: string) => typeof window.matchMedia === 'function' && window.matchMedia(q).matches;
  if (wide() || !media('(pointer: coarse)')) return false;
  return !media('(display-mode: standalone)') && !(navigator as { standalone?: boolean }).standalone;
}

// Other iPhone browsers say Safari too, and put Add to Home Screen elsewhere, if anywhere.
function isIPhoneSafari(ua: string) {
  return /iPhone|iPod/.test(ua) && /Safari\//.test(ua) && !/(CriOS|FxiOS|EdgiOS|OPiOS|GSA|DuckDuckGo)\//.test(ua);
}

/** Whether this browser was suggested to install the app; a browser that can't remember it counts as
 * suggested, so it isn't suggested on every pairing. */
export function wasSuggested(): boolean {
  try {
    return localStorage.getItem(SUGGESTED) !== null;
  } catch {
    return true;
  }
}

export function markSuggested() {
  try {
    localStorage.setItem(SUGGESTED, '1');
  } catch {
    // wasSuggested says so already.
  }
}
