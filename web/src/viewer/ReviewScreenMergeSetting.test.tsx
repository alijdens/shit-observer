// The "Let Claude merge conflicts" switch in the review bar's ⋯.
import { act, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { AGENT_MERGES_CONFLICTS } from '../api/settings';
import { ErrorCode } from '../protogen/shit/app/v1/envelope_pb';
import { liveScreen, nextCall, settle } from './screenTesting';

const SETTING = (value: boolean) => [{ name: AGENT_MERGES_CONFLICTS, value }];

// ⋯ opened, its panel's items there only while it is.
function openMore() {
  const header = screen.getByRole('banner');
  act(() => within(header).getByRole('button', { name: 'More' }).click());
  return within(header);
}

// What the setting says under itself of a failure, its switch shown or not.
const failure = () => within(screen.getByText('Let the agent merge conflicts').parentElement!).queryByRole('status');

const merge = (name = 'Let the agent merge conflicts') => screen.getByRole('switch', { name });

describe('the merge setting in ⋯', () => {
  it('shows the instance’s setting, named for the review’s agent, with what it does', async () => {
    const { review } = liveScreen([], { takesEdits: true, agentName: 'Claude' }, { settings: SETTING(false) });
    openMore();
    await settle(() => {});
    expect(review.waiting('getSettings')).toHaveLength(1);
    expect(screen.getByText('Let Claude merge conflicts')).toBeInTheDocument();
    expect(screen.getByText(/Claude merges them, or asks you when it can’t tell/)).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /merge conflicts/ })).not.toBeInTheDocument();
    await settle(() => review.waiting('getSettings')[0].answer());
    expect(merge('Let Claude merge conflicts')).toHaveAttribute('aria-checked', 'false');
    expect(merge('Let Claude merge conflicts')).toHaveAccessibleDescription(/Claude merges them, or asks you when it can’t tell/);
  });

  it('says "the agent" for a review whose agent has no name', async () => {
    const { review } = liveScreen([], { takesEdits: true }, { settings: SETTING(true), answering: ['getSettings'] });
    openMore();
    await settle(() => {});
    expect(review.waiting('getSettings')).toHaveLength(0);
    expect(merge()).toHaveAttribute('aria-checked', 'true');
  });

  it('changes the setting with the switch, which stays as flipped once the instance has it', async () => {
    const { review } = liveScreen([], { takesEdits: true }, { settings: SETTING(true), answering: ['getSettings'] });
    openMore();
    await settle(() => {});
    act(() => merge().click());
    expect(merge()).toHaveAttribute('aria-checked', 'false');
    const call = await nextCall(review, 'setSetting');
    expect(call.args).toEqual([AGENT_MERGES_CONFLICTS, false]);
    // A second press while the first is being saved sends nothing.
    act(() => merge().click());
    expect(review.waiting('setSetting')).toHaveLength(1);
    await settle(() => call.answer());
    expect(merge()).toHaveAttribute('aria-checked', 'false');
    expect(failure()).not.toBeInTheDocument();
  });

  it('puts the switch back and says why when the instance refuses the change', async () => {
    const { review } = liveScreen([], { takesEdits: true }, { settings: SETTING(true), answering: ['getSettings'] });
    openMore();
    await settle(() => {});
    act(() => merge().click());
    const call = await nextCall(review, 'setSetting');
    await settle(() => call.refuse(ErrorCode.INTERNAL, 'the config file is read-only'));
    expect(merge()).toHaveAttribute('aria-checked', 'true');
    expect(failure()).toHaveTextContent("Couldn't change it: the config file is read-only");
    expect(merge()).toHaveAccessibleDescription(/the config file is read-only/);
  });

  it('says why in place of the switch when the setting can’t be read', async () => {
    const { review } = liveScreen([], { takesEdits: true }, { settings: SETTING(true) });
    openMore();
    await settle(() => {});
    await settle(() => review.waiting('getSettings')[0].refuse(ErrorCode.INTERNAL, 'config unreadable'));
    expect(failure()).toHaveTextContent('config unreadable');
    expect(screen.queryByRole('switch', { name: /merge conflicts/ })).not.toBeInTheDocument();
  });

  it('says so in place of the switch when the instance has no such setting', async () => {
    liveScreen([], { takesEdits: true }, { settings: [], answering: ['getSettings'] });
    openMore();
    await settle(() => {});
    expect(failure()).toHaveTextContent('shit has no such setting');
    expect(screen.queryByRole('switch', { name: /merge conflicts/ })).not.toBeInTheDocument();
  });

  it('is left out of ⋯ for an instance that takes no edits', async () => {
    const { review } = liveScreen([], { takesEdits: false }, { settings: SETTING(true) });
    openMore();
    await settle(() => {});
    expect(screen.queryByRole('switch', { name: /merge conflicts/ })).not.toBeInTheDocument();
    expect(review.waiting('getSettings')).toHaveLength(0);
  });
});
