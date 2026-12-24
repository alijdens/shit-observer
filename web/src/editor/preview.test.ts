import { describe, expect, it } from 'vitest';

import { previewSource } from './preview';

// content with the first find of it as the range, or the point after it.
function preview(content: string, find: string, draft: string, after = false): string {
  const start = content.indexOf(find) + (after ? find.length : 0);
  return previewSource(content, { start, end: after ? start : start + find.length }, draft);
}

const LINKED = 'See [the relay][r].\n\nMore.\n\n[r]: https://example.com/relay\n';
const FOOTED = 'A claim.[^1]\n\nMore.\n\n[^1]: Its source.\n';
const LIST = '- one\n  - two\n    - deep\n';

describe('previewSource', () => {
  it.each<[string, string, string, string, string]>([
    ['a paragraph is the draft alone', 'One.\n\nTwo.\n', 'One.', 'One, **changed**.', 'One, **changed**.'],
    ['a diagram is the draft alone', '```mermaid\ngraph LR\n```\n', '```mermaid\ngraph LR\n```', '```mermaid\ngraph TD\n```', '```mermaid\ngraph TD\n```'],
    ['a list item', '- one\n- two\n', '- two', '- 2', '- 2'],
    ['a nested item loses its indentation', LIST, '    - deep', '    - deeper\n      still', '- deeper\n  still'],
    ['indented code outside a list keeps it', 'Text.\n\n    - not a list\n', '    - not a list', '    - still not', '    - still not'],
    ['a reference link brings its definition', LINKED, 'See [the relay][r].', 'Read [it][r].', '[r]: https://example.com/relay\n\n<!-- -->\n\nRead [it][r].'],
    ['a definition being edited is the draft’s alone', LINKED, '[r]: https://example.com/relay', '[r]: https://example.com/new', '[r]: https://example.com/new'],
    ['a footnote’s reference brings the footnote', FOOTED, 'A claim.[^1]', 'A bolder claim.[^1]', '[^1]: Its source.\n\n<!-- -->\n\nA bolder claim.[^1]'],
    ['a footnote shows its text', FOOTED, '[^1]: Its source.', '[^1]: A *better* source,\n    and more.', 'A *better* source,\nand more.'],
    ['frontmatter goes before the definitions', `---\na: 1\n---\n\n${LINKED}`, '---\na: 1\n---', '---\na: 2\n---', '---\na: 2\n---\n\n[r]: https://example.com/relay\n\n<!-- -->\n\n'],
    ['what looks like frontmatter past the doc’s start goes after them', `Text.\n\n---\n\n${LINKED}`, '---', '---\na: 2\n---', '[r]: https://example.com/relay\n\n<!-- -->\n\n---\na: 2\n---'],
  ])('%s', (_, content, find, draft, want) => {
    expect(preview(content, find, draft)).toBe(want);
  });

  it('a new item after a nested one loses its indentation', () => {
    expect(preview(LIST, '  - two\n    - deep', '    - new', true)).toBe('- new');
  });
});
