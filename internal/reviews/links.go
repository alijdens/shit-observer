package reviews

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"

	"github.com/alijdens/shit-observer/internal/store"
)

// A comment's shit: links: references to a thread of its review, a comment in one or a passage of its files.
// The viewer finds the same links (web/src/viewer/threadRefs.ts),
// both held to the shared cases in testdata/comment-links.json.

// refKind is what a reference names.
type refKind string

const (
	refThread  refKind = "thread"
	refComment refKind = "comment"
	refPassage refKind = "passage"
)

// commentLink is a shit: link of a comment's text: its destination as the parser reads it, and what it
// names, none when it's malformed.
type commentLink struct {
	destination string
	kind        refKind
	id          uint64
	// quotes tells whether it is a shit:passage link, which quotes its passage as its title and names
	// nothing until its passage has an id (linkPassages). inline is set on one written inline.
	quotes bool
	inline *inlineLink
}

// inlineLink is where a link written inline is in its text.
type inlineLink struct {
	// source is the link as typed, from its destination to its title's end, and title its title.
	source, title string
	// start and end are the bytes source is at.
	start, end int
}

func (l commentLink) malformed() bool { return l.kind == "" }

var (
	commentParser = newCommentParser()
	// The scheme in any case, as a URI's; the path exactly, a decimal id with no leading zero.
	shitScheme = regexp.MustCompile(`(?i)^shit:`)
	refPath    = regexp.MustCompile(`^(thread|comment|passage)/([1-9][0-9]*)$`)
	// passageDestination starts a link's destination that means to be one to a passage.
	passageDestination = regexp.MustCompile(`^<?(?i:shit):passage\b`)
	// passageLink is the start of what is written as an inline link to a passage, and quotedPassageLink that of one
	// with a quote, up to what opens the quote.
	passageLink       = regexp.MustCompile(`\]\(\s*(<?(?i:shit):passage\b)`)
	quotedPassageLink = regexp.MustCompile(`\]\(\s*(<?(?i:shit):passage>?\s+(["'(]))`)
	// quoteEnd is the rest of a link after what opens its quote, through its ).
	quoteEnd = map[byte]*regexp.Regexp{
		'"':  regexp.MustCompile(`(?s)^(?:\\.|[^\\])*?"\s*\)`),
		'\'': regexp.MustCompile(`(?s)^(?:\\.|[^\\])*?'\s*\)`),
		'(':  regexp.MustCompile(`(?s)^(?:\\.|[^\\])*?\)\s*\)`),
	}
)

// commentLinks are the shit: links of text, in order, found with a CommonMark parser with GFM as the
// viewer finds them: inline, reference-style and autolinks, not those in code, images or raw HTML. broken
// are the starts of what was written as a link to a passage outside code and isn't a link, such as one
// whose quote holds an unescaped ".
func commentLinks(src string) (links []commentLink, broken []string) {
	b := []byte(src)
	found := &foundLinks{inline: map[ast.Node]inlineLink{}, broken: map[int]string{}}
	pc := parser.NewContext()
	pc.Set(foundLinksKey, found)
	doc := commentParser.Parse(text.NewReader(b), parser.WithContext(pc))
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		var dest string
		switch n := n.(type) {
		case *ast.Image, *ast.CodeSpan:
			return ast.WalkSkipChildren, nil
		case *ast.Link:
			dest = decodeDestination(n.Destination)
		case *ast.AutoLink:
			if n.AutoLinkType != ast.AutoLinkURL {
				return ast.WalkContinue, nil
			}
			dest = string(n.URL(b))
		default:
			return ast.WalkContinue, nil
		}
		if l, ok := shitLink(dest); ok {
			if at, ok := found.inline[n]; ok {
				l.inline = &at
			}
			links = append(links, l)
		}
		return ast.WalkContinue, nil
	})
	return links, found.brokenIn(doc, b)
}

// foundLinks is what linkParser finds in a text, kept in its parse's context.
type foundLinks struct {
	inline map[ast.Node]inlineLink
	// parsed is where each inline link and image is, from its destination on.
	parsed []text.Segment
	// broken are the starts of the links to passages that aren't links as written, by where they are.
	broken map[int]string
}

// brokenIn are the broken links to passages of b, parsed as doc, in its order: those linkParser found, and those it
// never saw the end of, such as one in an HTML block or whose text a bare URL took in.
func (f *foundLinks) brokenIn(doc ast.Node, b []byte) []string {
	var code []text.Segment
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n := n.(type) {
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			for i := range n.Lines().Len() {
				code = append(code, n.Lines().At(i))
			}
		case *ast.CodeSpan:
			first, ok1 := n.FirstChild().(*ast.Text)
			last, ok2 := n.LastChild().(*ast.Text)
			if ok1 && ok2 {
				span := text.NewSegment(first.Segment.Start, last.Segment.Stop)
				code = append(code, span)
				f.cutByCode(span, restOfBlock(n, b, span.Stop), b)
			}
		}
		return ast.WalkContinue, nil
	})
	for _, m := range passageLink.FindAllSubmatchIndex(b, -1) {
		at := m[2]
		holds := func(s text.Segment) bool { return s.Start <= at && at < s.Stop }
		if f.broken[at] != "" || slices.ContainsFunc(code, holds) || slices.ContainsFunc(f.parsed, holds) {
			continue
		}
		line, _, _ := bytes.Cut(b[at:], []byte("\n"))
		f.broken[at] = string(line)
	}
	var out []string
	for _, at := range slices.Sorted(maps.Keys(f.broken)) {
		out = append(out, f.broken[at])
	}
	return out
}

