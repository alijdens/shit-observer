// What viewer.spec.ts runs in the page to pair the app itself: the app's static key, and pinning the
// instance key `shit dev pair` printed, as the pairing page does.
import { browserKey, exportPublicKey, pinInstance } from '../src/channel/keys';

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const appPairing = {
  // The app's static public key, base64.
  async key(): Promise<string> {
    return b64(await exportPublicKey((await browserKey()).publicKey));
  },

  async pin(instanceKey: string): Promise<void> {
    await pinInstance({ key: unb64(instanceKey), name: 'e2e' });
  },
};

export type AppPairing = typeof appPairing;

declare global {
  interface Window {
    appPairing: AppPairing;
  }
}

window.appPairing = appPairing;
