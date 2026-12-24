import { describe, expect, it } from 'vitest';

import { sentenceAt } from './sentences';

describe('sentenceAt', () => {
  const sentence = (text: string, at: string | number) => {
    const r = sentenceAt(text, typeof at === 'number' ? at : text.indexOf(at));
    return r && text.slice(r.start, r.end);
  };

  it('ends a sentence at . ! ? or … followed by a space, keeping the mark', () => {
    const text = 'One. Two! Three? Four… Five';
    expect(sentence(text, 'ne')).toBe('One.');
    expect(sentence(text, 'wo')).toBe('Two!');
    expect(sentence(text, 'hree')).toBe('Three?');
    expect(sentence(text, 'our')).toBe('Four…');
    expect(sentence(text, 'ive')).toBe('Five');
  });

  it('ends the last sentence at the end of the text, with or without a mark', () => {
    expect(sentence('One. Two.', 'wo')).toBe('Two.');
    expect(sentence('One. Two', 'wo')).toBe('Two');
    expect(sentence('One. Two', 8)).toBe('Two');
  });

  it('does not end one at a mark inside a word or number', () => {
    expect(sentence('See v1.2 or a.b.c now. Next.', 'or')).toBe('See v1.2 or a.b.c now.');
    expect(sentence('It costs 3.50 today.', '50')).toBe('It costs 3.50 today.');
  });

  it('does not end one at a common abbreviation', () => {
    expect(sentence('Use a cache, e.g. Redis, here. Then go.', 'Redis')).toBe('Use a cache, e.g. Redis, here.');
    expect(sentence('That is, i.e. a Cache. Then.', 'Cache')).toBe('That is, i.e. a Cache.');
    expect(sentence('Ask Dr. Smith today. Then.', 'Smith')).toBe('Ask Dr. Smith today.');
    expect(sentence('One (cf. Fig. 2) here. Two.', 'here')).toBe('One (cf. Fig. 2) here.');
  });

  it('keeps a closing quote or bracket and a run of marks with the sentence they end', () => {
    expect(sentence('He said "stop." Then left.', 'stop')).toBe('He said "stop."');
    expect(sentence('It works (mostly.) Yes.', 'works')).toBe('It works (mostly.)');
    expect(sentence('Really?! Yes.', 'Really')).toBe('Really?!');
  });

  it('is the sentence before a space between two, and without the space at the text’s ends', () => {
    const text = '  One.  Two. ';
    expect(sentence(text, 0)).toBe('One.');
    expect(sentence(text, 6)).toBe('One.');
    expect(sentence(text, 7)).toBe('One.');
    expect(sentence(text, 8)).toBe('Two.');
    expect(sentence(text, text.length)).toBe('Two.');
  });

  it('is undefined over text of only space', () => {
    expect(sentenceAt('   ', 1)).toBeUndefined();
    expect(sentenceAt('', 0)).toBeUndefined();
  });
});