// cutByCode adds the links to passages that start in the code span at span of b and end in rest, what follows the
// span, before another starts: a backtick in their quote closed a span that a stray one before them opened. One that
// ends in the span, or nowhere, is code.
func (f *foundLinks) cutByCode(span text.Segment, rest, b []byte) {
	in := b[span.Start:span.Stop]
	if next := passageLink.FindIndex(rest); next != nil {
		rest = rest[:next[0]]
	}
	for _, m := range quotedPassageLink.FindAllSubmatchIndex(in, -1) {
		end := quoteEnd[in[m[4]]]
		if !end.Match(in[m[5]:]) && end.Match(rest) {
			f.broken[span.Start+m[2]] = string(in[m[2]:])
		}
	}
}

// restOfBlock is the text of the block n is in, such as its paragraph, from the byte from of b on.
func restOfBlock(n ast.Node, b []byte, from int) []byte {
	for n.Type() != ast.TypeBlock {
		n = n.Parent()
	}
	var rest []byte
	for i := range n.Lines().Len() {
		if l := n.Lines().At(i); l.Stop > from {
			rest = append(rest, b[max(l.Start, from):l.Stop]...)
		}
	}
	return rest
}

var foundLinksKey = parser.NewContextKey()

// linkParser is goldmark's link parser, recording where the inline links are, which their nodes don't say, and
// the links to passages that aren't links as written.
type linkParser struct{ parser.InlineParser }

func newCommentParser() parser.Parser {
	inline := parser.DefaultInlineParsers()
	for i, p := range inline {
		// Replaced rather than run before it: parsing the end of a link changes the parser's state.
		if p.Value == parser.NewLinkParser() {
			inline[i].Value = linkParser{parser.NewLinkParser()}
		}
	}
	inline = append(inline, util.Prioritized(checkboxParser{extension.NewTaskCheckBoxParser()}, 0))
	return goldmark.New(
		goldmark.WithParser(parser.NewParser(
			parser.WithBlockParsers(parser.DefaultBlockParsers()...),
			parser.WithInlineParsers(inline...),
			parser.WithParagraphTransformers(parser.DefaultParagraphTransformers()...),
		)),
		// GFM's, but for the task lists checkboxParser reads.
		goldmark.WithExtensions(extension.Linkify, extension.Table, extension.Strikethrough),
	).Parser()
}

// checkboxParser is goldmark's parser of a task list's checkboxes, which takes [x] for one whatever follows it, made
// to need whitespace after it, as GFM and the viewer do: - [x](shit:thread/9) is a link.
type checkboxParser struct{ parser.InlineParser }

func (p checkboxParser) Parse(parent ast.Node, block text.Reader, pc parser.Context) ast.Node {
	if line, _ := block.PeekLine(); len(line) <= len("[x]") || !util.IsSpace(line[len("[x]")]) {
		return nil
	}
	return p.InlineParser.Parse(parent, block, pc)
}

func (p linkParser) CloseBlock(parent ast.Node, block text.Reader, pc parser.Context) {
	p.InlineParser.(parser.CloseBlocker).CloseBlock(parent, block, pc)
}

func (p linkParser) Parse(parent ast.Node, block text.Reader, pc parser.Context) ast.Node {
	line, _ := block.PeekLine()
	startLine, start := block.Position()
	n := p.InlineParser.Parse(parent, block, pc)
	// The end of a link's text, then its destination, or a definition's that isn't one.
	if len(line) < 2 || line[0] != ']' || line[1] != '(' && line[1] != ':' {
		return n
	}
	endLine, end := block.Position()
	defer block.SetPosition(endLine, end)
	block.SetPosition(startLine, start)
	block.Advance(2)
	block.SkipSpaces()
	rest, dest := block.PeekLine()
	found := pc.Get(foundLinksKey).(*foundLinks)
	// A reference to a definition of the link's text ends at the ], and leaves the rest as text.
	if n == nil || line[1] == ':' || end.Start == start.Start+1 {
		if passageDestination.Match(rest) {
			found.broken[dest.Start] = string(rest)
		}
		return n
	}
	found.parsed = append(found.parsed, text.NewSegment(dest.Start, end.Start))
	link, ok := n.(*ast.Link)
	if !ok {
		return n
	}
	size := len(link.Destination)
	if rest[0] == '<' {
		size += len("<>")
	}
	at := inlineLink{title: string(link.Title), start: dest.Start, end: dest.Start + size}
	if len(link.Title) > 0 {
		block.Advance(size)
		block.SkipSpaces()
		_, title := block.Position()
		// Up to the link's end at most: a title over several lines may hold more bytes than its source.
		at.end = min(title.Start+len(link.Title)+len(`""`), end.Start)
	}
	at.source = string(block.Source()[at.start:at.end])
	found.inline[n] = at
	return n
}

