declare const __BUILD__: string;

// The build the script came from (vite.config.ts), the same for the page and the frame.
export const BUILD = __BUILD__;

// The worker serves the page from its precache until the owner takes a new version, but the frame, which
// it doesn't control, always comes from the server. A frame of another
// build means a new version is out, and the page may not speak the frame's messages: the worker fetches
// it, so the new version's offer shows (NewVersion.tsx).
export function checkFrameBuild(build: string): void {
  if (build === BUILD) return;
  void navigator.serviceWorker
    ?.getRegistration()
    .then((r) => r?.update())
    .catch(() => {});
}
