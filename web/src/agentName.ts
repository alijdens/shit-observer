// The agent's name, as the harness's plugin of the sharing session gave it, the owner sees on its
// comments and activity ("Claude"), or "Agent" without one. It comes from an instance, so it's text:
// shown as text, on one line and cut short.
export const MAX_AGENT_NAME = 32;

// The name to show from what an instance sent: undefined when there is none.
export function agentName(v: unknown): string | undefined {
  return oneLine(v, MAX_AGENT_NAME);
}

// A name on one line, of at most max characters, or undefined when there is none.
export function oneLine(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const name = [...v.replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim();
  return name || undefined;
}

// The agent's name as a comment's author or a sentence's subject: "Claude", or "Agent".
export const agentLabel = (name?: string): string => name ?? 'Agent';

// The agent inside a sentence: "Claude", or "the agent".
export const theAgent = (name?: string): string => name ?? 'the agent';

// The agent opening a sentence: "Claude", or "The agent".
export const TheAgent = (name?: string): string => name ?? 'The agent';
