// The browser's side of the end-to-end encrypted channel between a paired browser and an instance: the
// Noise IK handshake as the device, and the session that carries typed messages over any transport.
// The API mirrors the
// Go side's (internal/channel).
import { create, fromBinary, toBinary, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { anyPack, AnySchema, type Any } from '@bufbuild/protobuf/wkt';

import {
  DeviceHelloSchema,
  FrameSchema,
  InstanceHelloSchema,
  SealedSchema,
  type Frame,
} from '../protogen/shit/channel/v1/channel_pb';
import { ProtocolVersion } from '../protogen/shit/channel/v1/version_pb';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { concat } from './bytes';
import { generateECDHKey } from './keys';
import { aesKey, HandshakeError, Initiator, open, seal, type SymmetricState } from './noise';

// A received message was altered, replayed, reflected or out of order. The session ends.
export class RejectedError extends Error {
  name = 'RejectedError';
}

// The session was closed.
export class ClosedError extends Error {
  name = 'ClosedError';
}

// The protocol this side speaks, which both hellos carry.
export const PROTOCOL_VERSION: number = ProtocolVersion.CURRENT;

// The instance speaks another protocol version, so the two refuse to talk, and the page moves to the
// app of the instance's line (lineMove.ts).
export class VersionMismatchError extends Error {
  name = 'VersionMismatchError';

  constructor(
    readonly own: number,
    readonly instance: number,
  ) {
    super(`this page speaks protocol version ${own}, shit speaks ${instance}: update shit`);
  }
}

// The instance answered the handshake that it hasn't paired this browser: the owner removed it. Only
// the instance can write that answer, for this attempt alone, so it is the instance's own word.
// A connection closed without an answer says nothing.
export class NotPairedError extends Error {
  name = 'NotPairedError';
}

// The transport closed, from either end. code is the close code the peer gave, when the transport has
// them, as a WebSocket does.
export class TransportClosedError extends Error {
  name = 'TransportClosedError';

  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

// The relay closed the connection with one of its close codes.
// It says nothing of whether this browser is paired.
export class RelayClosedError extends Error {
  name = 'RelayClosedError';

  constructor(
    readonly code: CloseCode,
    message = `the relay closed the connection (${code})`,
  ) {
    super(message);
  }
}

// The relay closed the connection because the instance isn't connected to it: its machine sleeps, or
// its sandbox is gone.
export class InstanceOfflineError extends RelayClosedError {
  name = 'InstanceOfflineError';

  constructor() {
    super(CloseCode.OFFLINE, "shit isn't connected to the relay");
  }
}

// The relay closed the connection because this browser went over one of its limits, which it may share
// with other tabs and with devices behind the same network.
export class RelayLimitedError extends RelayClosedError {
  name = 'RelayLimitedError';

  constructor() {
    super(CloseCode.LIMITED, 'the relay is limiting this browser');
  }
}

// err as a RelayClosedError when it is the transport closing with one of the relay's close codes.
export function relayClosedOr(err: unknown): unknown {
  if (!(err instanceof TransportClosedError) || err.code === undefined) return err;
  switch (err.code) {
    case CloseCode.OFFLINE:
      return new InstanceOfflineError();
    case CloseCode.LIMITED:
      return new RelayLimitedError();
    case CloseCode.UNSPECIFIED:
      return err;
  }
  return err.code in CloseCode ? new RelayClosedError(err.code) : err;
}

// Carries frames between the two ends, in order and with their boundaries, such as a WebSocket or a
// relay connection. It needn't protect them: the session does. receive rejects once the transport is
// closed, from either end, with a TransportClosedError.
export interface Transport {
  send(frame: Uint8Array): Promise<void>;
  receive(): Promise<Uint8Array>;
  close(): void;
}

const DEVICE_TO_INSTANCE = 1;
const INSTANCE_TO_DEVICE = 2;
const MAX_SEQ = 2n ** 64n - 1n;

// One direction of a session.
interface Half {
  key: CryptoKey;
  dir: number;
  seq: bigint;
}

// A message's authenticated data: the connection id, the direction and the sequence number.
function associatedData(connectionId: Uint8Array, h: Half): Uint8Array {
  const tail = new Uint8Array(9);
  tail[0] = h.dir;
  new DataView(tail.buffer).setBigUint64(1, h.seq);
  return concat(connectionId, tail);
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export type SessionState = 'open' | 'closed';

// An established channel. Sends go out in the order they were called, and so do receives. Any error
// ends the session, closing its transport, since the next message's sequence number would no longer
// match; resending across connections is the job of delivery ids, not of the session.
export class Session {
  // Why the session ended, once it has.
  readonly closed: Promise<Error>;
  private error: Error | null = null;
  private resolveClosed!: (err: Error) => void;
  private sending: Promise<unknown> = Promise.resolve();
  private receiving: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly t: Transport,
    private readonly connId: Uint8Array,
    private readonly outgoing: Half,
    private readonly incoming: Half,
  ) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  // Identifies this connection to both ends: the handshake hash, which no other connection shares.
  get connectionId(): Uint8Array {
    return this.connId.slice();
  }

  get state(): SessionState {
    return this.error ? 'closed' : 'open';
  }

  // Sends message as a google.protobuf.Any, so the receiver learns its type.
  send<Desc extends DescMessage>(schema: Desc, message: MessageShape<Desc>): Promise<void> {
    const plaintext = toBinary(AnySchema, anyPack(schema, message));
    const p = this.sending.then(() => this.sendSealed(plaintext));
    this.sending = p.catch(() => {});
    return p;
  }

  private async sendSealed(plaintext: Uint8Array): Promise<void> {
    if (this.error) throw this.error;
    if (this.outgoing.seq === MAX_SEQ) throw this.end(new Error('sequence numbers exhausted'));
    const seq = this.outgoing.seq;
    const ad = associatedData(this.connId, this.outgoing);
    // A nonce is never used twice, even when the send fails.
    this.outgoing.seq++;
    let frame: Uint8Array;
    try {
      const ciphertext = await seal(this.outgoing.key, seq, plaintext, ad);
      frame = toBinary(
        FrameSchema,
        create(FrameSchema, { kind: { case: 'sealed', value: create(SealedSchema, { seq, ciphertext }) } }),
      );
    } catch (err) {
      throw this.end(asError(err));
    }
    if (this.error) throw this.error;
    try {
      await this.t.send(frame);
    } catch (err) {
      throw this.end(asError(err));
    }
  }

  // Returns the next message. It rejects any message that isn't the next one the peer sent on this
  // connection, unaltered.
  receive(): Promise<Any> {
    const p = this.receiving.then(() => this.receiveSealed());
    this.receiving = p.catch(() => {});
    return p;
  }

  private async receiveSealed(): Promise<Any> {
    if (this.error) throw this.error;
    let raw: Uint8Array;
    try {
      raw = await this.t.receive();
    } catch (err) {
      throw this.end(asError(err));
    }
    let frame: Frame;
    try {
      frame = fromBinary(FrameSchema, raw);
    } catch (err) {
      throw this.end(new RejectedError(`frame: ${err}`));
    }
    if (frame.kind.case !== 'sealed') throw this.end(new RejectedError('not a sealed message'));
    const { seq, ciphertext } = frame.kind.value;
    // Checked before decrypting only to tell replays and reordering apart; the nonce and the
    // authenticated data would reject them anyway.
    if (seq !== this.incoming.seq) {
      throw this.end(new RejectedError(`sequence number ${seq}, want ${this.incoming.seq}`));
    }
    let plaintext: Uint8Array;
    try {
      plaintext = await open(this.incoming.key, seq, ciphertext, associatedData(this.connId, this.incoming));
    } catch {
      throw this.end(new RejectedError('the message failed to decrypt'));
    }
    this.incoming.seq++;
    try {
      return fromBinary(AnySchema, plaintext);
    } catch (err) {
      throw this.end(new RejectedError(`payload: ${err}`));
    }
  }

  // Ends the session and closes its transport.
  close(): void {
    this.end(new ClosedError('session closed'));
  }

  // Records why the session ended, the first time, closes the transport, and returns err.
  private end(err: Error): Error {
    if (!this.error) {
      this.error = err;
      this.t.close();
      this.resolveClosed(err);
    }
    return err;
  }
}

// Derives both directions' keys from a completed handshake, the first Split key being the device's.
export async function newSession(t: Transport, sym: SymmetricState, initiator: boolean): Promise<Session> {
  const [k1, k2] = await sym.split();
  const toInstance: Half = { key: await aesKey(k1), dir: DEVICE_TO_INSTANCE, seq: 0n };
  const toDevice: Half = { key: await aesKey(k2), dir: INSTANCE_TO_DEVICE, seq: 0n };
  return initiator ? new Session(t, sym.h, toInstance, toDevice) : new Session(t, sym.h, toDevice, toInstance);
}

export function frame(kind: Frame['kind']): Uint8Array {
  return toBinary(FrameSchema, create(FrameSchema, { kind }));
}

// Sends the initiation of hs over t, with e and the payload hello, and returns the response's payload, a schema
// message.
export async function exchange<Desc extends DescMessage>(
  t: Transport,
  hs: Initiator,
  e: CryptoKeyPair,
  hello: Uint8Array,
  schema: Desc,
): Promise<MessageShape<Desc>> {
  await t.send(frame({ case: 'handshakeInitiation', value: await hs.writeInitiation(e, hello) }));
  const raw = await t.receive();
  let response: Frame;
  try {
    response = fromBinary(FrameSchema, raw);
  } catch (err) {
    throw new HandshakeError(`frame: ${err}`);
  }
  if (response.kind.case !== 'handshakeResponse') throw new HandshakeError('expected the handshake response');
  const payload = await hs.readResponse(response.kind.value);
  try {
    return fromBinary(schema, payload);
  } catch (err) {
    throw new HandshakeError(`${schema.typeName}: ${err}`);
  }
}

// Runs the device's side of the handshake over t, with key the device's static ECDH key, which the
// instance trusts it by, and instanceKey the instance key the device pinned at pairing. On failure it
// closes t; an instance on another protocol version fails it with VersionMismatchError, one that
// answers it hasn't paired this browser with NotPairedError, and a close with one of the relay's codes
// with a RelayClosedError, such as InstanceOfflineError.
export async function initiate(t: Transport, key: CryptoKeyPair, instanceKey: Uint8Array): Promise<Session> {
  return initiateWith(t, key, instanceKey, await generateECDHKey());
}

// initiate with a given ephemeral key, which only the test vectors fix, and protocol version, which
// only tests change.
export async function initiateWith(
  t: Transport,
  key: CryptoKeyPair,
  instanceKey: Uint8Array,
  e: CryptoKeyPair,
  version = PROTOCOL_VERSION,
): Promise<Session> {
  try {
    const hs = await Initiator.start(key, instanceKey);
    const hello = toBinary(DeviceHelloSchema, create(DeviceHelloSchema, { protocolVersion: version }));
    const instanceHello = await exchange(t, hs, e, hello, InstanceHelloSchema);
    if (instanceHello.protocolVersion !== version) throw new VersionMismatchError(version, instanceHello.protocolVersion);
    if (instanceHello.notPaired) throw new NotPairedError('shit answered that it hasn’t paired this browser');
    return await newSession(t, hs.sym, true);
  } catch (err) {
    t.close();
    throw relayClosedOr(err);
  }
}
