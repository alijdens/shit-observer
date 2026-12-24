// The threads and helpers of the tests of what the agent did: its toasts, and the glow of the thread
// opened from one.
import { act, screen } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';

import { Author, PlacementState } from '../protogen/shit/app/v1/thread_pb';
import type { InstanceEvent } from './scriptedReview';
import { commentMessage, commentOf, threadMessage, type ThreadInit } from './screenTesting';

export const asked = (id: bigint, quote: string) => threadMessage(id, [commentMessage(id * 10n, Author.OWNER, `About ${quote}`, true, id)], PlacementState.UNCHANGED, quote);
export const spec = asked(7n, 'Spec');
export const other = asked(8n, 'Other');
export const agentReply = (id: bigint, thread: bigint): InstanceEvent => ({ kind: 'commentAdded', comment: commentOf(commentMessage(id, Author.AGENT, `Answer ${id}`, false, thread)) });
export const resolvedNow = (t: ThreadInit): InstanceEvent => ({ kind: 'threadUpdated', thread: t.id, resolved: { by: 'agent', at: new Date() } });
export const toast = () => screen.queryByRole('button', { name: /^The agent / });
export const card = (quote: string) => screen.getByRole('article', { name: `Thread on “${quote}”` });
// The comments glowing in a card, by their text.
export const glowing = (card: HTMLElement) => [...card.querySelectorAll('li.comment.glow')].map((li) => li.querySelector('.comment-text')!.textContent);
export const answered = () => screen.getByRole('button', { name: 'The agent answered a thread' });

// The window, played by the test: the cards of the threads it names are in it, the others aren't.
export function cardsInWindow() {
  const observers: { callback: IntersectionObserverCallback; targets: Set<Element> }[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly o: (typeof observers)[number];
      constructor(callback: IntersectionObserverCallback) {
        this.o = { callback, targets: new Set() };
        observers.push(this.o);
      }
      observe(el: Element) {
        this.o.targets.add(el);
      }
      unobserve(el: Element) {
        this.o.targets.delete(el);
      }
      disconnect() {
        this.o.targets.clear();
      }
    },
  );
  onTestFinished(() => void vi.unstubAllGlobals());
  return (...keys: string[]) =>
    act(() => {
      for (const o of observers) {
        const entries = [...o.targets].map((target) => ({ target, isIntersecting: keys.includes((target as HTMLElement).dataset.thread!) }));
        o.callback(entries as unknown as IntersectionObserverEntry[], {} as IntersectionObserver);
      }
    });
}
