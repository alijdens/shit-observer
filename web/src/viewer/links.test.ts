import { describe, expect, it } from 'vitest';

import { fileLinkOf, fragmentOf, isSharedDoc, linkedDocPath, linkTarget, namesSharedDoc, parseFileLink, reopening } from './links';

describe('isSharedDoc', () => {
  it('tells a path to the shared doc from its directory, however it is written', () => {
    for (const path of ['spec.md', './spec.md', 'sub/../spec.md', '../docs/spec.md']) expect(isSharedDoc(path, 'docs/spec.md'), path).toBe(true);
    expect(isSharedDoc('spec.md', 'spec.md')).toBe(true);
  });

  it('tells any other path apart', () => {
    for (const path of ['other.md', 'sub/spec.md', '../spec.md', '../../docs/spec.md', 'SPEC.md']) expect(isSharedDoc(path, 'docs/spec.md'), path).toBe(false);
  });
});

describe('namesSharedDoc', () => {
  it('tells the shared doc from the folder of the file the link is in, and from the project’s root', () => {
    for (const path of ['spec.md', './spec.md', '../docs/spec.md', 'docs/spec.md']) expect(namesSharedDoc(path, 'docs/spec.md', 'docs/spec.md'), path).toBe(true);
    expect(namesSharedDoc('../spec.md', 'docs/sub/linked.md', 'docs/spec.md')).toBe(true);
    expect(namesSharedDoc('README', 'README', 'README')).toBe(true);
  });

  it('tells a shared doc outside the project, of which a guest gets the name alone, by its name and not by its full path', () => {
    expect(namesSharedDoc('spec.md', 'spec.md', 'spec.md')).toBe(true);
    for (const path of ['/tmp/spec.md', '~/spec.md']) expect(namesSharedDoc(path, 'spec.md', 'spec.md'), path).toBe(false);
  });

  it('tells any other path apart', () => {
    for (const path of ['other.md', 'sub/spec.md', '../spec.md', '/spec.md', '/docs/spec.md', '~/docs/spec.md', 'SPEC.md']) expect(namesSharedDoc(path, 'docs/spec.md', 'docs/spec.md'), path).toBe(false);
  });
});

describe('fragmentOf', () => {
  it('takes a link to a place in the same doc, decoded, and no other', () => {
    expect(fragmentOf('#usage')).toBe('usage');
    expect(fragmentOf('#caf%C3%A9')).toBe('café');
    expect(fragmentOf('#100%')).toBe('100%');
    expect(fragmentOf('#')).toBe('');
    for (const href of ['other.md#usage', 'https://example.com/#usage', 'usage', '']) expect(fragmentOf(href), href).toBeUndefined();
  });
});

describe('linkedDocPath', () => {
  it('takes relative links to markdown files, relative to the shared doc’s directory', () => {
    expect(linkedDocPath('other.md', 'docs/spec.md', 'docs/spec.md')).toBe('other.md');
    expect(linkedDocPath('./sub/a.MD', 'docs/spec.md', 'docs/spec.md')).toBe('sub/a.MD');
    expect(linkedDocPath('../README.md#usage', 'docs/spec.md', 'docs/spec.md')).toBe('../README.md');
    expect(linkedDocPath('my%20notes.md?x=1', 'spec.md', 'spec.md')).toBe('my notes.md');
  });

  it('resolves a link in a linked doc from that doc’s directory', () => {
    expect(linkedDocPath('c.md', 'a/b/linked.md', 'docs/spec.md')).toBe('../a/b/c.md');
    expect(linkedDocPath('../spec.md', 'docs/sub/linked.md', 'docs/spec.md')).toBe('spec.md');
  });

  it('leaves paths above the root for the instance to refuse', () => {
    expect(linkedDocPath('../../../etc/x.md', 'docs/spec.md', 'docs/spec.md')).toBe('../../../etc/x.md');
  });

  it('takes no other path, which only OpenFile opens', () => {
    for (const link of ['/abs/a.md', '\\a.md', 'main.go', 'image.png', 'notes.mdx', 'notes.md.txt', 'dir/', '%E0%A4%A.md', '?x=1']) {
      expect(linkedDocPath(link, 'docs/spec.md', 'docs/spec.md'), link).toBeUndefined();
    }
  });
});

