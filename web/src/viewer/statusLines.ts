// The words a desktop card's status lines say of its thread (Threads.tsx), shared with what shows a thread
// without its card (CirclePreview.tsx).
import type { Author } from '../api/threads';
import { TheAgent, theAgent } from '../agentName';
import { OWNER, theOwner, TheOwner, type Reader } from './reader';
import { agentHasIt, onItsWay, type Delivery, type ShownThread, type ThreadState } from './threadsModel';

// agent, here and below: the agent's name, if the review has one.
export function delivery(d: Delivery, agent?: string, reader: Reader = OWNER): string {
  switch (d) {
    case 'sending':
      return 'Sending…';
    case 'held':
      return reader.guest ? `${TheOwner(reader)} decides when ${theAgent(agent)} gets this` : `${TheAgent(agent)} hasn’t got this`;
    case 'waiting':
      return 'Not picked up yet';
    case 'pickedUp':
      return `Picked up by ${theAgent(agent)}`;
  }
}

export function resolvedBy(t: ShownThread, by: Author, agent?: string, reader: Reader = OWNER): string {
  switch (by) {
    case 'device':
      return `Resolved: it draws now on ${t.reporter || 'the device that reported it'}`;
    case 'owner':
      return `Resolved by ${reader.guest ? theOwner(reader) : 'you'}`;
    case 'agent':
      return `Resolved by ${theAgent(agent)}`;
    // A guest resolves nothing.
    case 'guest':
    case 'unknown':
      return 'Resolved';
  }
}

export function draftLine(t: ShownThread): string | undefined {
  if (t.draft === 'comment') return 'Your comment is a draft';
  if (t.draft === 'reply') return 'Your reply is a draft';
}

// The pen whenever the agent has the thread; it may be listening again, or gone, without replying.
export function penLine(t: ShownThread, agent?: string): string | undefined {
  if (t.resolved || !(t.agentWorking || agentHasIt(t))) return undefined;
  if (t.agentWorking) return `${TheAgent(agent)} is working on this`;
  return t.kind === 'edit_conflict' && t.comments.length === 0 ? `${TheAgent(agent)} is merging it` : delivery('pickedUp', agent);
}

// The status lines a card shows for its thread, in its order, each with its state's icon when it has one.
// Of the comments' deliveries, which a card shows under each, only the one the thread's state goes by, and the
// latest's when it waits for the owner.
export function statusLines(t: ShownThread, agent?: string, reader: Reader = OWNER): { icon?: ThreadState; text: string }[] {
  const lines: { icon?: ThreadState; text: string }[] = [];
  const way = onItsWay(t);
  if (way) lines.push({ icon: way, text: delivery(way, agent) });
  if (t.comments.at(-1)?.delivery === 'held') lines.push({ text: delivery('held', agent, reader) });
  const draft = draftLine(t);
  if (draft) lines.push({ icon: 'draft', text: draft });
  const pen = penLine(t, agent);
  if (pen) lines.push({ icon: 'agentOnIt', text: pen });
  if (t.resolved) lines.push({ text: resolvedBy(t, t.resolved.by, agent, reader) });
  return lines;
}
