// @vitest-environment node
import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { anyUnpack, EmptySchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';

import {
  JoinAnswer_Standing,
  JoinAnswerSchema,
  JoinHelloSchema,
  JoinQuestionSchema,
  JoinWelcomeSchema,
} from '../protogen/shit/channel/v1/join_pb';
import { CloseCode } from '../protogen/shit/relay/v1/relay_pb';
import { join, shareId } from './join';
import { exportPublicKey, generateECDHKey } from './keys';
import { HandshakeError, JOIN_PATTERN, PAIRING_PATTERN } from './noise';
import { InstanceOfflineError, PROTOCOL_VERSION, RelayClosedError, VersionMismatchError } from './session';
import { pipe, relayOffline, respond } from './testing';

const secret = new Uint8Array(32).fill(7);

// A join under name, and the instance's end of it.
async function joining(name?: string, tamper?: 'secret' | 'instanceKey') {
  const [browserEnd, instanceEnd] = pipe();
  const instance = await generateECDHKey();
  const linkKey = tamper === 'instanceKey' ? await generateECDHKey() : instance;
  const link = {
    instanceKey: await exportPublicKey(linkKey.publicKey),
    secret: tamper === 'secret' ? secret.map((b) => b ^ 1) : secret,
  };
  const key = await generateECDHKey();
  const joined = join(browserEnd, key, link, name);
  joined.catch(() => {});
  const accept = async (pattern = JOIN_PATTERN, version = PROTOCOL_VERSION) => {
    const welcome = toBinary(JoinWelcomeSchema, create(JoinWelcomeSchema, { protocolVersion: version }));
    return respond(instanceEnd, instance, await generateECDHKey(), version, { secret, welcome, pattern });
  };
  return { joined, accept, key, browserEnd, instanceEnd };
}

describe('a join', () => {
  const owner = { ownerName: 'Sam', asksOwner: true };

  it.each<[string, MessageInitShape<typeof JoinAnswerSchema>, object]>([
    ['that it has not asked', { standing: JoinAnswer_Standing.NOT_ASKED }, { kind: 'not_asked' }],
    ['that it waits, with its code', { standing: JoinAnswer_Standing.WAITING, code: '0427' }, { kind: 'waiting', code: '0427' }],
    ['that it is in, with the review', { standing: JoinAnswer_Standing.IN, review: 'plan-3' }, { kind: 'in', review: 'plan-3' }],
    ['a standing from a newer shit', { standing: 99 as JoinAnswer_Standing }, { kind: 'unknown' }],
  ])('returns %s, and closes', async (_, answer, want) => {
    const { joined, accept, browserEnd } = await joining();
    const { session } = await accept();
    await session.receive();
    await session.send(JoinAnswerSchema, create(JoinAnswerSchema, { ...answer, ...owner }));
    expect(await joined).toEqual({ ...want, ...owner });
    expect(browserEnd.closed).toBe(true);
  });

  it.each([['Ana'], [undefined]])('names the share and its key, and asks under the name %s', async (name) => {
    const { accept, key } = await joining(name);
    const { session, hello, deviceKey } = await accept();
    expect(fromBinary(JoinHelloSchema, hello).share).toEqual(await shareId(secret));
    expect(deviceKey).toEqual(await exportPublicKey(key.publicKey));
    expect(anyUnpack(await session.receive(), JoinQuestionSchema)?.name).toBe(name);
  });

  it('fails against an instance on another protocol version, without asking', async () => {
    const { joined, accept, browserEnd } = await joining('Ana');
    const { session } = await accept(JOIN_PATTERN, PROTOCOL_VERSION + 1);
    await expect(joined).rejects.toThrow(VersionMismatchError);
    await expect(joined).rejects.toMatchObject({ own: PROTOCOL_VERSION, instance: PROTOCOL_VERSION + 1 });
    await expect(session.receive()).rejects.toThrow('transport closed');
    expect(browserEnd.closed).toBe(true);
  });

  it('is turned away when the link names no review that is shared', async () => {
    const { joined, instanceEnd } = await joining();
    await instanceEnd.receive();
    instanceEnd.closeWith(CloseCode.PROTOCOL_ERROR);
    await expect(joined).rejects.toThrow(RelayClosedError);
    await expect(joined).rejects.toMatchObject({ code: CloseCode.PROTOCOL_ERROR });
  });

  it('says the instance is offline when the relay does, also after the handshake', async () => {
    const { joined, accept, instanceEnd } = await joining();
    await (await accept()).session.receive();
    relayOffline(instanceEnd);
    await expect(joined).rejects.toThrow(InstanceOfflineError);
  });

  it('fails on any other answer', async () => {
    const { joined, accept, browserEnd } = await joining();
    await (await accept()).session.send(EmptySchema, create(EmptySchema));
    await expect(joined).rejects.toThrow('unexpected join answer');
    expect(browserEnd.closed).toBe(true);
  });

  it('fails on a link whose secret was tampered with', async () => {
    const { joined, accept } = await joining('Ana', 'secret');
    await accept();
    await expect(joined).rejects.toThrow(HandshakeError);
  });

  it.each([
    ['whose instance key was tampered with', JOIN_PATTERN, 'instanceKey'],
    ['at the pairing endpoint', PAIRING_PATTERN, undefined],
  ] as const)('is not read %s', async (_, pattern, tamper) => {
    const { joined, accept } = await joining('Ana', tamper);
    await expect(accept(pattern)).rejects.toThrow(HandshakeError);
    await expect(joined).rejects.toThrow('transport closed');
  });
});
