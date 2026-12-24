import { describe, expect, it } from 'vitest';

import { readProperties } from './properties';
import { sharedRoles } from './roles';

// The roles as they show, and what the source says at each one's place.
function roles(yaml: string) {
  const source = `---\n${yaml}\n---`;
  const { authors, date, tags } = sharedRoles(readProperties(source, { start: 0, end: source.length })!);
  for (const t of [...authors, ...tags]) expect(source.slice(t.source.start, t.source.end)).toBe(t.text);
  if (date) expect(source.slice(date.written.source.start, date.written.source.end)).toBe(date.written.text);
  return { authors: authors.map((a) => a.text), date: date && `${date.updated ? 'Updated ' : ''}${date.reads}`, written: date?.written.text, tags: tags.map((t) => t.text) };
}

// As the app's other dates read here.
const reads = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12).toLocaleDateString(undefined, { dateStyle: 'medium' });

const NONE = { authors: [], date: undefined, written: undefined, tags: [] };

describe('sharedRoles', () => {
  it.each([
    ['author: Dana Whitfield', ['Dana Whitfield']],
    ['author: "Dana Whitfield"', ['Dana Whitfield']],
    ['author:\n  name: Dana\n  url: https://example.com', ['Dana']],
    ['author: [Dana, Sam]', ['Dana', 'Sam']],
    ['authors: Dana', ['Dana']],
    ['authors:\n  - Dana\n  - Sam', ['Dana', 'Sam']],
    ['authors:\n  - name: Dana\n    title: Lead\n  - name: Sam', ['Dana', 'Sam']],
    ['authors: [Sam]\nauthor: Dana', ['Dana']],
    ['author: 42\nauthors: [Sam]', ['Sam']],
    ['author:\nauthors: [Sam]', ['Sam']],
    ['author: [Dana, 42]\nauthors: [Sam]', ['Sam']],
    ['author:\n  url: https://example.com\nauthors: [Sam]', ['Sam']],
  ])('takes the authors of %j', (yaml, authors) => {
    expect(roles(yaml)).toEqual({ ...NONE, authors });
  });

  it.each(['updated', 'lastmod', 'last_modified', 'last_modified_at', 'modified', 'updatedDate'])('takes the last update from %s, over a created date', (key) => {
    expect(roles(`date: 2026-11-14\n${key}: 2026-12-02`)).toEqual({ ...NONE, date: `Updated ${reads(2026, 12, 2)}`, written: '2026-12-02' });
  });

  it('takes the last update from the date in a last_update group', () => {
    expect(roles('last_update:\n  author: Dana\n  date: 2026-12-02')).toEqual({ ...NONE, date: `Updated ${reads(2026, 12, 2)}`, written: '2026-12-02' });
    expect(roles('last_update: 2026-12-02')).toEqual(NONE);
  });

  it.each(['date', 'created', 'published', 'pubDate', 'publishDate'])('takes the created date from %s', (key) => {
    expect(roles(`${key}: 2026-11-14`)).toEqual({ ...NONE, date: reads(2026, 11, 14), written: '2026-11-14' });
  });

  it.each(['2026-11-14T23:30:00-11:00', '2026-11-14T00:30:00+14:00', '2026-11-14 23:59'])('shows %s as its date as written', (written) => {
    expect(roles(`date: ${written}`)).toEqual({ ...NONE, date: reads(2026, 11, 14), written });
    expect(roles(`updated: ${written}`)).toEqual({ ...NONE, date: `Updated ${reads(2026, 11, 14)}`, written });
  });

  it.each(['soon', '2026', '2026-02-30', '2026-13-01', '0026-12-02', '[2026-11-14]'])('gives way to the next key where a date is %s', (value) => {
    expect(roles(`updated: ${value}\nlastmod: 2026-12-02\ndate: 2026-11-14`).written).toBe('2026-12-02');
    expect(roles(`updated: ${value}\ndate: ${value}\ncreated: 2026-11-14`)).toEqual({ ...NONE, date: reads(2026, 11, 14), written: '2026-11-14' });
  });

  it.each([
    ['tags: [api, 2026, "rate limiting"]', ['api', '2026', 'rate limiting']],
    ['tags:\n  - api\n  -', ['api']],
    ['keywords: [relay]', ['relay']],
    ['keywords: [relay]\ntags: [api]', ['api']],
    ['tags: api\nkeywords: [relay]', ['relay']],
    ['tags: []\nkeywords: [relay]', ['relay']],
    ['tags: [api, [nested]]\nkeywords: [relay]', ['relay']],
  ])('takes the tags of %j', (yaml, tags) => {
    expect(roles(yaml)).toEqual({ ...NONE, tags });
  });

  it('finds none in keys of no shared role', () => {
    expect(roles('title: Rate limits\nstatus: draft\nafter: [a, b]\ndue: 2026-12-02')).toEqual(NONE);
  });
});
