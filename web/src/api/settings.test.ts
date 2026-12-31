// @vitest-environment node
import 'fake-indexeddb/auto';

import { create } from '@bufbuild/protobuf';
import { anyUnpack } from '@bufbuild/protobuf/wkt';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';

import { ErrorCode, ResponseSchema } from '../protogen/shit/app/v1/envelope_pb';
import { GetSettingsResponseSchema, SetSettingRequestSchema, SetSettingResponseSchema } from '../protogen/shit/app/v1/settings_pb';
import { getSettings, setSetting } from './settings';
import { answer, nextRequest, setup } from './testing';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

const NAME = 'edits.agent_merges_conflicts';

describe('getSettings', () => {
  it('reads each setting with its value, unset for a type this app doesn’t know', async () => {
    const { client, connect } = await setup();
    const instance = await connect();
    const read = getSettings(client);
    const { request, delivery } = await nextRequest(instance);
    expect([request.method, delivery]).toEqual(['GetSettings', undefined]);
    await answer(instance, request.id, GetSettingsResponseSchema, {
      settings: [
        { name: NAME, value: { kind: { case: 'boolValue', value: false } } },
        { name: 'owner.name', value: { kind: { case: 'stringValue', value: '' } } },
        { name: 'later', value: {} },
      ],
    });
    expect(await read).toEqual([{ name: NAME, value: false }, { name: 'owner.name', value: '' }, { name: 'later' }]);
  });
});

describe('setSetting', () => {
  it.each([
    [NAME, false, 'boolValue'],
    ['owner.name', 'Sam', 'stringValue'],
  ])('sends the value as a query: %s = %s', async (name, value, kind) => {
    const { client, connect } = await setup();
    const instance = await connect();
    const set = setSetting(client, name, value);
    const { request, delivery } = await nextRequest(instance);
    expect([request.method, delivery]).toEqual(['SetSetting', undefined]);
    expect(anyUnpack(request.params!, SetSettingRequestSchema)).toMatchObject({ name, value: { kind: { case: kind, value } } });
    await answer(instance, request.id, SetSettingResponseSchema, {});
    await set;
  });

  it.each([ErrorCode.UNKNOWN_SETTING, ErrorCode.WRONG_SETTING_TYPE, ErrorCode.FAILED_PRECONDITION])('rejects with the instance’s error %s', async (code) => {
    const { client, connect } = await setup();
    const instance = await connect();
    const set = setSetting(client, NAME, true);
    // Handled here, so a rejection awaited later doesn't count as unhandled meanwhile.
    set.catch(() => {});
    const { request } = await nextRequest(instance);
    await instance.send(ResponseSchema, create(ResponseSchema, { id: request.id, outcome: { case: 'error', value: { code, message: 'refused' } } }));
    await expect(set).rejects.toMatchObject({ code, message: 'refused' });
  });
});
