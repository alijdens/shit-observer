// Sharing a review: the owner's methods, the one only a guest has, and
// what the page makes of the answers. Only a shit whose snapshot says takes_shares serves them; another rejects
// them as an unknown method (lacksMethod). All but SendGuestComments are queries, as setSetting is: one resent
// late would share a review again, or answer for a guest who has moved on.
import { anyIs, anyUnpack, timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';

import { AppService, GuestService } from '../protogen/shit/app/v1/api_pb';
import { ErrorCode, type Request } from '../protogen/shit/app/v1/envelope_pb';
import {
  CannotShare_Reason,
  GuestAnswer as GuestAnswerMessage,
  SendGuestCommentsRequestSchema,
  type AskingGuest,
  type GetShareResponse,
  type Guest as GuestMessage,
} from '../protogen/shit/app/v1/share_pb';
import { declared, RequestError, type Client } from './client';
import { OpenFileRefusal_Reason, type FileOutcome } from './files';
import { personName } from './threads';

export const ShareReview = declared(AppService.method.shareReview);
export const StopSharing = declared(AppService.method.stopSharing);
export const GetShare = declared(AppService.method.getShare);
export const AnswerGuest = declared(AppService.method.answerGuest);
export const RemoveGuest = declared(AppService.method.removeGuest);
export const SendGuestComments = declared(AppService.method.sendGuestComments);
export const GetDocImage = declared(GuestService.method.getDocImage);

// Sends these waiting comments of guests to the agent, as the owner, and resolves once the instance did, on this
// connection or a later one. One that no longer waits is left as it is. Rejects with a RequestError NOT_FOUND, having
// sent none, when one isn't a guest's comment of the review.
export async function sendGuestComments(client: Client, review: string, comments: bigint[]): Promise<void> {
  await client.request(SendGuestComments, { review, comments });
}

// The guests' comments a request sends to the agent, or undefined for any other request.
export function sentGuestComments(r: Request): { review: string; comments: bigint[] } | undefined {
  if (r.method !== SendGuestComments.name || !r.params || !anyIs(r.params, SendGuestCommentsRequestSchema)) return undefined;
  const { review, comments } = anyUnpack(r.params, SendGuestCommentsRequestSchema)!;
  return { review, comments };
}

// Someone the owner let in.
export interface Guest {
  id: string;
  // Let into any review the owner shares, rather than into this one.
  always: boolean;
  // What they typed, so it is shown as text and marked as a guest's.
  name: string;
  // The name they last commented under, when it isn't name.
  commentedAs?: string;
  since: Date;
}

// Why this instance can't share a review. unknown, here and below: a value this app doesn't know, which a
// newer shit of its line may send.
export type CannotShare = 'no_relay' | 'relay_without_joins' | 'unknown';

export type ShareState =
  | { kind: 'shared'; link: string; since: Date; guests: Guest[] }
  | { kind: 'not_shared' }
  | { kind: 'cannot_share'; reason: CannotShare }
  | { kind: 'unknown' };

const REASONS: ReadonlyMap<CannotShare_Reason, CannotShare> = new Map([
  [CannotShare_Reason.NO_RELAY, 'no_relay'],
  [CannotShare_Reason.RELAY_WITHOUT_JOINS, 'relay_without_joins'],
]);

export function cannotShare(r: CannotShare_Reason): CannotShare {
  return REASONS.get(r) ?? 'unknown';
}

const date = (t: Timestamp | undefined): Date => (t ? timestampDate(t) : new Date(0));

export function guest(m: GuestMessage): Guest {
  const commentedAs = personName(m.commentedAs);
  return { id: m.id, always: m.always, name: personName(m.name) ?? 'Guest', ...(commentedAs && { commentedAs }), since: date(m.since) };
}

export function shareState({ state }: GetShareResponse): ShareState {
  switch (state.case) {
    case 'shared':
      return { kind: 'shared', link: state.value.link, since: date(state.value.since), guests: state.value.guests.map(guest) };
    case 'notShared':
      return { kind: 'not_shared' };
    case 'cannotShare':
      return { kind: 'cannot_share', reason: cannotShare(state.value.reason) };
    default:
      return { kind: 'unknown' };
  }
}

// GetShare's answer: the link, the one secret here, and who is in are in no other message, and the page keeps them
// nowhere but in the open dialog.
export interface Share {
  state: ShareState;
  // Who is let into any review the owner shares, whatever the state; one who is in this one is in its guests too,
  // with the same id.
  always: Guest[];
}

// Each rejects with a RequestError, whose message says why to the owner, or NotConnectedError, as any query.
export async function getShare(client: Client, review: string): Promise<Share> {
  const res = await client.request(GetShare, { review });
  return { state: shareState(res), always: res.always.map(guest) };
}

export async function shareReview(client: Client, review: string): Promise<void> {
  await client.request(ShareReview, { review });
}

export async function stopSharing(client: Client, review: string): Promise<void> {
  await client.request(StopSharing, { review });
}

// guest: a Guest's id.
export async function removeGuest(client: Client, review: string, guest: string): Promise<void> {
  await client.request(RemoveGuest, { review, guest });
}

// Someone who waits for the owner's answer.
export interface Asking {
  // Names this asking: another of the same browser has its own.
  id: string;
  // What they typed, on one line to show.
  name: string;
  // The same as the instance has it, which an answer has to name.
  typed: string;
  // What the page of whoever asks shows, for the owner to check who it is.
  code: string;
  since: Date;
}

export const asking = (m: AskingGuest): Asking => ({ id: m.id, name: personName(m.name) ?? 'Guest', typed: m.name, code: m.code, since: date(m.since) });

// An image the shared doc embeds, by its link as the page renders it, for a guest. Every reason the instance has not to
// give one is the same refusal, NOT_FOUND, which reads as a file that isn't there.
export async function getDocImage(client: Client, review: string, link: string): Promise<FileOutcome> {
  try {
    const { mediaType, content } = await client.request(GetDocImage, { review, link });
    return { kind: 'image', path: link, mediaType, content };
  } catch (err) {
    if (!(err instanceof RequestError) || err.code !== ErrorCode.NOT_FOUND) throw err;
    return { kind: 'refused', reason: OpenFileRefusal_Reason.MISSING, message: err.message, path: link };
  }
}

export type GuestAnswer = 'once' | 'always' | 'denied' | 'unknown';

const ANSWERS: ReadonlyMap<GuestAnswerMessage, GuestAnswer> = new Map([
  [GuestAnswerMessage.ONCE, 'once'],
  [GuestAnswerMessage.ALWAYS, 'always'],
  [GuestAnswerMessage.DENIED, 'denied'],
]);

export function guestAnswer(a: GuestAnswerMessage): GuestAnswer {
  return ANSWERS.get(a) ?? 'unknown';
}

export type OwnersAnswer = Exclude<GuestAnswer, 'unknown'>;

const SENT: Record<OwnersAnswer, GuestAnswerMessage> = { once: GuestAnswerMessage.ONCE, always: GuestAnswerMessage.ALWAYS, denied: GuestAnswerMessage.DENIED };

// Answers a, as the owner saw it: refused when it no longer waits, or, letting them in, when the name changed since.
export async function answerGuest(client: Client, review: string, a: Asking, answer: OwnersAnswer): Promise<void> {
  await client.request(AnswerGuest, { review, asking: a.id, name: a.typed, answer: SENT[answer] });
}
