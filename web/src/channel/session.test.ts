// @vitest-environment node
import { create, fromBinary } from '@bufbuild/protobuf';
import { anyUnpack, StringValueSchema } from '@bufbuild/protobuf/wkt';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FrameSchema } from '../protogen/shit/channel/v1/channel_pb';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { exportPublicKey, generateECDHKey, PUBLIC_KEY_LENGTH } from './keys';
import { HandshakeError } from './noise';
import {
  ClosedError,
  initiate,
  InstanceOfflineError,
  NotPairedError,
  PROTOCOL_VERSION,
  RejectedError,
  RelayClosedError,
  RelayLimitedError,
  TransportClosedError,
  VersionMismatchError,
  type Session,
  type Transport,
} from './session';
import { answerNotPaired, handshakeWithVersion, pipe, respond, type PipeEnd } from './testing';

// The instance's transport, which can hold back what the instance sends so the test delivers it
// altered, twice or out of order.
class Tap implements Transport {
  held: Uint8Array[] | null = null;
  constructor(readonly raw: PipeEnd) {}
  send(f: Uint8Array): Promise<void> {
    if (!this.held) return this.raw.send(f);
    this.held.push(f);
    return Promise.resolve();
  }
  receive(): Promise<Uint8Array> {
    return this.raw.receive();
  }
  close(): void {
    this.raw.close();
  }
}

const text = (value: string) => create(StringValueSchema, { value });

async function received(s: Session): Promise<string> {
  return anyUnpack(await s.receive(), StringValueSchema)!.value;
}

async function connect() {
  const key = await generateECDHKey();
  const instanceKey = await generateECDHKey();
  const [deviceEnd, instanceEnd] = pipe();
  const tap = new Tap(instanceEnd);
  const [device, instance] = await Promise.all([
    initiate(deviceEnd, key, await exportPublicKey(instanceKey.publicKey)),
    respond(tap, instanceKey, await generateECDHKey()),
  ]);
  return { device, instance: instance.session, deviceEnd, tap };
}

// The instance's next messages, held back instead of sent.
async function hold(c: Awaited<ReturnType<typeof connect>>, ...messages: string[]): Promise<Uint8Array[]> {
  c.tap.held = [];
  for (const m of messages) await c.instance.send(StringValueSchema, text(m));
  return c.tap.held;
}

