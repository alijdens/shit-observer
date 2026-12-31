package reviews

import (
	"bytes"
	"io"
	"regexp"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/renderer"
	goldmarkhtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/util"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// The images a doc embeds, by their links as the page names them, which is how a guest asks for one. The page
// finds them in the doc it rendered (web/src/frame/render.ts, holdImages), both held to the shared cases in
// testdata/embedded-images.json. Where a doc is so broken that the two still read it differently, a guest gets
// no image, or one the doc writes as an image: never a file the doc names otherwise.

// docMarkdown renders a doc as the page does, with its raw HTML, as far as its images go.
var docMarkdown = goldmark.New(
	goldmark.WithExtensions(extension.Linkify, extension.Table, extension.Strikethrough, extension.Footnote),
	goldmark.WithParserOptions(parser.WithInlineParsers(util.Prioritized(checkboxParser{extension.NewTaskCheckBoxParser()}, 0))),
	goldmark.WithRendererOptions(
		goldmarkhtml.WithUnsafe(),
		renderer.WithNodeRenderers(
			util.Prioritized(embedRenderer{}, 0),
			util.Prioritized(extension.NewTaskCheckBoxHTMLRenderer(), 500),
		),
	),
)

// embeddedImages are the links of the images doc embeds, raw HTML's included: those the markdown writes
// percent-encoded as the page's renderer does, and an <img>'s as it is. An image given as a data: URL names no file
// and isn't one of them.
func embeddedImages(doc []byte) map[string]bool {
	src := bytes.TrimPrefix(doc, []byte("\uFEFF"))
	// The page's parser takes a lone \r for a line's end, which goldmark doesn't.
	src = bytes.ReplaceAll(bytes.ReplaceAll(src, []byte("\r\n"), []byte("\n")), []byte("\r"), []byte("\n"))
	src = src[len(frontmatter.Find(src)):]
	var page bytes.Buffer
	if err := docMarkdown.Convert(src, &page); err != nil {
		return nil
	}
	// As the page's: in a template, whose content may start with anything, and with no scripts, so what a
	// <noscript> holds shows.
	in := &html.Node{Type: html.ElementNode, DataAtom: atom.Template, Data: atom.Template.String()}
	nodes, err := html.ParseFragmentWithOptions(&page, in, html.ParseOptionEnableScripting(false))
	if err != nil {
		return nil
	}
	links := map[string]bool{}
	for _, n := range nodes {
		addImages(n, links)
	}
	return links
}

// frontmatter is a doc's YAML frontmatter, whose text the page shows as it is.
var frontmatter = regexp.MustCompile(`\A---[ \t]*\n(?:.*\n)*?---[ \t]*(?:\n|\z)`)

func addImages(n *html.Node, links map[string]bool) {
	if n.DataAtom == atom.Template || n.DataAtom == atom.Select {
		// The first's content never shows, and the page's parser takes no image in the second.
		return
	}
	if n.DataAtom == atom.Img {
		for _, a := range n.Attr {
			if a.Key == "src" {
				if a.Val != "" && !dataURL.MatchString(a.Val) {
					links[a.Val] = true
				}
				break
			}
		}
	}
	for c := range n.ChildNodes() {
		addImages(c, links)
	}
}

var dataURL = regexp.MustCompile(`^\s*(?i:data):`)

// embedRenderer renders a doc's images with their links as the page names them, and its raw HTML a piece at a time.
type embedRenderer struct{}

func (embedRenderer) RegisterFuncs(r renderer.NodeRendererFuncRegisterer) {
	r.Register(ast.KindImage, func(w util.BufWriter, _ []byte, n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			_, _ = w.WriteString(`<img src="` + html.EscapeString(normalizeURI(decodeDestination(n.(*ast.Image).Destination))) + `">`)
		}
		return ast.WalkSkipChildren, nil
	})
	r.Register(ast.KindRawHTML, func(w util.BufWriter, src []byte, n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			writeRaw(w, n.(*ast.RawHTML).Segments.Value(src))
		}
		return ast.WalkSkipChildren, nil
	})
	r.Register(ast.KindHTMLBlock, func(w util.BufWriter, src []byte, n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			b := n.(*ast.HTMLBlock)
			raw := b.Lines().Value(src)
			if b.HasClosure() {
				raw = append(raw, b.ClosureLine.Value(src)...)
			}
			writeRaw(w, raw)
		}
		return ast.WalkSkipChildren, nil
	})
}

// writeRaw writes raw, a piece of a doc's raw HTML, without its comments and any tag it leaves open: the page's
// renderer ends both with the piece, and here they would take in the markdown that follows.
func writeRaw(w io.Writer, raw []byte) {
	z := html.NewTokenizer(bytes.NewReader(raw))
	for {
		switch z.Next() {
		case html.ErrorToken:
			return
		case html.CommentToken, html.DoctypeToken:
		default:
			_, _ = w.Write(z.Raw())
		}
	}
}

// normalizeURI percent-encodes a markdown image's link as the page's renderer does (micromark's normalizeUri):
// everything but what a URL may hold, leaving what is encoded already as it is.
func normalizeURI(s string) string {
	const hex = "0123456789ABCDEF"
	alphanumeric := func(i int) bool {
		return i < len(s) && (s[i] >= '0' && s[i] <= '9' || s[i]|0x20 >= 'a' && s[i]|0x20 <= 'z')
	}
	var b strings.Builder
	for i := range len(s) {
		c := s[i]
		if alphanumeric(i) || strings.IndexByte("!#$&'()*+,-./:;=?@_~", c) >= 0 || c == '%' && alphanumeric(i+1) && alphanumeric(i+2) {
			b.WriteByte(c)
			continue
		}
		b.Write([]byte{'%', hex[c>>4], hex[c&0xf]})
	}
	return b.String()
}
