import { vi } from 'vitest';

import { followBreakpoints } from './breakpoints';

export const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
export const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

/** Makes the page a browser tab on a phone (narrow, touch), or the installed app, or a tab on a wider or
 * non-touch screen, with the given user agent. */
export function onDevice({ narrow = true, touch = true, installed = false, ua = ANDROID_CHROME } = {}) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches:
      (q.startsWith('(min-width:') && !narrow) ||
      (q === '(pointer: coarse)' && touch) ||
      (q === '(display-mode: standalone)' && installed),
    addEventListener() {},
    removeEventListener() {},
  }));
  followBreakpoints(document, 1);
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
}

/** Fires Chrome's offer to install the app, and returns its prompt. */
export function offerInstall() {
  const prompt = vi.fn(async () => ({ outcome: 'accepted' }));
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt });
  window.dispatchEvent(event);
  return { prompt, event };
}
