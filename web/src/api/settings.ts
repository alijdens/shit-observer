// The config settings a paired browser reads and changes.
// Queries, never commands: a change replayed from the outbox after a newer one would undo it. A shit
// older than them rejects them as an unknown method (lacksMethod).
import { AppService } from '../protogen/shit/app/v1/api_pb';
import type { SettingValue as SettingValueMessage } from '../protogen/shit/app/v1/settings_pb';
import { declared, type Client } from './client';

export const GetSettings = declared(AppService.method.getSettings);
export const SetSetting = declared(AppService.method.setSetting);

export type SettingValue = boolean | string;

// Whether the agent merges an edit conflict, or the owner settles it by hand.
export const AGENT_MERGES_CONFLICTS = 'edits.agent_merges_conflicts';

// The owner's name, shown to the guests of the reviews they share.
export const OWNER_NAME = 'owner.name';

export interface Setting {
  name: string;
  // Unset for a type this app doesn't know, which a newer shit of its line may answer with.
  value?: SettingValue;
}

// The browser's settings, as the page reads and changes them.
export interface BrowserSettings {
  get(): Promise<Setting[]>;
  set(name: string, value: SettingValue): Promise<void>;
}

export function settingValue(m: SettingValueMessage | undefined): SettingValue | undefined {
  switch (m?.kind.case) {
    case 'boolValue':
    case 'stringValue':
      return m.kind.value;
    default:
      return undefined;
  }
}

export async function getSettings(client: Client): Promise<Setting[]> {
  const { settings } = await client.request(GetSettings, {});
  return settings.map(({ name, value }) => ({ name, value: settingValue(value) }));
}

// Rejects with a RequestError, UNKNOWN_SETTING for a name a browser may not change and WRONG_SETTING_TYPE
// for a value of another type than the setting's, FAILED_PRECONDITION for one it can't take, whose message says
// why to the owner, or NotConnectedError, as any query.
export async function setSetting(client: Client, name: string, value: SettingValue): Promise<void> {
  await client.request(SetSetting, {
    name,
    value: { kind: typeof value === 'string' ? { case: 'stringValue', value } : { case: 'boolValue', value } },
  });
}
