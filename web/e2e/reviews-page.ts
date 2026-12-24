// What reviews.spec.ts runs in the page: the app's client of the review endpoints, over a session to the
// daemon. Results are plain values, which page.evaluate can return.
import { Client, RequestError } from '../src/api/client';
import { getDocVersion, listDocVersions, subscribeReview, type ReviewEvent, type ReviewSubscription } from '../src/api/reviews';
import { exportPublicKey, generateECDHKey, instanceId } from '../src/channel/keys';
import { initiate } from '../src/channel/session';
import { channelURL, openWebSocket } from '../src/channel/websocket';
import { ErrorCode } from '../src/protogen/shit/app/v1/envelope_pb';

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

let key: CryptoKeyPair;
let client: Client;
let sub: ReviewSubscription;
const received: ReviewEvent[] = [];
let wake: () => void = () => {};

const reviews = {
  // Generates the browser's static key and returns its public key, base64.
  async generateKey(): Promise<string> {
    key = await generateECDHKey();
    return b64(await exportPublicKey(key.publicKey));
  },

  async connect(instanceKey: string): Promise<void> {
    client = await Client.open(unb64(instanceKey));
    const session = await initiate(await openWebSocket(channelURL(await instanceId(unb64(instanceKey)))), key, unb64(instanceKey));
    void client.serve(session);
  },

  async subscribe(review: string) {
    sub = await subscribeReview(client, review);
    sub.listen((e) => {
      received.push(e);
      wake();
    });
    const s = sub.snapshot!;
    return { revision: Number(s.revision), docPath: s.docPath, version: Number(s.doc?.number), content: s.doc?.content };
  },

  // The code the instance refuses a subscription to the review with.
  async subscribeRefusal(review: string): Promise<string> {
    try {
      await (await subscribeReview(client, review)).close();
    } catch (err) {
      if (err instanceof RequestError) return ErrorCode[err.code];
      throw err;
    }
    throw new Error(`subscribing to ${review} succeeded`);
  },

  // The next event the subscription delivers.
  async nextEvent() {
    while (received.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    const e = received.shift()!;
    return {
      kind: e.kind,
      revision: Number(e.revision),
      version: e.kind === 'docChanged' ? Number(e.doc.number) : undefined,
      content: e.kind === 'docChanged' ? e.doc.content : undefined,
      listening: e.kind === 'listeningChanged' ? e.listening : undefined,
    };
  },

  async versions(review: string): Promise<number[]> {
    return (await listDocVersions(client, review)).map((v) => Number(v.number));
  },

  async version(review: string, number: number): Promise<string> {
    return (await getDocVersion(client, review, BigInt(number))).content;
  },

  async unsubscribe(): Promise<void> {
    await sub.close();
  },
};

export type Reviews = typeof reviews;

declare global {
  interface Window {
    reviews: Reviews;
  }
}

window.reviews = reviews;
