// Test helpers: an in-memory transport, keys imported from fixed values, and the instance's side of
// the handshake, which the browser never runs (the instance is the Go side).
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { FrameSchema, InstanceHelloSchema } from '../protogen/shit/channel/v1/channel_pb';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { base64url, concat } from './bytes';

export { toHex } from './bytes';
import { exportPublicKey, generateECDHKey, importECDHPublicKey, PUBLIC_KEY_LENGTH } from './keys';
import { CHANNEL_PATTERN, HandshakeError, PAIRING_PATTERN, startHandshake, type Pattern } from './noise';
import { frame, initiate, newSession, PROTOCOL_VERSION, TransportClosedError, type Session, type Transport } from './session';

export function fromHex(s: string): Uint8Array {
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}

class Mailbox {
  private frames: Uint8Array[] = [];
  private waiting: { resolve: (f: Uint8Array) => void; reject: (err: Error) => void }[] = [];
  error: TransportClosedError | null = null;

  get closed(): boolean {
    return this.error !== null;
  }

  put(f: Uint8Array): void {
    const w = this.waiting.shift();
    if (w) w.resolve(f);
    else this.frames.push(f);
  }

  take(): Promise<Uint8Array> {
    if (this.error) return Promise.reject(this.error);
    const f = this.frames.shift();
    if (f) return Promise.resolve(f);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  close(err: TransportClosedError): void {
    if (this.error) return;
    this.error = err;
    for (const w of this.waiting.splice(0)) w.reject(err);
  }
}

export type PipeEnd = Transport & {
  readonly closed: boolean;
  // Closes both ends with a close code, as a WebSocket's peer does.
  closeWith(code: number): void;
};

// Two connected transports; closing either closes both, as a dropped connection does.
export function pipe(): [PipeEnd, PipeEnd] {
  const ab = new Mailbox();
  const ba = new Mailbox();
  const closeWith = (code?: number) => {
    const err = new TransportClosedError(code === undefined ? 'transport closed' : `transport closed (${code})`, code);
    ab.close(err);
    ba.close(err);
  };
  const end = (inbox: Mailbox, outbox: Mailbox): PipeEnd => ({
    send: async (f) => {
      if (outbox.error) throw outbox.error;
      outbox.put(f.slice());
    },
    receive: () => inbox.take(),
    close: () => closeWith(),
    closeWith,
    get closed() {
      return inbox.closed;
    },
  });
  return [end(ba, ab), end(ab, ba)];
}

// Closes the browser's end as the relay does when the instance isn't connected to it.
export function relayOffline(t: PipeEnd): void {
  t.closeWith(CloseCode.OFFLINE);
}

// Closes the browser's end as the relay does when the browser goes over one of its limits.
export function relayLimited(t: PipeEnd): void {
  t.closeWith(CloseCode.LIMITED);
}

// Imports a P-256 ECDH key pair from a 32-byte scalar and its public point, the private key
// non-extractable as a browser's own key is.
export async function importKeyPair(priv: Uint8Array, pub: Uint8Array): Promise<CryptoKeyPair> {
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: base64url(pub.subarray(1, 33)),
    y: base64url(pub.subarray(33)),
  };
  const alg = { name: 'ECDH', namedCurve: 'P-256' };
  return {
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: base64url(priv) }, alg, false, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('jwk', jwk, alg, true, []),
  };
}

export interface Accepted {
  session: Session;
  // The DeviceHello the device sent.
  hello: Uint8Array;
  // The static key the device handshook with.
  deviceKey: Uint8Array;
}

// Runs a new device's handshake against an instance that speaks instanceVersion, and returns how
// the device's side ended (an error, or its session) and its end of the transport.
export async function handshakeWithVersion(
  instanceVersion: number,
): Promise<{ device: PromiseSettledResult<Session>; deviceEnd: PipeEnd }> {
  const key = await generateECDHKey();
  const instanceKey = await generateECDHKey();
  const [deviceEnd, instanceEnd] = pipe();
  const [device] = await Promise.allSettled([
    initiate(deviceEnd, key, await exportPublicKey(instanceKey.publicKey)),
    respond(instanceEnd, instanceKey, await generateECDHKey(), instanceVersion),
  ]);
  return { device, deviceEnd };
}

