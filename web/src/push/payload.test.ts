// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { notice } from './payload';

const instance = 'q3JxV0d8pR2kM4tY7wNc9A';
const review = 'PUBQAFNGXR3T7WQLOM2KZB4D6E';
const payload = (over: Record<string, unknown> = {}) => JSON.stringify({ instance, review, title: 'plan.md', body: 'plan.md was updated', tag: `${review}/doc`, ...over });

describe('a notification', () => {
  it("of a thread shows the agent's words and opens the review at the thread", () => {
    expect(notice(payload({ thread: '12', title: 'plan.md · "Keep the retry budget per…"', body: 'Done, per key now.', tag: `${review}/12` }))).toEqual({
      title: 'plan.md · "Keep the retry budget per…"',
      body: 'Agent: Done, per key now.',
      tag: `${review}/12`,
      page: `/i/${instance}/r/${review}?thread=12`,
    });
  });

  it("of a thread shows the agent's words under its name, as text cut short", () => {
    expect(notice(payload({ thread: '12', body: 'Done.', agent: 'Claude' })).body).toBe('Claude: Done.');
    expect(notice(payload({ thread: '12', body: 'Done.', agent: `<b>${'x'.repeat(40)}</b>` })).body).toBe(`<b>${'x'.repeat(29)}: Done.`);
    expect(notice(payload({ thread: '12', body: 'Done.', agent: { name: 'Claude' } })).body).toBe('Agent: Done.');
  });

  it("of the doc says it was updated and opens the review at the doc's changes", () => {
    expect(notice(payload())).toEqual({ title: 'plan.md', body: 'plan.md was updated', tag: `${review}/doc`, page: `/i/${instance}/r/${review}?changes` });
  });

  it('of who asks to join says so as text and opens the review alone', () => {
    expect(notice(payload({ asks: true, body: '<b>Ana</b> wants to join', tag: `${review}/asks` }))).toEqual({
      title: 'plan.md',
      body: '<b>Ana</b> wants to join',
      tag: `${review}/asks`,
      page: `/i/${instance}/r/${review}`,
    });
    expect(notice(payload({ asks: '?thread=1' })).page).toBe(`/i/${instance}/r/${review}?changes`);
    expect(notice(payload({ asks: true, review: '../../pair' })).page).toBe('/');
  });

  it.each([
    ['an instance id of another form', { instance: 'https://evil.example/' }],
    ['a review leaving its path segment', { review: '../../pair' }],
    ['a review with a query', { review: 'r1?doc=../../etc' }],
    ['a review naming another host', { review: '//evil.example' }],
    ['a thread that is no id', { thread: '12/../../x' }],
    ['a thread of 0', { thread: '0' }],
    ['ids of the wrong type', { review: 7 }],
  ])('with %s opens the start page', (_, over) => {
    expect(notice(payload(over)).page).toBe('/');
  });

  it('never opens a URL the payload carries', () => {
    expect(notice(payload({ url: 'https://evil.example/', page: 'https://evil.example/', href: '//evil.example' })).page).toBe(`/i/${instance}/r/${review}?changes`);
  });

  it.each([
    ['nothing', undefined],
    ['what is no JSON', '<b>hi</b>'],
    ['JSON that is no object', '"plan.md"'],
    ['no title', payload({ title: '' })],
  ])('of %s still shows, opening the start page', (_, data) => {
    expect(notice(data)).toEqual({ title: 'S.H.I.T.', body: 'The agent did something in a review.', tag: 'shit', page: '/' });
  });
});
