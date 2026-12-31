// What the page makes of every enum and oneof it reads from the instance. Within a line a newer shit may
// send a value or a case added since, which the page reads as unknown: never as a known one, and never
// failing. An enum field or a oneof the protos gain
// fails here until its reading is added, and a reading that falls through to a known value fails.
import { create, fromBinary, ScalarType, type DescField, type DescFile, type DescMessage } from '@bufbuild/protobuf';
import { anyPack, AnySchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';

import { RequestError, responseResult, scopeKey } from './api/client';
import { editOutcome } from './api/edits';
import { fileOutcome } from './api/files';
import { linkedDocOutcome } from './api/linkedDocs';
import { reviewEvent, SubscribeReview, subscribeAnswer } from './api/reviews';
import { settingValue } from './api/settings';
import { cannotShare, shareState } from './api/share';
import { newerMessage } from './api/testing';
import { comment, knownPlacement, passagePlacement, thread, threadPlacement } from './api/threads';
import { joinStanding } from './channel/join';
import { fileRefusal, linkedDocRefusal, pairingRefusal } from './refusals';
import { AccessAnsweredSchema } from './protogen/shit/app/v1/access_pb';
import {
  DocChangedSchema,
  FileChangedSchema,
  SubscribeReviewResponseSchema,
  type DocChanged,
  type FileChanged,
  type SubscribeReviewResponse,
} from './protogen/shit/app/v1/review_pb';
import { EventSchema, ResponseSchema, type Response, type Scope } from './protogen/shit/app/v1/envelope_pb';
import type { EditDocResponse } from './protogen/shit/app/v1/edit_pb';
import type { OpenLinkedDocResponse } from './protogen/shit/app/v1/linked_doc_pb';
import { OpenFileResponseSchema, type OpenFileResponse } from './protogen/shit/app/v1/open_file_pb';
import type { SettingValue } from './protogen/shit/app/v1/settings_pb';
import { GuestAnsweredSchema, type GetShareResponse } from './protogen/shit/app/v1/share_pb';
import { CommentSchema, PassageSchema, ThreadPlacementSchema, ThreadSchema, ThreadUpdatedSchema } from './protogen/shit/app/v1/thread_pb';

const FILES = Object.values(import.meta.glob<Record<string, unknown>>('./protogen/shit/{app,channel}/v1/*_pb.ts', { eager: true })).flatMap(
  (m) => Object.entries(m).flatMap(([name, value]) => (name.startsWith('file_') ? [value as DescFile] : [])),
);

// Only the page sends these.
const PAGE_SENDS = new Set([
  'shit.app.v1.Request',
  'shit.channel.v1.DeviceHello',
  'shit.channel.v1.PairingHello',
  'shit.channel.v1.JoinHello',
  'shit.channel.v1.JoinQuestion',
]);
// The frame carries the handshake and the sealed bytes, which no change within a line touches (the table's
// last row), so no shit of the line sends a case the page doesn't know.
const LINE_BOUND = new Set(['shit.channel.v1.Frame.kind']);

// Named like the page's requests, but the instance sends these.
const INSTANCE_SENDS = new Set(['shit.app.v1.AccessRequest']);

// The messages the instance sends, and those nested in them.
function instanceMessages(): DescMessage[] {
  const out: DescMessage[] = [];
  const walk = (m: DescMessage) => {
    if ((!m.name.endsWith('Request') || INSTANCE_SENDS.has(m.typeName)) && !PAGE_SENDS.has(m.typeName)) out.push(m);
    m.nestedMessages.forEach(walk);
  };
  for (const f of FILES) f.messages.forEach(walk);
  return out;
}

const isEnum = (f: DescField) => f.fieldKind === 'enum' || (f.fieldKind === 'list' && f.listKind === 'enum') || (f.fieldKind === 'map' && f.mapKind === 'enum');

// What the page makes of each enum field: what it shows, or what the code that decides on it goes by.
const ENUMS: Record<string, (value: number) => unknown> = {
  'shit.app.v1.Comment.author': (v) => comment(create(CommentSchema, { author: v })).author,
  'shit.app.v1.DocVersionInfo.author': (v) => {
    const changed = create(DocChangedSchema, { change: { case: 'version', value: { info: { author: v } } } });
    const e = reviewEvent(create(EventSchema, { payload: anyPack(DocChangedSchema, changed) }));
    return e.kind === 'docChanged' && e.doc.author?.by;
  },
  'shit.app.v1.Thread.kind': (v) => thread(create(ThreadSchema, { kind: v })).kind,
  'shit.app.v1.Thread.resolved_by': (v) => thread(create(ThreadSchema, { resolvedBy: v })).resolved?.by,
  'shit.app.v1.ThreadUpdated.resolved_by': (v) => {
    const e = reviewEvent(create(EventSchema, { payload: anyPack(ThreadUpdatedSchema, create(ThreadUpdatedSchema, { resolvedBy: v })) }));
    return e.kind === 'threadUpdated' && e.resolved?.by;
  },
  'shit.app.v1.ThreadPlacement.state': (v) => {
    const { state } = threadPlacement(create(ThreadPlacementSchema, { state: v }));
    return knownPlacement(state) ? state : 'unknown';
  },
  'shit.app.v1.Passage.state': (v) => {
    const { state } = passagePlacement(create(PassageSchema, { state: v }));
    return knownPlacement(state) ? state : 'unknown';
  },
  'shit.app.v1.Error.code': (v) => answered(create(ResponseSchema, { outcome: { case: 'error', value: { code: v, message: 'refused' } } })),
  'shit.app.v1.LinkedDocRefusal.reason': (v) => linkedDocRefusal({ reason: v, message: 'the instance’s words' }),
  'shit.app.v1.OpenFileRefusal.reason': (v) => fileRefusal({ reason: v, message: 'the instance’s words' }),
  'shit.channel.v1.PairingRefused.reason': (v) => pairingRefusal(v),
  'shit.app.v1.AccessRequest.reason': (v) => {
    const o = fileOutcome(create(OpenFileResponseSchema, { outcome: { case: 'waiting', value: { reason: v } } }));
    return o.kind === 'waiting' && o.request.reason;
  },
  'shit.app.v1.AccessAnswered.answer': (v) => {
    const e = reviewEvent(create(EventSchema, { payload: anyPack(AccessAnsweredSchema, create(AccessAnsweredSchema, { answer: v })) }));
    return e.kind === 'accessAnswered' && e.answer;
  },
  'shit.app.v1.CannotShare.reason': (v) => cannotShare(v),
  'shit.app.v1.GuestAnswered.answer': (v) => {
    const e = reviewEvent(create(EventSchema, { payload: anyPack(GuestAnsweredSchema, create(GuestAnsweredSchema, { answer: v })) }));
    return e.kind === 'guestAnswered' && e.answer;
  },
  'shit.channel.v1.JoinAnswer.standing': (v) => joinStanding(v),
};

// What a request answered with r resolves or rejects with.
function answered(r: Response): unknown {
  try {
    return responseResult(SubscribeReview, r);
  } catch (err) {
    return err instanceof RequestError ? { code: err.code, message: err.message } : err;
  }
}

// What the page makes of each oneof, given the message holding it.
const ONEOFS: Record<string, (m: never) => unknown> = {
  'shit.app.v1.Response.outcome': answered,
  'shit.app.v1.Scope.kind': (m: Scope) => scopeKey(m),
  'shit.app.v1.SubscribeReviewResponse.state': (m: SubscribeReviewResponse) => subscribeAnswer(m).kind,
  'shit.app.v1.DocChanged.change': (m: DocChanged) => reviewEvent(create(EventSchema, { payload: anyPack(DocChangedSchema, m) })).kind,
  'shit.app.v1.FileChanged.change': (m: FileChanged) => reviewEvent(create(EventSchema, { payload: anyPack(FileChangedSchema, m) })).kind,
  'shit.app.v1.OpenLinkedDocResponse.outcome': (m: OpenLinkedDocResponse) => linkedDocOutcome(m).kind,
  'shit.app.v1.OpenFileResponse.outcome': (m: OpenFileResponse) => fileOutcome(m).kind,
  'shit.app.v1.EditDocResponse.outcome': (m: EditDocResponse) => editOutcome(m).kind,
  'shit.app.v1.SettingValue.kind': (m: SettingValue) => settingValue(m),
  'shit.app.v1.GetShareResponse.state': (m: GetShareResponse) => shareState(m).kind,
};

// A value for a oneof's case: what a field of its type carries, something rather than its zero value.
function caseValue(f: DescField): unknown {
  if (f.fieldKind === 'message') {
    return f.message.typeName === AnySchema.typeName ? anyPack(SubscribeReviewResponseSchema, create(SubscribeReviewResponseSchema)) : create(f.message);
  }
  if (f.fieldKind === 'enum') return f.enum.values.at(-1)!.number;
  if (f.fieldKind !== 'scalar') throw new Error(`${f.toString()}: no value for a ${f.fieldKind} case`);
  switch (f.scalar) {
    case ScalarType.STRING:
      return 'x';
    case ScalarType.BYTES:
      return new Uint8Array([1]);
    case ScalarType.BOOL:
      return true;
    case ScalarType.INT64:
    case ScalarType.UINT64:
    case ScalarType.SINT64:
    case ScalarType.FIXED64:
    case ScalarType.SFIXED64:
      return 1n;
    default:
      return 1;
  }
}

const enumFields = instanceMessages().flatMap((m) => m.fields.filter(isEnum).map((f) => ({ key: `${m.typeName}.${f.name}`, message: m, field: f })));
const oneofs = instanceMessages().flatMap((m) =>
  m.oneofs.map((o) => ({ key: `${m.typeName}.${o.name}`, message: m, oneof: o })).filter(({ key }) => !LINE_BOUND.has(key)),
);

it('has a reading of every enum field and oneof the instance sends', () => {
  expect(enumFields.map((f) => f.key).sort()).toEqual(Object.keys(ENUMS).sort());
  expect(oneofs.map((o) => o.key).sort()).toEqual(Object.keys(ONEOFS).sort());
});

describe('an enum value this app doesn’t know reads apart from every known one', () => {
  it.each(enumFields)('$key', ({ key, message, field }) => {
    const read = ENUMS[key];
    const values = (field as DescField & { enum: { values: { number: number }[] } }).enum.values.map((v) => v.number);
    const newer = Math.max(...values) + 1;
    // Decoded from the bytes a newer shit sends, as the page receives it.
    const sent = fromBinary(message, newerMessage(message, { [field.localName]: newer } as never).value);
    const decoded = (sent as Record<string, unknown>)[field.localName] as number;
    expect(decoded).toBe(newer);
    const unknown = read(decoded);
    for (const v of values.filter((v) => v !== 0)) expect(unknown, `${key} = ${newer} reads as ${v} does`).not.toEqual(read(v));
  });
});

describe('a oneof case this app doesn’t know reads apart from every known one', () => {
  it.each(oneofs)('$key', ({ key, message, oneof }) => {
    const read = ONEOFS[key] as (m: unknown) => unknown;
    const sent: unknown = fromBinary(message, newerMessage(message).value);
    expect((sent as Record<string, { case: unknown }>)[oneof.localName].case).toBeUndefined();
    const unknown = read(sent);
    for (const f of oneof.fields) {
      const known = create(message, { [oneof.localName]: { case: f.localName, value: caseValue(f) } } as never);
      expect(unknown, `${key} reads as its ${f.name} case does`).not.toEqual(read(known));
    }
  });
});
