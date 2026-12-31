// Test helper: an instance that shares a review, for the page its link opens (Join.tsx), in the unit tests and
// the browser's (e2e/join.spec.ts).
import { create, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { anyUnpack } from '@bufbuild/protobuf/wkt';

import { toHex } from './channel/bytes';
import { exportPublicKey, generateECDHKey, instanceId } from './channel/keys';
import { JOIN_PATTERN } from './channel/noise';
import { pairingFragment } from './channel/pairing';
import { PROTOCOL_VERSION, type Transport } from './channel/session';
import { answerNotPaired, respond } from './channel/testing';
import { JoinAnswer_Standing, JoinAnswerSchema, JoinQuestionSchema, JoinWelcomeSchema } from './protogen/shit/channel/v1/join_pb';

export const Standing = JoinAnswer_Standing;
export type Answer = MessageInitShape<typeof JoinAnswerSchema>;

export async function sharingInstance() {
  const key = await generateECDHKey();
  const instanceKey = await exportPublicKey(key.publicKey);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const accept = async (t: Transport, welcome: MessageInitShape<typeof JoinWelcomeSchema>) =>
    respond(t, key, await generateECDHKey(), PROTOCOL_VERSION, {
      secret,
      welcome: toBinary(JoinWelcomeSchema, create(JoinWelcomeSchema, { protocolVersion: PROTOCOL_VERSION, ...welcome })),
      pattern: JOIN_PATTERN,
    });
  return {
    id: await instanceId(instanceKey),
    instanceKey,
    // What the link holds after its '#'.
    fragment: pairingFragment({ instanceKey, secret }),
    secret: toHex(secret),
    // Answers the join on t, and returns the name it asked under. Sam is asked about each guest unless answer says
    // otherwise.
    async answer(t: Transport, answer: Answer): Promise<string | undefined> {
      const { session } = await accept(t, {});
      const question = anyUnpack(await session.receive(), JoinQuestionSchema)!;
      await session.send(JoinAnswerSchema, create(JoinAnswerSchema, { ownerName: 'Sam', asksOwner: true, ...answer }));
      return question.name;
    },
    async busy(t: Transport): Promise<void> {
      await accept(t, { busy: true });
    },
    async speaks(t: Transport, protocolVersion: number): Promise<void> {
      await accept(t, { protocolVersion });
    },
    // Answers a channel, rather than a join, that it knows no such browser.
    async knowsNot(t: Transport): Promise<void> {
      await answerNotPaired(t, key);
    },
  };
}

export type SharingInstance = Awaited<ReturnType<typeof sharingInstance>>;
