// What the rendered editor holds: only what it renders and can write, so whatever else is typed or pasted is
// text. It comes in two flavours: the comment box's, drawn with the
// card's elements for the card's styles, and the doc's, whose blocks are edited where they read,
// drawn with the doc's own elements.
import { Schema, type DOMOutputSpec, type NodeSpec, type TagParseRule } from 'prosemirror-model';

// Where what the editor writes goes, which the schema, the conversions and the typing rules are made from.
export interface Flavour {
  name: 'comment' | 'doc';
  schema: Schema;
}

// Whether pasted HTML's inline style says so, read from the attribute's text: the page's security policy
// keeps inline styles from applying, even to HTML only being parsed.
const styled = (dom: HTMLElement, what: RegExp) => what.test(dom.getAttribute('style') ?? '');

function makeSchema(name: Flavour['name']): Schema {
  const doc = name === 'doc';
  const headings: TagParseRule[] = [1, 2, 3, 4, 5, 6].flatMap((level) => [
    { tag: `h${level}`, attrs: { level } },
    ...(doc ? [] : [{ tag: `p.comment-heading.level-${level}`, attrs: { level }, priority: 60 }]),
  ]);
  // The doc's markdown is the owner's file: a hard break keeps the form it was written in, a backslash or
  // trailing spaces, and a line ending inside a paragraph stays where it was, shown as the space the doc
  // shows it as.
  const breaks: Record<string, NodeSpec> = doc
    ? {
        hard_break: {
          group: 'inline',
          inline: true,
          selectable: false,
          attrs: { form: { default: '\\', validate: 'string' } },
          parseDOM: [{ tag: 'br' }],
          toDOM: (): DOMOutputSpec => ['br'],
          leafText: () => '\n',
        },
        // Not editable, or the caret could go into its space, which typing would add to.
        soft_break: {
          group: 'inline',
          inline: true,
          selectable: false,
          // As text, such as what is copied, it is the space it shows as.
          leafText: () => ' ',
          toDOM: (): DOMOutputSpec => ['span', { class: 'soft-break', contenteditable: 'false' }, ' '],
        },
      }
    : { hard_break: { group: 'inline', inline: true, selectable: false, parseDOM: [{ tag: 'br' }], toDOM: (): DOMOutputSpec => ['br'] } };
  return new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { group: 'block', content: 'inline*', parseDOM: [{ tag: 'p' }], toDOM: (): DOMOutputSpec => ['p', 0] },
      heading: {
        group: 'block',
        content: 'inline*',
        attrs: { level: { default: 1, validate: 'number' } },
        defining: true,
        parseDOM: headings,
        toDOM: (n): DOMOutputSpec => (doc ? [`h${n.attrs.level}`, 0] : ['p', { class: `comment-heading level-${n.attrs.level}` }, 0]),
      },
      code_block: {
        group: 'block',
        content: 'text*',
        marks: '',
        // The info string after the fence: the language, and whatever follows it.
        attrs: { info: { default: '', validate: 'string' } },
        code: true,
        defining: true,
        parseDOM: [
          {
            tag: 'pre',
            preserveWhitespace: 'full',
            // A fence's info string is one line.
            getAttrs: (dom) => ({ info: dom.getAttribute('data-info')?.replace(/[\r\n]+/g, ' ') ?? /(?:^|\s)language-(\S+)/.exec(dom.querySelector('code')?.className ?? '')?.[1] ?? '' }),
          },
        ],
        // A phone's keyboard would correct code as prose.
        toDOM: (n): DOMOutputSpec => ['pre', { 'data-info': n.attrs.info, spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }, ['code', 0]],
      },
      blockquote: {
        group: 'block',
        content: 'block+',
        defining: true,
        parseDOM: [{ tag: 'blockquote' }],
        toDOM: (): DOMOutputSpec => (doc ? ['blockquote', 0] : ['blockquote', { class: 'quote whole' }, 0]),
      },
      bullet_list: { group: 'block', content: 'list_item+', parseDOM: [{ tag: 'ul' }], toDOM: (): DOMOutputSpec => ['ul', 0] },
      ordered_list: {
        group: 'block',
        content: 'list_item+',
        attrs: { start: { default: 1, validate: 'number' } },
        parseDOM: [{ tag: 'ol', getAttrs: (dom) => ({ start: Number(dom.getAttribute('start') ?? 1) || 1 }) }],
        toDOM: (n): DOMOutputSpec => ['ol', n.attrs.start === 1 ? {} : { start: n.attrs.start }, 0],
      },
      list_item: { content: 'paragraph block*', defining: true, parseDOM: [{ tag: 'li' }], toDOM: (): DOMOutputSpec => ['li', 0] },
      text: { group: 'inline' },
      ...breaks,
    },
    marks: {
      // No href in the box: a comment's text never becomes an address to navigate to.
      link: {
        attrs: { href: { validate: 'string' }, title: { default: null, validate: 'string|null' } },
        inclusive: false,
        parseDOM: [
          { tag: 'a[data-href]', getAttrs: (dom) => ({ href: dom.getAttribute('data-href'), title: dom.getAttribute('data-title') }) },
          { tag: 'a[href]', getAttrs: (dom) => ({ href: dom.getAttribute('href'), title: dom.getAttribute('title') }) },
        ],
        toDOM: (m): DOMOutputSpec => ['a', { class: 'not-followed', title: m.attrs.href, 'data-href': m.attrs.href, 'data-title': m.attrs.title }, 0],
      },
      em: {
        parseDOM: [{ tag: 'i' }, { tag: 'em' }, { tag: 'span', consuming: false, getAttrs: (dom) => styled(dom, /font-style:\s*italic/i) && null }],
        toDOM: (): DOMOutputSpec => ['em', 0],
      },
      strong: {
        parseDOM: [
          { tag: 'strong' },
          // Google Docs wraps what it copies in a <b> of normal weight.
          { tag: 'b', getAttrs: (dom) => !styled(dom, /font-weight:\s*(normal|400)/i) && null },
          { tag: 'span', consuming: false, getAttrs: (dom) => styled(dom, /font-weight:\s*(bold|[5-9]00)/i) && null },
        ],
        toDOM: (): DOMOutputSpec => ['strong', 0],
      },
      code: { code: true, parseDOM: [{ tag: 'code' }], toDOM: (): DOMOutputSpec => ['code', 0] },
    },
  });
}

// The comment box's.
export const schema = makeSchema('comment');

export const commentFlavour: Flavour = { name: 'comment', schema };
export const docFlavour: Flavour = { name: 'doc', schema: makeSchema('doc') };

export function flavourOf(s: Schema): Flavour {
  return s === docFlavour.schema ? docFlavour : commentFlavour;
}