describe('parseFileLink', () => {
  it('reads the path, percent-decoded, without the query', () => {
    expect(parseFileLink('docs/foo.md')).toEqual({ path: 'docs/foo.md', line: 0, fragment: '' });
    expect(parseFileLink('my%20notes.md?x=1')).toEqual({ path: 'my notes.md', line: 0, fragment: '' });
    expect(parseFileLink('~/other/plan.md')).toEqual({ path: '~/other/plan.md', line: 0, fragment: '' });
    expect(parseFileLink('/abs/a%3A1.go')).toEqual({ path: '/abs/a:1.go', line: 0, fragment: '' });
    // A % of the name's own.
    expect(parseFileLink('100%.md')).toEqual({ path: '100%.md', line: 0, fragment: '' });
  });

  it('reads a line from :<line> or #L<line>, the fragment’s first', () => {
    expect(parseFileLink('main.go:42')).toEqual({ path: 'main.go', line: 42, fragment: '' });
    expect(parseFileLink('main.go#L42')).toEqual({ path: 'main.go', line: 42, fragment: '' });
    expect(parseFileLink('main.go#L42-L50')).toEqual({ path: 'main.go', line: 42, fragment: '' });
    expect(parseFileLink('main.go:7#L42')).toEqual({ path: 'main.go', line: 42, fragment: '' });
    expect(parseFileLink('main.go:7?x#L42')).toEqual({ path: 'main.go', line: 42, fragment: '' });
    for (const link of ['main.go:0', 'main.go:', 'main.go:1234567890', 'main.go:x']) expect(parseFileLink(link)?.line, link).toBe(0);
    expect(parseFileLink('main.go:0')?.path).toBe('main.go:0');
  });

  it('reads any other fragment, decoded', () => {
    expect(parseFileLink('other.md#caf%C3%A9')).toEqual({ path: 'other.md', line: 0, fragment: 'café' });
    expect(parseFileLink('other.md:3#usage')).toEqual({ path: 'other.md', line: 3, fragment: 'usage' });
    expect(parseFileLink('other.md#L0')).toEqual({ path: 'other.md', line: 0, fragment: 'L0' });
  });

  it('reads no file from a link without a path', () => {
    for (const link of ['', '#usage', '?x=1', '?x#y']) expect(parseFileLink(link), link).toBeUndefined();
  });
});

describe('fileLinkOf', () => {
  it('writes a link the instance reads back as parsed, whatever its path holds', () => {
    for (const link of ['docs/foo.md', 'my%20notes.md', '~/other/plan.md', '/abs/a%3A1.go', 'main.go:42', 'other.md:3#usage', 'other.md#caf%C3%A9', 'a%23b.md', 'a%3Fb.md#x%23y', '100%.md']) {
      const parsed = parseFileLink(link)!;
      expect(parseFileLink(fileLinkOf(parsed)), link).toEqual(parsed);
    }
  });

  it('writes a link the viewer still reads as a file, for a name that is also a scheme', () => {
    for (const link of ['data#L3', 'file#L3', 'tel?x#L5551234', 'Makefile:7']) {
      const written = fileLinkOf(parseFileLink(link)!);
      expect(linkTarget(written), link).toEqual({ kind: 'file', link: written });
    }
  });

  it('writes the path, the line and the fragment alone, nothing else of the link', () => {
    expect(fileLinkOf(parseFileLink('a b/c.go?raw=1#L5-L9')!)).toBe('a%20b/c.go#L5');
    expect(fileLinkOf(parseFileLink('notes.md#a"b<c>')!)).toBe('notes.md#a%22b%3Cc%3E');
  });
});

describe('reopening', () => {
  it('opens a path from the project’s root from itself, by its name', () => {
    expect(reopening('docs/notes/plan.md')).toEqual({ from: 'docs/notes/plan.md', link: 'plan.md' });
    expect(reopening('README.md')).toEqual({ from: 'README.md', link: 'README.md' });
    expect(reopening('docs/a:1#b?.md')).toEqual({ from: 'docs/a:1#b?.md', link: 'a%3A1%23b%3F.md' });
  });

  it('opens a ~/… or absolute path as a link of its own', () => {
    expect(reopening('~/other/plan.md')).toEqual({ from: '', link: '~/other/plan.md' });
    expect(reopening('/tmp/my notes/a:1.md')).toEqual({ from: '', link: '/tmp/my%20notes/a%3A1.md' });
  });

  it('writes links the instance reads back as the name or path', () => {
    expect(parseFileLink(reopening('docs/a:1#b?.md').link)!.path).toBe('a:1#b?.md');
    expect(parseFileLink(reopening('/tmp/my notes/a:1.md').link)!.path).toBe('/tmp/my notes/a:1.md');
  });
});

describe('linkTarget', () => {
  it('opens any path through the instance, as written', () => {
    for (const href of ['other.md', './sub/a.MD', '../README.md#usage', 'my%20notes.md?x=1', '/abs/a.md', '~/plan.md', 'main.go:42', 'Makefile:7#x', 'image.png', 'dir/', '%E0%A4%A.md']) {
      expect(linkTarget(href), href).toEqual({ kind: 'file', link: href });
    }
  });

  it('opens web and mail links, at the URL as parsed', () => {
    for (const [href, url] of [
      ['https://example.com/a.md', 'https://example.com/a.md'],
      ['http://example.com', 'http://example.com/'],
      ['HTTPS://Example.COM/a b?q=<b>#x', 'https://example.com/a%20b?q=%3Cb%3E#x'],
      ['http:example.com', 'http://example.com/'],
      ['mailto:me@example.com', 'mailto:me@example.com'],
      ['MailTo:me@example.com?subject=a b', 'mailto:me@example.com?subject=a%20b'],
    ]) {
      expect(linkTarget(href), href).toEqual({ kind: 'web', url });
    }
  });

  it('shows every other target without following it', () => {
    for (const href of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd.md',
      'ftp://example.com/a.md',
      'shit:thread/12',
      'vbscript:msgbox',
      'https://',
      'http://exa mple.com',
      '//example.com/a.md',
      '\\\\host\\share\\a.md',
      'C:/x/a.md',
      'javascript:1',
      'VBScript:1',
      'data:1',
      'file:1',
      'tel:5551234',
      'sms:5551234',
      '#section',
      '?x=1',
      '',
    ]) {
      expect(linkTarget(href), href).toEqual({ kind: 'other', href });
    }
  });
});