// The instance's side of the handshake over t, with s its static key, e its ephemeral key, and the
// protocol version it speaks. With psk, it is a pairing's handshake, or that of psk's pattern, with the
// link's secret, answered with welcome. On failure it closes t without answering, as the instance does when it can't
// read the initiation.
export async function respond(
  t: Transport,
  s: CryptoKeyPair,
  e: CryptoKeyPair,
  version = PROTOCOL_VERSION,
  psk?: { secret: Uint8Array; welcome: Uint8Array; pattern?: Pattern },
): Promise<Accepted> {
  try {
    const welcome = psk?.welcome ?? toBinary(InstanceHelloSchema, create(InstanceHelloSchema, { protocolVersion: version }));
    const { sym, hello, deviceKey, response } = await answer(t, s, e, welcome, psk && { pattern: PAIRING_PATTERN, ...psk });
    await t.send(response);
    return { session: await newSession(t, sym, false), hello, deviceKey };
  } catch (err) {
    t.close();
    throw err;
  }
}

// The instance's answer to a browser it hasn't paired, over t: the handshake's response saying so, then
// a close. Returns the response's frame.
export async function answerNotPaired(
  t: Transport,
  s: CryptoKeyPair,
  e?: CryptoKeyPair,
  version = PROTOCOL_VERSION,
): Promise<Uint8Array> {
  try {
    const hello = toBinary(InstanceHelloSchema, create(InstanceHelloSchema, { protocolVersion: version, notPaired: true }));
    const { response } = await answer(t, s, e ?? (await generateECDHKey()), hello);
    await t.send(response);
    return response;
  } finally {
    t.close();
  }
}

// Reads the device's initiation from t as the instance with static key s, and writes the response with
// e and payload, with psk the secret of a pairing or a join and its pattern.
async function answer(
  t: Transport,
  s: CryptoKeyPair,
  e: CryptoKeyPair,
  payload: Uint8Array,
  psk?: { secret: Uint8Array; pattern: Pattern },
) {
  const sym = await startHandshake(await exportPublicKey(s.publicKey), psk?.pattern ?? CHANNEL_PATTERN);
  const f = fromBinary(FrameSchema, await t.receive());
  if (f.kind.case !== 'handshakeInitiation') throw new HandshakeError('expected the handshake initiation');
  const msg = f.kind.value;
  const reRaw = msg.subarray(0, PUBLIC_KEY_LENGTH);
  const re = await importECDHPublicKey(reRaw);
  await sym.mixHash(reRaw);
  if (psk) await sym.mixKey(reRaw);
  await sym.mixDH(s.privateKey, re);
  const staticEnd = 2 * PUBLIC_KEY_LENGTH + 16;
  let deviceKey: Uint8Array;
  try {
    deviceKey = await sym.decryptAndHash(msg.subarray(PUBLIC_KEY_LENGTH, staticEnd));
  } catch {
    throw new HandshakeError('the device static key failed to decrypt');
  }
  const rs = await importECDHPublicKey(deviceKey);
  await sym.mixDH(s.privateKey, rs);
  const hello = await sym.decryptAndHash(msg.subarray(staticEnd));
  const ePub = await exportPublicKey(e.publicKey);
  await sym.mixHash(ePub);
  if (psk) await sym.mixKey(ePub);
  await sym.mixDH(e.privateKey, re);
  await sym.mixDH(e.privateKey, rs);
  if (psk) await sym.mixKeyAndHash(psk.secret);
  const sealed = await sym.encryptAndHash(payload);
  return { sym, hello, deviceKey, response: frame({ case: 'handshakeResponse', value: concat(ePub, sealed) }) };
}
