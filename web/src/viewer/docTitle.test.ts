import { afterEach, describe, expect, it, vi } from 'vitest';

import * as docMarkdown from '../docMarkdown';
import { docTitle } from './docTitle';

const title = (markdown: string) => docTitle('docs/plan.md', markdown);

afterEach(() => vi.restoreAllMocks());

describe('a doc’s title', () => {
  it.each([
    ['its first level 1 heading', '## Before\n\n# Retry plan\n\n# Later\n'],
    ['an underlined heading', 'Retry plan\n==========\n'],
    ['its heading over its frontmatter’s title', '---\ntitle: Other\n---\n\n# Retry plan\n'],
    ['its frontmatter’s title without a level 1 heading', '---\ntitle: "Retry plan"\n# A comment\n---\n\n## Goals\n'],
    ['its frontmatter’s title when its level 1 heading has no words', '---\ntitle: Retry plan\n---\n\n# ![Logo](logo.png)\n'],
    ['a heading after a comment in a code block', '```sh\n# Install\n```\n\n# Retry plan\n'],
    ['its heading after a byte order mark', '\ufeff# Retry plan\n'],
    ['its frontmatter’s title after a byte order mark', '\ufeff---\ntitle: Retry plan\n---\n'],
    ['a heading other than a footnote’s', 'Text[^1].\n\n[^1]: # Note\n\n# Retry plan\n'],
  ])('is %s', (_, markdown) => expect(title(markdown)).toBe('Retry plan'));

  it.each([
    ['nothing else to go by', 'Some text.\n'],
    ['an empty title', '---\ntitle:\n---\n'],
    ['a title that isn’t text', '---\ntitle: [a, b]\n---\n'],
    ['frontmatter that doesn’t parse', '---\ntitle: "a\n---\n'],
  ])('is its file’s name with %s', (_, markdown) => expect(title(markdown)).toBe('plan.md'));

  it('is the file’s name for a file that isn’t markdown', () => expect(docTitle('src/run.sh')).toBe('run.sh'));

  it.each([
    ['# The **retry** `plan` of [the *API*](api.md) <kbd>v2</kbd> &amp; ~~more~~ ![Logo](logo.png)', 'The retry plan of the API v2 & more'],
    ['# Retry [plan][p] [![Build][b]][ci][^1]\n\n[p]: plan.md\n[b]: b.svg\n[ci]: ci\n[^1]: Note.', 'Retry plan'],
    ['Retry\nplan  \nfor<br>all\n===', 'Retry plan for all'],
    ['---\ntitle: |\n  Retry\n  plan\n---', 'Retry plan'],
    ['# Retry\u202e &#x2066;plan\u200f\t\u0007now\u0085', 'Retry plan now'],
  ])('is the words alone, on one line: %j', (markdown, words) => expect(title(markdown)).toBe(words));

  it('drops control and direction-changing characters from a file’s name', () => expect(docTitle('docs/\u202eplan\n.md')).toBe('plan .md'));

  it('is cut at 80 characters, never inside one', () => {
    expect(title(`# ${'😀'.repeat(81)}`)).toBe('😀'.repeat(80));
    expect(title(`# ${'a'.repeat(80)}`)).toBe('a'.repeat(80));
  });

  const long = (filler: string) => filler.repeat(Math.ceil(10_000 / filler.length));

  it('is found however far down the doc its heading is, with a definition from the doc’s end', () => {
    expect(title(`${long('Some text.\n\n')}# Retry [plan][p]\n\n${long('More.\n\n')}[p]: plan.md\n`)).toBe('Retry plan');
    // A code block goes on past where the first parse ends.
    expect(title(`# Retry [plan][p][^1]\n\n\`\`\`sh\n${long('ls\n')}\`\`\`\n\n[^1]: Note.\n[p]:\n  plan.md\n`)).toBe('Retry plan');
    expect(title(`\`\`\`sh\n${long('# Install\n')}\`\`\`\n\n# Retry plan\n`)).toBe('Retry plan');
  });

  it('takes no parse of a long doc’s rest', () => {
    const parse = vi.spyOn(docMarkdown, 'parseDoc');
    title(`# Retry plan\n\n${long('Some text.\n\n')}# Later\n`);
    expect(parse.mock.calls.map(([source]) => source.length)).toEqual([expect.toSatisfy((n: number) => n < 5000)]);
    parse.mockClear();
    title(long('## Goals\n\nSome text.\n\n'));
    expect(parse).not.toHaveBeenCalled();
  });
});
