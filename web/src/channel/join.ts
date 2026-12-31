// The browser's side of a join: a share link carries what a pairing link does, with a share's secret, and a
// browser that opened it runs a handshake that proves it holds the secret and its own key, then asks one
// question and gets one answer.
// The Go side is internal/channel/join.go.
import { create, toBinary } from '@bufbuild/protobuf';
import { anyUnpack } from '@bufbuild/protobuf/wkt';

import {
  JoinAnswer_Standing,
  JoinAnswerSchema,
  JoinHelloSchema,
  JoinQuestionSchema,
  JoinWelcomeSchema,
} from '../protogen/shit/channel/v1/join_pb';
import { utf8 } from './bytes';
import { generateECDHKey } from './keys';
import { Initiator, JOIN_PATTERN } from './noise';
import { sha256, type PairingLink } from './pairing';
import { exchange, newSession, PROTOCOL_VERSION, relayClosedOr, VersionMismatchError, type Transport } from './session';

const SHARE_ID_CONTEXT = utf8('S.H.I.T. share\0');

// What the browser names the share by in the handshake: a hash of its secret, which doesn't reveal it.
export async function shareId(secret: Uint8Array): Promise<Uint8Array> {
  return (await sha256(SHARE_ID_CONTEXT, secret)).slice(0, 16);
}

// Where a browser that opened a share link stands. unknown: a standing this app doesn't know, which a newer shit
// of its line may send.
export type JoinStanding = 'not_asked' | 'waiting' | 'in' | 'denied' | 'full' | 'too_many_waiting' | 'unknown';

const STANDINGS: ReadonlyMap<JoinAnswer_Standing, JoinStanding> = new Map([
  [JoinAnswer_Standing.NOT_ASKED, 'not_asked'],
  [JoinAnswer_Standing.WAITING, 'waiting'],
  [JoinAnswer_Standing.IN, 'in'],
  [JoinAnswer_Standing.DENIED, 'denied'],
  [JoinAnswer_Standing.FULL, 'full'],
  [JoinAnswer_Standing.TOO_MANY_WAITING, 'too_many_waiting'],
]);

export function joinStanding(s: JoinAnswer_Standing): JoinStanding {
  return STANDINGS.get(s) ?? 'unknown';
}

// What the instance says of whose review it is.
interface Owner {
  // Plain text.
  ownerName: string;
  // Whether the owner is asked about each guest; when not, asking lets the browser in at once.
  asksOwner: boolean;
}

export type JoinResult =
  // Too many browsers are joining at once: joining again in a moment may work.
  | { kind: 'busy' }
  // code is of this browser's asking, which the owner sees beside its name.
  | ({ kind: 'waiting'; code: string } & Owner)
  // review is the review's handle.
  | ({ kind: 'in'; review: string } & Owner)
  | ({ kind: Exclude<JoinStanding, 'waiting' | 'in'> } & Owner);

// Joins over t, which it closes, with key the browser's static ECDH key and link what the share link carries,
// and returns where the browser stands. With name, it asks to be let in under it; asking again while it waits
// changes the name.
//
// An instance gives no answer to a link that names no review it shares, whether it never did or sharing it
// stopped: the relay closes the transport, a RelayClosedError whose code is PROTOCOL_ERROR. A link that was
// tampered with fails with that or a HandshakeError, an instance on another protocol version with a
// VersionMismatchError, and one that isn't connected with an InstanceOfflineError.
export async function join(t: Transport, key: CryptoKeyPair, link: PairingLink, name?: string, e?: CryptoKeyPair): Promise<JoinResult> {
  try {
    const hello = create(JoinHelloSchema, { share: await shareId(link.secret), protocolVersion: PROTOCOL_VERSION });
    const hs = await Initiator.start(key, link.instanceKey, JOIN_PATTERN, link.secret);
    const welcome = await exchange(t, hs, e ?? (await generateECDHKey()), toBinary(JoinHelloSchema, hello), JoinWelcomeSchema);
    if (welcome.protocolVersion !== PROTOCOL_VERSION) {
      throw new VersionMismatchError(PROTOCOL_VERSION, welcome.protocolVersion);
    }
    if (welcome.busy) return { kind: 'busy' };
    const session = await newSession(t, hs.sym, true);
    await session.send(JoinQuestionSchema, create(JoinQuestionSchema, { name }));
    const answer = anyUnpack(await session.receive(), JoinAnswerSchema);
    if (!answer) throw new Error('unexpected join answer');
    const { ownerName, asksOwner, code, review } = answer;
    const kind = joinStanding(answer.standing);
    switch (kind) {
      case 'waiting':
        return { kind, code, ownerName, asksOwner };
      case 'in':
        return { kind, review, ownerName, asksOwner };
      default:
        return { kind, ownerName, asksOwner };
    }
  } catch (err) {
    throw relayClosedOr(err);
  } finally {
    t.close();
  }
}