async function expectRejected(c: Awaited<ReturnType<typeof connect>>): Promise<void> {
  const err = await c.device.receive().catch((e) => e);
  expect(err).toBeInstanceOf(RejectedError);
  expect(c.device.state).toBe('closed');
  await expect(c.device.closed).resolves.toBe(err);
  expect(c.deviceEnd.closed).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('session', () => {
  it('sends concurrent calls one at a time, in call order', async () => {
    const c = await connect();
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt');
    const sealedBeforeSend: number[] = [];
    const send = c.deviceEnd.send;
    c.deviceEnd.send = (f) => {
      sealedBeforeSend.push(encrypt.mock.calls.length);
      return send(f);
    };
    await Promise.all([
      c.device.send(StringValueSchema, text('first')),
      c.device.send(StringValueSchema, text('second')),
    ]);
    // Each message is sealed only once the one before it is on the transport.
    expect(sealedBeforeSend).toEqual([1, 2]);
    expect(await received(c.instance)).toBe('first');
    expect(await received(c.instance)).toBe('second');
  });

  it('receives concurrent calls in order', async () => {
    const c = await connect();
    await c.instance.send(StringValueSchema, text('first'));
    await c.instance.send(StringValueSchema, text('second'));
    expect(await Promise.all([received(c.device), received(c.device)])).toEqual(['first', 'second']);
  });

  it('carries typed messages both ways, in order', async () => {
    const c = await connect();
    expect(c.device.connectionId).toEqual(c.instance.connectionId);
    await Promise.all([
      c.device.send(StringValueSchema, text('first')),
      c.device.send(StringValueSchema, text('second')),
    ]);
    expect(await received(c.instance)).toBe('first');
    expect(await received(c.instance)).toBe('second');
    await c.instance.send(StringValueSchema, text('reply'));
    expect(await received(c.device)).toBe('reply');
    expect(c.device.state).toBe('open');
  });

  it('rejects an altered message', async () => {
    const c = await connect();
    const [f] = await hold(c, 'hello');
    // The ciphertext is the frame's last field, so this flips a bit of its tag.
    const altered = f.slice();
    altered[altered.length - 1] ^= 1;
    expect(fromBinary(FrameSchema, altered).kind.case).toBe('sealed');
    await c.tap.raw.send(altered);
    await expectRejected(c);
  });

  it('rejects a replayed message', async () => {
    const c = await connect();
    const [f] = await hold(c, 'hello');
    await c.tap.raw.send(f);
    expect(await received(c.device)).toBe('hello');
    await c.tap.raw.send(f);
    await expectRejected(c);
  });

  it('rejects a reordered message', async () => {
    const c = await connect();
    const [, second] = await hold(c, 'first', 'second');
    await c.tap.raw.send(second);
    await expectRejected(c);
  });

  it('rejects its own message reflected back', async () => {
    const c = await connect();
    await c.device.send(StringValueSchema, text('hello'));
    await c.tap.raw.send(await c.tap.raw.receive());
    await expectRejected(c);
  });

  it('ends on close, and the peer sees the connection drop', async () => {
    const c = await connect();
    c.device.close();
    expect(c.device.state).toBe('closed');
    await expect(c.device.closed).resolves.toBeInstanceOf(ClosedError);
    await expect(c.device.send(StringValueSchema, text('late'))).rejects.toBeInstanceOf(ClosedError);
    await expect(c.instance.receive()).rejects.toThrow();
    expect(c.instance.state).toBe('closed');
  });
});

describe('handshake', () => {
  it('fails with NotPairedError when the instance answers that it hasn’t paired this browser', async () => {
    const key = await generateECDHKey();
    const instanceKey = await generateECDHKey();
    const [deviceEnd, instanceEnd] = pipe();
    const [device] = await Promise.allSettled([
      initiate(deviceEnd, key, await exportPublicKey(instanceKey.publicKey)),
      answerNotPaired(instanceEnd, instanceKey),
    ]);
    expect(device.status === 'rejected' && device.reason).toBeInstanceOf(NotPairedError);
    expect(deviceEnd.closed).toBe(true);
  });

  it('learns first that an instance that hasn’t paired it speaks another protocol version', async () => {
    const key = await generateECDHKey();
    const instanceKey = await generateECDHKey();
    const [deviceEnd, instanceEnd] = pipe();
    const [device] = await Promise.allSettled([
      initiate(deviceEnd, key, await exportPublicKey(instanceKey.publicKey)),
      answerNotPaired(instanceEnd, instanceKey, undefined, PROTOCOL_VERSION + 1),
    ]);
    expect(device.status === 'rejected' && device.reason).toBeInstanceOf(VersionMismatchError);
  });

  it('fails, saying nothing of its pairing, when the instance closes without answering, as one with a key other than the pinned one does', async () => {
    const key = await generateECDHKey();
    const pinned = await generateECDHKey();
    const [deviceEnd, instanceEnd] = pipe();
    const [device, instance] = await Promise.allSettled([
      initiate(deviceEnd, key, await exportPublicKey(pinned.publicKey)),
      respond(instanceEnd, await generateECDHKey(), await generateECDHKey()),
    ]);
    expect(instance.status === 'rejected' && instance.reason).toBeInstanceOf(HandshakeError);
    expect(device.status === 'rejected' && device.reason).toBeInstanceOf(TransportClosedError);
    expect(deviceEnd.closed).toBe(true);
  });

  it('rejects a "not paired" answer that was altered or made for an earlier attempt, as any bad handshake', async () => {
    const key = await generateECDHKey();
    const instanceKey = await generateECDHKey();
    const instancePub = await exportPublicKey(instanceKey.publicKey);
    // How the browser's next attempt ends when the instance's answer to it reaches it through change.
    const attempt = async (change: (f: Uint8Array) => Uint8Array) => {
      const [deviceEnd, instanceEnd] = pipe();
      const wire: Transport = { ...instanceEnd, send: (f) => instanceEnd.send(change(f)) };
      const [device] = await Promise.allSettled([initiate(deviceEnd, key, instancePub), answerNotPaired(wire, instanceKey)]);
      return device.status === 'rejected' ? device.reason : device.value;
    };
    // Kept, as a relay could, to send again in a later attempt.
    let earlier: Uint8Array = new Uint8Array();
    expect(await attempt((f) => (earlier = f))).toBeInstanceOf(NotPairedError);
    const flip = (at: number) => (f: Uint8Array) => {
      const g = f.slice();
      g[g.length + at] ^= 1;
      return g;
    };
    // The earlier answer; then a byte of the ephemeral key, of the sealed hello and of its tag.
    for (const change of [() => earlier, flip(-PUBLIC_KEY_LENGTH - 20), flip(-17), flip(-1)]) {
      const err = await attempt(change);
      expect(err).toBeInstanceOf(HandshakeError);
      expect(err).not.toBeInstanceOf(NotPairedError);
    }
  });

  // None of the relay's closes says whether this browser is paired.
  it.each([
    ['offline', CloseCode.OFFLINE, InstanceOfflineError],
    ['limited', CloseCode.LIMITED, RelayLimitedError],
    ['protocol error', CloseCode.PROTOCOL_ERROR, RelayClosedError],
    ['idle', CloseCode.IDLE, RelayClosedError],
  ])('tells the relay closing with its %s code from a refusal', async (_, code, want) => {
    const key = await generateECDHKey();
    const pinned = await exportPublicKey((await generateECDHKey()).publicKey);
    // Before the initiation is sent, and while waiting for the response.
    for (const closeBeforeSend of [true, false]) {
      const [deviceEnd, relay] = pipe();
      if (closeBeforeSend) relay.closeWith(code);
      const device = initiate(deviceEnd, key, pinned);
      if (!closeBeforeSend) {
        await relay.receive();
        relay.closeWith(code);
      }
      const err = await device.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(want);
      expect(err).toMatchObject({ code });
      expect(err).not.toBeInstanceOf(NotPairedError);
    }
  });

  it('fails against an instance on another protocol version', async () => {
    for (const version of [PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1]) {
      const { device, deviceEnd } = await handshakeWithVersion(version);
      const err = device.status === 'rejected' && device.reason;
      expect(err).toBeInstanceOf(VersionMismatchError);
      expect(err).toMatchObject({ own: PROTOCOL_VERSION, instance: version });
      expect(deviceEnd.closed).toBe(true);
    }
  });

  it('fails on a response not made for its initiation', async () => {
    const key = await generateECDHKey();
    const instanceKey = await generateECDHKey();
    const instancePub = await exportPublicKey(instanceKey.publicKey);
    // A response the instance made for another connection, which a relay could replay.
    const [otherDevice, otherInstance] = pipe();
    const recorded: Uint8Array[] = [];
    const recorder: Transport = { ...otherInstance, send: (f) => (recorded.push(f), otherInstance.send(f)) };
    await Promise.all([
      initiate(otherDevice, key, instancePub),
      respond(recorder, instanceKey, await generateECDHKey()),
    ]);

    const [deviceEnd, relay] = pipe();
    const device = initiate(deviceEnd, key, instancePub);
    await relay.receive();
    await relay.send(recorded[0]);
    await expect(device).rejects.toBeInstanceOf(HandshakeError);
    expect(deviceEnd.closed).toBe(true);
  });
});
