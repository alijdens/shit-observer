// What channel.spec.ts runs in the page, bundled and served from the daemon's origin so it runs under
// the app's security policy.
import { create } from '@bufbuild/protobuf';
import { anyUnpack, StringValueSchema } from '@bufbuild/protobuf/wkt';

import { exportPublicKey, generateECDHKey, instanceId } from '../src/channel/keys';
import { initiate } from '../src/channel/session';
import { channelURL, openWebSocket } from '../src/channel/websocket';
import { DeliverySchema } from '../src/protogen/shit/channel/v1/channel_pb';

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

let key: CryptoKeyPair;

const channel = {
  // Generates the device's static key and returns its public key, base64.
  async generateKey(): Promise<string> {
    key = await generateECDHKey();
    return b64(await exportPublicKey(key.publicKey));
  },

  // Opens a session to the daemon, sends text and returns the text of the first delivery the daemon sends.
  async exchange(instanceKey: string, text: string): Promise<string> {
    const session = await initiate(await openWebSocket(channelURL(await instanceId(unb64(instanceKey)))), key, unb64(instanceKey));
    try {
      await session.send(StringValueSchema, create(StringValueSchema, { value: text }));
      const delivery = anyUnpack(await session.receive(), DeliverySchema);
      return anyUnpack(delivery!.message!, StringValueSchema)!.value;
    } finally {
      session.close();
    }
  },
};

export type Channel = typeof channel;

declare global {
  interface Window {
    channel: Channel;
  }
}

window.channel = channel;
