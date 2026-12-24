// The words a desktop card's status lines say of its thread (Threads.tsx), shared with what shows a thread
// without its card (CirclePreview.tsx).
import type { Author } from '../api/threads';
import { TheAgent, theAgent } from '../agentName';
import { threadState, type Delivery, type ShownThread, type ThreadState } from './threadsModel';

// agent, here and below: the agent's name, if the review has one.
export function delivery(d: Delivery, agent?: string): string {
  if (d === 'sending') return 'Sending…';
  return d === 'waiting' ? 'Not picked up yet' : `Picked up by ${theAgent(agent)}`;
}

export function resolvedBy(t: ShownThread, by: Author, agent?: string): string {
  switch (by) {
    case 'device':
      return `Resolved: it draws now on ${t.reporter || 'the device that reported it'}`;
    case 'owner':
      return 'Resolved by you';
    case 'agent':
      return `Resolved by ${theAgent(agent)}`;
    case 'unknown':
      return 'Resolved';
  }
}

export function draftLine(t: ShownThread): string | undefined {
  if (t.draft === 'comment') return 'Your comment is a draft';
  if (t.draft === 'reply') return 'Your reply is a draft';
}

// The pen whenever the phone's marker shows it; the agent may be listening again, or gone, without replying.
export function penLine(t: ShownThread, agent?: string): string | undefined {
  if (t.resolved || !(t.agentWorking || threadState(t) === 'agentOnIt')) return undefined;
  if (t.agentWorking) return `${TheAgent(agent)} is working on this`;
  return t.kind === 'edit_conflict' && t.comments.length === 0 ? `${TheAgent(agent)} is merging it` : delivery('pickedUp', agent);
}

// The status lines a card shows for its thread, in its order, each with its state's icon when it has one.
// Of the comments' deliveries, which a card shows under each, only the latest's: the one the thread's state goes by.
export function statusLines(t: ShownThread, agent?: string): { icon?: ThreadState; text: string }[] {
  const lines: { icon?: ThreadState; text: string }[] = [];
  const last = t.comments.at(-1)?.delivery;
  if (last && last !== 'pickedUp') lines.push({ icon: last, text: delivery(last, agent) });
  const draft = draftLine(t);
  if (draft) lines.push({ icon: 'draft', text: draft });
  const pen = penLine(t, agent);
  if (pen) lines.push({ icon: 'agentOnIt', text: pen });
  if (t.resolved) lines.push({ text: resolvedBy(t, t.resolved.by, agent) });
  return lines;
}
