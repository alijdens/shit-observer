// @vitest-environment node
import { readFileSync } from 'node:fs';

import { create, toBinary, type DescMessage } from '@bufbuild/protobuf';
import { EmptySchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';

import {
  PairingApprovedSchema,
  PairingDeniedSchema,
  PairingRefused_Reason,
  PairingRefusedSchema,
  PairingWelcomeSchema,
} from '../protogen/shit/channel/v1/channel_pb';
import { exportPublicKey, generateECDHKey } from './keys';
import { HandshakeError } from './noise';
import {
  initiatePairing,
  InvalidPairingLinkError,
  pairingCode,
  pairingFragment,
  pairingOutcome,
  parsePairingFragment,
  SECRET_LENGTH,
  type PairingLink,
} from './pairing';
import { InstanceOfflineError, PROTOCOL_VERSION, VersionMismatchError } from './session';
import { fromHex, importKeyPair, pipe, relayOffline, respond, toHex } from './testing';

const v = JSON.parse(readFileSync(new URL('../../../internal/channel/testdata/vectors.json', import.meta.url), 'utf8'));

const ecdhKey = (name: string) => importKeyPair(fromHex(v.keys[name].private), fromHex(v.keys[name].public));
const instanceKey = fromHex(v.keys.instance_static.public);
const secret = fromHex(v.pairing.secret);

describe('pairing fragments', () => {
  it('carry the instance key and the secret', () => {
    const link = { instanceKey, secret };
    expect(parsePairingFragment(pairingFragment(link))).toEqual(link);
    expect(parsePairingFragment('#' + pairingFragment(link))).toEqual(link);
  });

  const unpadded = (b: Uint8Array) => pairingFragment({ instanceKey: b, secret: new Uint8Array(0) });
  it.each([
    ['empty', ''],
    ['short', unpadded(new Uint8Array([...instanceKey, ...secret.subarray(1)]))],
    ['long', unpadded(new Uint8Array([...instanceKey, ...secret, 0]))],
    ['padded', unpadded(new Uint8Array([...instanceKey, ...secret])) + '=='],
    ['not base64url', '+' + unpadded(new Uint8Array([...instanceKey, ...secret])).slice(1)],
  ])('are refused when %s', (_, fragment) => {
    expect(() => parsePairingFragment(fragment)).toThrow(InvalidPairingLinkError);
  });
});

describe('the pairing code', () => {
  const browser = fromHex(v.keys.device_static.public);

  it('changes with any of the keys or the secret', async () => {
    const code = await pairingCode(instanceKey, browser, secret);
    const other = fromHex(v.keys.device_ephemeral.public);
    expect(await pairingCode(other, browser, secret)).not.toBe(code);
    expect(await pairingCode(instanceKey, other, secret)).not.toBe(code);
    expect(await pairingCode(instanceKey, browser, secret.map((b) => b ^ 1))).not.toBe(code);
  });

  it('is always 4 digits, leading zeros kept', async () => {
    const codes = await Promise.all(
      Array.from({ length: 256 }, (_, b) => pairingCode(instanceKey, browser, new Uint8Array(SECRET_LENGTH).fill(b))),
    );
    for (const c of codes) expect(c).toMatch(/^[0-9]{4}$/);
    expect(codes.some((c) => c.startsWith('0'))).toBe(true);
  });
});

describe('a pairing handshake', () => {
  it('fails against an instance on another protocol version', async () => {
    const [browserEnd, instanceEnd] = pipe();
    const welcome = toBinary(PairingWelcomeSchema, create(PairingWelcomeSchema, { protocolVersion: PROTOCOL_VERSION + 1 }));
    const [paired] = await Promise.allSettled([
      initiatePairing(browserEnd, await generateECDHKey(), { instanceKey, secret }, ''),
      respond(instanceEnd, await ecdhKey('instance_static'), await generateECDHKey(), PROTOCOL_VERSION, { secret, welcome }),
    ]);
    expect(paired.status === 'rejected' && paired.reason).toBeInstanceOf(VersionMismatchError);
    expect(paired).toMatchObject({ reason: { own: PROTOCOL_VERSION, instance: PROTOCOL_VERSION + 1 } });
    expect(browserEnd.closed).toBe(true);
  });

  it('says the instance is offline when the relay closes with the offline code', async () => {
    const [browserEnd, relay] = pipe();
    const paired = initiatePairing(browserEnd, await generateECDHKey(), { instanceKey, secret }, '');
    await relay.receive();
    relayOffline(relay);
    await expect(paired).rejects.toThrow(InstanceOfflineError);
  });

  // The instance answers as it does for the vectors' link: a browser whose link differs fails.
  it.each([
    ['secret', { instanceKey, secret: secret.map((b) => b ^ 1) }],
    ['instance key', { instanceKey: fromHex(v.keys.device_ephemeral.public), secret }],
  ])('fails on a link whose %s was tampered with', async (_, link: PairingLink) => {
    const [browserEnd, instanceEnd] = pipe();
    const paired = initiatePairing(browserEnd, await ecdhKey('device_static'), link, 'Firefox on Linux', await ecdhKey('device_ephemeral'));
    expect(toHex(await instanceEnd.receive())).not.toBe(v.pairing.initiation_frame);
    await instanceEnd.send(fromHex(v.pairing.response_frame));
    await expect(paired).rejects.toThrow(HandshakeError);
    expect(browserEnd.closed).toBe(true);
  });
});

describe('the pairing outcome', () => {
  // A pairing between fresh keys, with the instance's end of the session.
  async function paired() {
    const [browserEnd, instanceEnd] = pipe();
    const welcome = toBinary(PairingWelcomeSchema, create(PairingWelcomeSchema, { protocolVersion: PROTOCOL_VERSION }));
    const s = await generateECDHKey();
    const link = { instanceKey: await exportPublicKey(s.publicKey), secret };
    const [pairing, accepted] = await Promise.all([
      initiatePairing(browserEnd, await generateECDHKey(), link, ''),
      respond(instanceEnd, s, await generateECDHKey(), PROTOCOL_VERSION, { secret, welcome }),
    ]);
    await accepted.session.receive();
    return { session: pairing.session, instance: accepted.session, browserEnd };
  }

  it.each([
    ['approved', PairingApprovedSchema, {}, { kind: 'approved' }],
    ['denied', PairingDeniedSchema, {}, { kind: 'denied' }],
    [
      'refused',
      PairingRefusedSchema,
      { reason: PairingRefused_Reason.CODE_TAKEN },
      { kind: 'refused', reason: PairingRefused_Reason.CODE_TAKEN },
    ],
  ] as const)('is %s as the instance says, and ends the session', async (_, schema, init, want) => {
    const { session, instance, browserEnd } = await paired();
    await instance.send(schema as DescMessage, create(schema as DescMessage, init));
    expect(await pairingOutcome(session)).toEqual(want);
    expect(browserEnd.closed).toBe(true);
  });

  it('fails on any other message', async () => {
    const { session, instance } = await paired();
    await instance.send(EmptySchema, create(EmptySchema));
    await expect(pairingOutcome(session)).rejects.toThrow('unexpected pairing outcome');
  });

  it('fails when the connection ends without one', async () => {
    const { session, browserEnd } = await paired();
    browserEnd.close();
    await expect(pairingOutcome(session)).rejects.toThrow();
  });
});
