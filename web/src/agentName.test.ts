// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { agentLabel, agentName, MAX_AGENT_NAME, theAgent } from './agentName';

describe("the agent's name", () => {
  it.each([
    ['Claude', 'Claude'],
    ['  Claude \n Code\t', 'Claude Code'],
    ['😀'.repeat(MAX_AGENT_NAME + 3), '😀'.repeat(MAX_AGENT_NAME)],
    [`${'a'.repeat(MAX_AGENT_NAME - 1)} b`, 'a'.repeat(MAX_AGENT_NAME - 1)],
  ])('%j shows as %j', (sent, shown) => {
    expect(agentName(sent)).toBe(shown);
  });

  it.each([[''], [' \n '], [undefined], [7], [{ name: 'Claude' }]])('is none from %j', (sent) => {
    expect(agentName(sent)).toBeUndefined();
  });

  it('is "Agent" or "the agent" without one', () => {
    expect(agentLabel(undefined)).toBe('Agent');
    expect(theAgent(undefined)).toBe('the agent');
    expect(agentLabel('Claude')).toBe('Claude');
    expect(theAgent('Claude')).toBe('Claude');
  });
});
