// Test helpers: a Client connected over an in-memory channel to an instance the test plays.
import { create, toBinary, type DescMessage, type MessageInitShape } from '@bufbuild/protobuf';
import { BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { anyIs, anyPack, AnySchema, anyUnpack, type Any } from '@bufbuild/protobuf/wkt';

import { exportPublicKey, generateECDHKey } from '../channel/keys';
import { initiate, type Session } from '../channel/session';
import { pipe, respond } from '../channel/testing';
import { DeliveryAckSchema, DeliverySchema } from '../protogen/shit/channel/v1/channel_pb';
import { EventSchema, RequestSchema, ResponseSchema, type Request } from '../protogen/shit/app/v1/envelope_pb';
import { Client } from './client';

// The device's static key, and the instance's key with its public key.
export async function newPeers() {
  const key = await generateECDHKey();
  return { dev: await generateECDHKey(), key, pub: await exportPublicKey(key.publicKey) };
}

// A client, in a tab of its own: the tabs of one device share peers. Needs IndexedDB.
export async function setup(peers?: Awaited<ReturnType<typeof newPeers>>) {
  const { dev, key, pub } = peers ?? (await newPeers());
  const client = await Client.open(pub);
  // Resolves once the client stopped serving the last connection.
  let served: Promise<Error> = Promise.resolve(new Error('not connected'));
  // Connects the client and returns the instance's end, which the test plays.
  const connect = async (): Promise<Session> => {
    const [deviceEnd, instanceEnd] = pipe();
    const [session, accepted] = await Promise.all([
      initiate(deviceEnd, dev, pub),
      respond(instanceEnd, key, await generateECDHKey()),
    ]);
    served = client.serve(session);
    return accepted.session;
  };
  return { client, connect, served: () => served, peers: { dev, key, pub } };
}

// The instance answers the request id with a result.
export function answer<O extends DescMessage>(instance: Session, id: string, schema: O, value: MessageInitShape<O>) {
  return instance.send(ResponseSchema, create(ResponseSchema, { id, outcome: { case: 'result', value: anyPack(schema, create(schema, value)) } }));
}

// A message of schema as a newer shit may send it: init, and a field this app doesn't know, which is
// how a oneof case or a field added since decodes here.
export function newerMessage<O extends DescMessage>(schema: O, init: MessageInitShape<O> = {} as MessageInitShape<O>): Any {
  const next = Math.max(0, ...schema.fields.map((f) => f.number)) + 1;
  const known = toBinary(schema, create(schema, init));
  const unknown = new BinaryWriter().tag(next, WireType.LengthDelimited).bytes(new Uint8Array([1])).finish();
  const value = new Uint8Array(known.length + unknown.length);
  value.set(known);
  value.set(unknown, known.length);
  return create(AnySchema, { typeUrl: `type.googleapis.com/${schema.typeName}`, value });
}

// The instance answers the request id with a message as newerMessage makes it.
export function answerNewer<O extends DescMessage>(instance: Session, id: string, schema: O, init?: MessageInitShape<O>) {
  return instance.send(ResponseSchema, create(ResponseSchema, { id, outcome: { case: 'result', value: newerMessage(schema, init) } }));
}

// An event of review.
export function eventMessage<O extends DescMessage>(revision: bigint, schema: O, value: MessageInitShape<O>, review = 'r1') {
  return create(EventSchema, { scope: { kind: { case: 'review', value: review } }, revision, payload: anyPack(schema, create(schema, value)) });
}

// The instance sends an event of review.
export function event<O extends DescMessage>(instance: Session, revision: bigint, schema: O, value: MessageInitShape<O>, review = 'r1') {
  return instance.send(EventSchema, eventMessage(revision, schema, value, review));
}

// Takes the instance's next request, which must be a command of method, and acknowledges it with response.
export async function acknowledge<O extends DescMessage>(instance: Session, method: string, schema: O, response: MessageInitShape<O>) {
  const { request, delivery } = await nextRequest(instance);
  if (delivery === undefined || request.method !== method) throw new Error(`got ${request.method} (delivery ${delivery}), want the command ${method}`);
  const res = create(ResponseSchema, { id: request.id, outcome: { case: 'result', value: anyPack(schema, create(schema, response)) } });
  await instance.send(DeliveryAckSchema, create(DeliveryAckSchema, { id: delivery, reply: anyPack(ResponseSchema, res) }));
  return request;
}

// The next request the instance receives, and the delivery id it came in, if any.
export async function nextRequest(instance: Session): Promise<{ request: Request; delivery?: string }> {
  const m = await instance.receive();
  if (anyIs(m, DeliverySchema)) {
    const d = anyUnpack(m, DeliverySchema)!;
    return { request: anyUnpack(d.message!, RequestSchema)!, delivery: d.id };
  }
  return { request: anyUnpack(m, RequestSchema)! };
}
