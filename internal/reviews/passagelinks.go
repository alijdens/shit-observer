package reviews

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/internal/placement"
	"github.com/alijdens/shit-observer/internal/store"
)

// The agent links a passage by quoting it, [text](shit:passage "quote"). The comment is stored with the id the
// passage is kept under in the quote's place, [text](shit:passage/87), and is otherwise as the agent wrote it.

// LinkedPassage is a passage a comment of the agent's made by quoting it in a link.
type LinkedPassage struct {
	ID int64
	// Line is the line it is on in its file's latest version, counted from 1.
	Line int
}

// quotedFile is the file whose passages a comment's links quote, the one its thread is on, as it is now.
type quotedFile struct {
	path, content string
	// unavailable says why it can't be read, empty when it can.
	unavailable string
}

const quoteItself = `quote the passage's markdown source in the link itself, as [text](shit:passage "quote")`

// passage is where the passage l quotes is in f: the only place its title is as a link's title reads, or, when
// that is nowhere, as it was typed, so a backslash of the source needs no second one. The error says why it has none.
func (f quotedFile) passage(l commentLink) (occurrence, error) {
	switch {
	case l.inline == nil || l.inline.title == "":
		return occurrence{}, errors.New(quoteItself)
	case f.unavailable != "":
		return occurrence{}, fmt.Errorf("%s can't be read now (%s): a quote needs the file as it is", f.path, f.unavailable)
	}
	overLine := false
	for _, quote := range []string{decodeDestination([]byte(l.inline.title)), l.inline.title} {
		if strings.ContainsAny(quote, "\r\n") {
			overLine = true
			continue
		}
		switch found := findQuote(f.content, quote, 0); {
		case found.all == 1:
			return found.occurrence(f.content, quote), nil
		case found.all > 1:
			return occurrence{}, fmt.Errorf("the quote occurs %s in %s, %s: quote more of the passage you mean", times(found.all), f.path, found.where)
		}
	}
	if overLine {
		return occurrence{}, errors.New("the quote runs over more than one line: quote text within one line")
	}
	return occurrence{}, notInFile(f.path)
}

// typed is l as the agent wrote it, from its destination on, to name it in a refusal.
func (l commentLink) typed() string {
	if l.inline == nil {
		return l.destination
	}
	return excerpt(l.inline.source)
}

// maxExcerpt bounds the text of a link a refusal names it by, in characters.
const maxExcerpt = 80

// excerpt is the start of s, on one line.
func excerpt(s string) string {
	first, _, more := strings.Cut(strings.TrimSpace(s), "\n")
	r := []rune(first)
	if len(r) > maxExcerpt {
		r, more = r[:maxExcerpt], true
	}
	if more {
		return string(r) + "…"
	}
	return string(r)
}

// linkPassages checks the links of text, a comment of the agent's in a thread on file, as checkLinks does, keeps
// the passages they quote, one for each however many quote it, and returns the text with their ids in the
// quotes' place, and the passages. It runs in the comment's transaction.
func (s *Service) linkPassages(ctx context.Context, st *store.Store, handle string, file int64, text string) (string, []store.Passage, []LinkedPassage, error) {
	links, broken := commentLinks(text)
	var (
		in      quotedFile
		version int64
	)
	if slices.ContainsFunc(links, func(l commentLink) bool { return l.quotes }) {
		var err error
		if in, version, err = latestQuoted(ctx, st, handle, file); err != nil {
			return "", nil, nil, err
		}
	}
	quoted, err := checkLinks(ctx, st, handle, links, broken, in)
	if err != nil || len(quoted) == 0 {
		return text, nil, nil, err
	}
	var (
		passages []store.Passage
		linked   []LinkedPassage
		out      strings.Builder
		copied   int
	)
	ids := map[placement.Range]int64{}
	// In the text's order, which isn't always the links': of a paragraph with a table right under it, then a
	// line of dashes, the parser puts the table first.
	inText := func(a, b int) int { return cmp.Compare(links[a].inline.start, links[b].inline.start) }
	for _, i := range slices.SortedFunc(maps.Keys(quoted), inText) {
		l, at := links[i], quoted[i]
		id, made := ids[at.r]
		if !made {
			p, err := s.createPassage(ctx, st, handle, file, version, at.r)
			if err != nil {
				return "", nil, nil, err
			}
			id = p.ID
			ids[at.r] = id
			passages = append(passages, p)
			linked = append(linked, LinkedPassage{ID: id, Line: at.lines.First})
		}
		links[i] = commentLink{destination: fmt.Sprintf("shit:%s/%d", refPassage, id), kind: refPassage, id: uint64(id)}
		out.WriteString(text[copied:l.inline.start])
		out.WriteString(links[i].destination)
		copied = l.inline.end
	}
	out.WriteString(text[copied:])
	// The ids were put where the parser said the quotes are; the text is stored only if it reads as meant.
	now, brokenNow := commentLinks(out.String())
	same := func(a, b commentLink) bool { return a.destination == b.destination }
	if len(brokenNow) > 0 || !slices.EqualFunc(now, links, same) {
		return "", nil, nil, &Refusal{errors.New("the passages' ids can't be put in the text without changing its links: write the links to passages in a paragraph of their own")}
	}
	return out.String(), passages, linked, nil
}

// latestQuoted is a file of the review in its latest version, and that version's number.
func latestQuoted(ctx context.Context, st *store.Store, handle string, file int64) (quotedFile, int64, error) {
	f, err := fileOf(ctx, st, handle, file)
	if err != nil {
		return quotedFile{}, 0, err
	}
	n, err := latestVersion(ctx, st, handle, file)
	if err != nil {
		return quotedFile{}, 0, err
	}
	v, err := st.DocVersion(ctx, handle, file, n)
	return quotedFile{path: f.Path, content: string(v.Content), unavailable: f.Unavailable}, n, err
}