// decodeDestination decodes a link's destination as CommonMark does, which goldmark leaves to its
// renderer: backslash escapes and character references, in one pass, so an escaped & starts no
// reference (goldmark's util.URLEscape decodes each in a pass of its own).
func decodeDestination(raw []byte) string {
	var b strings.Builder
	for i := 0; i < len(raw); {
		switch c := raw[i]; {
		case c == '\\' && i+1 < len(raw) && util.IsPunct(raw[i+1]):
			b.WriteByte(raw[i+1])
			i += 2
			continue
		case c == '&':
			if j := bytes.IndexByte(raw[i:], ';'); j > 1 && characterRef.Match(raw[i+1:i+j]) {
				ref := raw[i : i+j+1]
				if dec := util.ResolveEntityNames(util.ResolveNumericReferences(ref)); !bytes.Equal(dec, ref) {
					b.Write(dec)
					i += j + 1
					continue
				}
			}
		}
		b.WriteByte(raw[i])
		i++
	}
	return b.String()
}

var characterRef = regexp.MustCompile(`^#?[0-9A-Za-z]+$`)

// shitLink is what a link to dest names, and false when it isn't a shit: link.
func shitLink(dest string) (commentLink, bool) {
	if !shitScheme.MatchString(dest) {
		return commentLink{}, false
	}
	l := commentLink{destination: dest, quotes: dest[len("shit:"):] == string(refPassage)}
	m := refPath.FindStringSubmatch(dest[len("shit:"):])
	if m == nil {
		return l, true
	}
	id, err := strconv.ParseUint(m[2], 10, 64)
	if err != nil {
		return l, true
	}
	l.kind, l.id = refKind(m[1]), id
	return l, true
}

// checkLinks refuses a comment with a *Refusal naming each of its links, as commentLinks found them, that is
// malformed, names a thread, comment or passage not in the review, on any of its files, as the agent gets it
// (forAgent), or quotes no passage of in, the file its thread is on, and each of the broken ones, so a link the agent posts always resolves. It
// returns where the passage of each link that quotes one is, by the link's index. It runs in the transaction of the
// write, so no thread, comment or passage appears or vanishes between the two.
func checkLinks(ctx context.Context, st *store.Store, handle string, links []commentLink, broken []string, in quotedFile) (map[int]occurrence, error) {
	if len(links) == 0 && len(broken) == 0 {
		return nil, nil
	}
	rfs, err := st.ReviewFiles(ctx, handle)
	if err != nil {
		return nil, err
	}
	have := map[refKind]map[uint64]bool{refThread: {}, refComment: {}, refPassage: {}}
	for _, f := range rfs {
		ths, err := st.Threads(ctx, handle, f.Ordinal)
		if err != nil {
			return nil, err
		}
		for _, th := range ths {
			th, ok := forAgent(th)
			if !ok {
				continue
			}
			have[refThread][uint64(th.ID)] = true
			for _, c := range th.Comments {
				have[refComment][uint64(c.ID)] = true
			}
		}
		ps, err := st.Passages(ctx, handle, f.Ordinal)
		if err != nil {
			return nil, err
		}
		for _, p := range ps {
			have[refPassage][uint64(p.ID)] = true
		}
	}
	quoted := map[int]occurrence{}
	var bad []string
	refuse := func(link, why string) {
		if line := link + ": " + why; !slices.Contains(bad, line) {
			bad = append(bad, line)
		}
	}
	for i, l := range links {
		switch {
		case l.quotes:
			at, err := in.passage(l)
			if err != nil {
				refuse(l.typed(), err.Error())
			}
			quoted[i] = at
		case l.malformed() && passageDestination.MatchString(l.destination):
			refuse(l.destination, "not a link shit knows; "+quoteItself)
		case l.malformed():
			refuse(l.destination, "not a link shit knows; link a thread as shit:thread/<id> or a comment as shit:comment/<id>")
		case !have[l.kind][l.id]:
			refuse(l.destination, fmt.Sprintf("review %s has no %s %d", handle, l.kind, l.id))
		}
	}
	for _, b := range broken {
		refuse(excerpt(b), "not a link as it is written")
	}
	if len(broken) > 0 {
		bad = append(bad, brokenHint)
	}
	if len(bad) == 0 {
		return quoted, nil
	}
	return nil, &Refusal{errors.New(strings.Join(bad, "\n"))}
}

const brokenHint = `A link's quote is within one line. Between "…", write " as \", or put the quote between '…' instead; in a table, write | as \|. In HTML, leave a blank line before the link. To show a link as text, put the whole of it in code.`
