// @vitest-environment node
import { readFileSync } from 'node:fs';

import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { anyPack, AnySchema, StringValueSchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';

import {
  DeviceHelloSchema,
  FrameSchema,
  PairingHelloSchema,
  PairingWelcomeSchema,
} from '../protogen/shit/channel/v1/channel_pb';
import { JoinAnswerSchema, JoinHelloSchema, JoinQuestionSchema } from '../protogen/shit/channel/v1/join_pb';
import { join, shareId } from './join';
import { instanceId } from './keys';
import {
  Initiator,
  JOIN_PROLOGUE,
  PAIRING_PROLOGUE,
  PROLOGUE,
  PROTOCOL_NAME,
  PSK_PROTOCOL_NAME,
  SymmetricState,
} from './noise';
import { initiatePairing, pairingFragment, pairingOfferId, parsePairingFragment } from './pairing';
import { initiateWith, type Transport } from './session';
import { fromHex, importKeyPair, pipe, respond, toHex } from './testing';

// The vectors the Go side writes. Bytes are hex.
interface Vectors {
  protocol_name: string;
  prologue: string;
  keys: Record<string, { private: string; public: string }>;
  instance_id: string;
  handshake: {
    device_hello: string;
    initial_hash: string;
    initiation_frame: string;
    initiation_hash: string;
    instance_hello: string;
    response_frame: string;
    connection_id: string;
    device_key: string;
    instance_key: string;
  };
  messages: {
    direction: 'device_to_instance' | 'instance_to_device';
    seq: number;
    type_url: string;
    value: string;
    plaintext: string;
    frame: string;
  }[];
  pairing: {
    protocol_name: string;
    prologue: string;
    secret: string;
    fragment: string;
    offer_id: string;
    pairing_hello: string;
    initiation_frame: string;
    pairing_welcome: string;
    response_frame: string;
    connection_id: string;
    first_frame: string;
    code: string;
  };
  join: {
    protocol_name: string;
    prologue: string;
    secret: string;
    fragment: string;
    share_id: string;
    join_hello: string;
    initiation_frame: string;
    response_frame: string;
    busy_frame: string;
    join_question: string;
    question_frame: string;
    join_answer: string;
    answer_frame: string;
  };
}

const v: Vectors = JSON.parse(
  readFileSync(new URL('../../../internal/channel/testdata/vectors.json', import.meta.url), 'utf8'),
);

const ecdhKey = (name: string) => importKeyPair(fromHex(v.keys[name].private), fromHex(v.keys[name].public));

// Logs the frames sent through it.
function recording(t: Transport, frames: Uint8Array[]): Transport {
  return { ...t, send: (f) => (frames.push(f), t.send(f)) };
}

describe('test vectors', () => {
  it('name the same protocol and prologue', () => {
    expect(v.protocol_name).toBe(PROTOCOL_NAME);
    expect(toHex(PROLOGUE)).toBe(v.prologue);
  });

  it("reproduce the instance key's id", async () => {
    expect(await instanceId(fromHex(v.keys.instance_static.public))).toBe(v.instance_id);
  });

  it('reproduce the handshake state', async () => {
    expect(toHex(new SymmetricState().h)).toBe(v.handshake.initial_hash);
    const hs = await Initiator.start(await ecdhKey('device_static'), fromHex(v.keys.instance_static.public));

    const initiation = fromBinary(FrameSchema, fromHex(v.handshake.initiation_frame)).kind;
    const msg = await hs.writeInitiation(await ecdhKey('device_ephemeral'), fromHex(v.handshake.device_hello));
    expect(initiation.case).toBe('handshakeInitiation');
    expect(toHex(msg)).toBe(toHex(initiation.value as Uint8Array));
    expect(toHex(hs.sym.h)).toBe(v.handshake.initiation_hash);

    const response = fromBinary(FrameSchema, fromHex(v.handshake.response_frame)).kind;
    expect(response.case).toBe('handshakeResponse');
    const payload = await hs.readResponse(response.value as Uint8Array);
    expect(toHex(payload)).toBe(v.handshake.instance_hello);
    expect(toHex(hs.sym.h)).toBe(v.handshake.connection_id);

    const [deviceKey, instanceKey] = await hs.sym.split();
    expect(toHex(deviceKey)).toBe(v.handshake.device_key);
    expect(toHex(instanceKey)).toBe(v.handshake.instance_key);
  });

  it('reproduce a pairing', async () => {
    const p = v.pairing;
    expect(p.protocol_name).toBe(PSK_PROTOCOL_NAME);
    expect(toHex(PAIRING_PROLOGUE)).toBe(p.prologue);
    const link = parsePairingFragment(p.fragment);
    expect(toHex(link.instanceKey)).toBe(v.keys.instance_static.public);
    expect(toHex(link.secret)).toBe(p.secret);
    expect(pairingFragment(link)).toBe(p.fragment);
    expect(toHex(await pairingOfferId(link.secret))).toBe(p.offer_id);
    const hello = fromBinary(PairingHelloSchema, fromHex(p.pairing_hello));
    expect(toHex(toBinary(PairingHelloSchema, hello))).toBe(p.pairing_hello);

    const [browserEnd, instanceEnd] = pipe();
    const paired = initiatePairing(
      browserEnd,
      await ecdhKey('device_static'),
      link,
      hello.description,
      await ecdhKey('device_ephemeral'),
    );
    expect(toHex(await instanceEnd.receive())).toBe(p.initiation_frame);
    await instanceEnd.send(fromHex(p.response_frame));
    const { session, instanceName, code } = await paired;
    expect(instanceName).toBe(fromBinary(PairingWelcomeSchema, fromHex(p.pairing_welcome)).instanceName);
    expect(code).toBe(p.code);
    expect(toHex(session.connectionId)).toBe(p.connection_id);
    expect(toHex(await instanceEnd.receive())).toBe(p.first_frame);
  });

  it('reproduce a join', async () => {
    const j = v.join;
    expect(j.protocol_name).toBe(PSK_PROTOCOL_NAME);
    expect(toHex(JOIN_PROLOGUE)).toBe(j.prologue);
    const link = parsePairingFragment(j.fragment);
    expect(toHex(link.instanceKey)).toBe(v.keys.instance_static.public);
    expect(toHex(link.secret)).toBe(j.secret);
    expect(toHex(await shareId(link.secret))).toBe(j.share_id);
    const hello = fromBinary(JoinHelloSchema, fromHex(j.join_hello));
    expect(toHex(toBinary(JoinHelloSchema, hello))).toBe(j.join_hello);
    const question = fromBinary(JoinQuestionSchema, fromHex(j.join_question));
    const answer = fromBinary(JoinAnswerSchema, fromHex(j.join_answer));

    const [browserEnd, instanceEnd] = pipe();
    const joined = join(browserEnd, await ecdhKey('device_static'), link, question.name, await ecdhKey('device_ephemeral'));
    expect(toHex(await instanceEnd.receive())).toBe(j.initiation_frame);
    await instanceEnd.send(fromHex(j.response_frame));
    // Sealed with the connection id as associated data, so the frame shows the id too.
    expect(toHex(await instanceEnd.receive())).toBe(j.question_frame);
    await instanceEnd.send(fromHex(j.answer_frame));
    expect(await joined).toEqual({ kind: 'waiting', code: answer.code, ownerName: answer.ownerName, asksOwner: answer.asksOwner });
  });

  it('reproduce a join over the limit', async () => {
    const [browserEnd, instanceEnd] = pipe();
    const joined = join(
      browserEnd,
      await ecdhKey('device_static'),
      parsePairingFragment(v.join.fragment),
      undefined,
      await ecdhKey('device_ephemeral'),
    );
    await instanceEnd.receive();
    await instanceEnd.send(fromHex(v.join.busy_frame));
    expect(await joined).toEqual({ kind: 'busy' });
  });

  it('reproduce the frames of a connection', async () => {
    const [deviceEnd, instanceEnd] = pipe();
    const frames: Uint8Array[] = [];
    const [device, instance] = await Promise.all([
      initiateWith(
        recording(deviceEnd, frames),
        await ecdhKey('device_static'),
        fromHex(v.keys.instance_static.public),
        await ecdhKey('device_ephemeral'),
      ),
      respond(recording(instanceEnd, frames), await ecdhKey('instance_static'), await ecdhKey('instance_ephemeral')),
    ]);
    expect(frames.map(toHex)).toEqual([v.handshake.initiation_frame, v.handshake.response_frame]);
    expect(toHex(instance.hello)).toBe(v.handshake.device_hello);
    expect(toHex(toBinary(DeviceHelloSchema, fromBinary(DeviceHelloSchema, instance.hello)))).toBe(
      v.handshake.device_hello,
    );
    expect(toHex(device.connectionId)).toBe(v.handshake.connection_id);

    for (const m of v.messages) {
      frames.length = 0;
      const message = fromBinary(StringValueSchema, fromHex(m.value));
      const packed = anyPack(StringValueSchema, message);
      expect(packed.typeUrl).toBe(m.type_url);
      expect(toHex(toBinary(AnySchema, packed))).toBe(m.plaintext);

      const [from, to] = m.direction === 'device_to_instance' ? [device, instance.session] : [instance.session, device];
      await from.send(StringValueSchema, message);
      expect(frames.map(toHex)).toEqual([m.frame]);
      const got = await to.receive();
      expect(got.typeUrl).toBe(m.type_url);
      expect(toHex(got.value)).toBe(m.value);
    }
  });
});
