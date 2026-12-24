// The browser's side of pairing with an instance: the link `shit pair` prints carries the instance's key
// and a one-time secret in its fragment, which the browser never sends anywhere; the handshake mixes the
// secret in, and the browser shows a 4-digit code derived from both ends' keys and the secret, which the
// owner confirms where the agent runs.
// The Go side is internal/channel/pairing.go.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { anyIs, anyUnpack, EmptySchema } from '@bufbuild/protobuf/wkt';

import {
  FrameSchema,
  PairingApprovedSchema,
  PairingDeniedSchema,
  PairingHelloSchema,
  PairingRefusedSchema,
  PairingWelcomeSchema,
  type Frame,
  type PairingRefused_Reason,
} from '../protogen/shit/channel/v1/channel_pb';
import { base64url, concat, source, utf8 } from './bytes';
import { exportPublicKey, generateECDHKey, PUBLIC_KEY_LENGTH } from './keys';
import { HandshakeError, Initiator, PAIRING_PATTERN } from './noise';
import {
  frame,
  newSession,
  PROTOCOL_VERSION,
  relayClosedOr,
  TransportClosedError,
  VersionMismatchError,
  type Session,
  type Transport,
} from './session';

export const SECRET_LENGTH = 32;

const OFFER_ID_CONTEXT = utf8('S.H.I.T. pairing offer\0');
const CODE_CONTEXT = utf8('S.H.I.T. pairing code\0');

// The link's fragment isn't an instance key and a secret.
export class InvalidPairingLinkError extends Error {
  name = 'InvalidPairingLinkError';
}

export interface PairingLink {
  instanceKey: Uint8Array;
  secret: Uint8Array;
}

// A pairing link's fragment: the instance key, then the secret, as unpadded base64url.
export function pairingFragment(link: PairingLink): string {
  return base64url(concat(link.instanceKey, link.secret));
}

// Reads a pairing link's fragment, with or without its '#'.
export function parsePairingFragment(fragment: string): PairingLink {
  const s = fragment.replace(/^#/, '');
  let raw: Uint8Array;
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
    raw = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  } catch {
    throw new InvalidPairingLinkError('the link is damaged');
  }
  if (raw.length !== PUBLIC_KEY_LENGTH + SECRET_LENGTH) throw new InvalidPairingLinkError('the link is incomplete');
  return { instanceKey: raw.slice(0, PUBLIC_KEY_LENGTH), secret: raw.slice(PUBLIC_KEY_LENGTH) };
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', source(concat(...parts))));
}

// What the browser names the offer by in the handshake: a hash of its secret, which doesn't reveal it.
export async function pairingOfferId(secret: Uint8Array): Promise<Uint8Array> {
  return (await sha256(OFFER_ID_CONTEXT, secret)).slice(0, 16);
}

// The code the browser shows: 4 decimal digits, leading zeros kept, of a hash over the instance's key, the
// browser's static ECDH key and the secret. A key swapped between the two ends changes it.
export async function pairingCode(instanceKey: Uint8Array, browserKey: Uint8Array, secret: Uint8Array): Promise<string> {
  const h = await sha256(CODE_CONTEXT, instanceKey, browserKey, secret);
  return String(new DataView(h.buffer).getUint32(0) % 10000).padStart(4, '0');
}

export interface Pairing {
  session: Session;
  // Shown to the owner as plain text.
  instanceName: string;
  code: string;
}

// Runs the browser's side of a pairing handshake over t, with key the browser's static ECDH key and
// description what it says it is, and sends the first sealed message, which shows the instance the
// browser holds the secret. On failure it closes t; an offer that is unknown, expired or ended, or a link
// that was tampered with, fails it with a HandshakeError or a closed transport, and a close with one of
// the relay's codes with a RelayClosedError, such as InstanceOfflineError.
export async function initiatePairing(
  t: Transport,
  key: CryptoKeyPair,
  link: PairingLink,
  description: string,
  e?: CryptoKeyPair,
): Promise<Pairing> {
  try {
    const hello = toBinary(
      PairingHelloSchema,
      create(PairingHelloSchema, { offer: await pairingOfferId(link.secret), protocolVersion: PROTOCOL_VERSION, description }),
    );
    const hs = await Initiator.start(key, link.instanceKey, PAIRING_PATTERN, link.secret);
    await t.send(frame({ case: 'handshakeInitiation', value: await hs.writeInitiation(e ?? (await generateECDHKey()), hello) }));
    let response: Frame;
    try {
      response = fromBinary(FrameSchema, await t.receive());
    } catch (err) {
      if (err instanceof TransportClosedError) throw err;
      throw new HandshakeError(`frame: ${err}`);
    }
    if (response.kind.case !== 'handshakeResponse') throw new HandshakeError('expected the handshake response');
    const payload = await hs.readResponse(response.kind.value);
    let welcome;
    try {
      welcome = fromBinary(PairingWelcomeSchema, payload);
    } catch (err) {
      throw new HandshakeError(`pairing welcome: ${err}`);
    }
    if (welcome.protocolVersion !== PROTOCOL_VERSION) {
      throw new VersionMismatchError(PROTOCOL_VERSION, welcome.protocolVersion);
    }
    const session = await newSession(t, hs.sym, true);
    await session.send(EmptySchema, create(EmptySchema));
    const code = await pairingCode(link.instanceKey, await exportPublicKey(key.publicKey), link.secret);
    return { session, instanceName: welcome.instanceName, code };
  } catch (err) {
    t.close();
    throw relayClosedOr(err);
  }
}

// How the instance answered a pending request.
export type PairingOutcome =
  | { kind: 'approved' }
  | { kind: 'denied' }
  | { kind: 'refused'; reason: PairingRefused_Reason };

// Waits for the one sealed message the instance sends after the handshake, then closes the session. It
// rejects when the session ends first, or the message is none of the outcomes.
export async function pairingOutcome(session: Session): Promise<PairingOutcome> {
  try {
    const m = await session.receive();
    if (anyIs(m, PairingApprovedSchema)) return { kind: 'approved' };
    if (anyIs(m, PairingDeniedSchema)) return { kind: 'denied' };
    const refused = anyUnpack(m, PairingRefusedSchema);
    if (refused) return { kind: 'refused', reason: refused.reason };
    throw new Error(`unexpected pairing outcome ${m.typeUrl}`);
  } finally {
    session.close();
  }
}
