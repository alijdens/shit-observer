package reviews

import (
	"context"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/alijdens/shit-observer/internal/placement"
	"github.com/alijdens/shit-observer/internal/store"
)

// AgentEdit is what the agent reads of an edit the owner saved.
type AgentEdit struct {
	ID int64
	// Told says the owner told the agent about the edit (TellAgent).
	Told bool
	EditView
}

// EditView is an owner's edit as the doc's latest version shows it.
type EditView struct {
	// Lines are the lines of the edit's passage in the latest version, nil when the passage is gone from
	// it; LostAt is then the line where it was, when that point is left.
	Lines  *Lines
	LostAt *int
	// Now is the passage's text in the latest version, Owner what the owner's edit made it, and Before what
	// it was before the edit. Changed says Now isn't Owner: the passage changed since the edit, or is gone.
	Now, Owner, Before string
	Changed            bool
}

// viewEdit shows the owner's edit that turned before into after, where r, in UTF-16 code units, is the
// edit's range in after, in latest, the doc's latest version. The text outside the range is the same in
// before and after, since an edit is merged onto the version it follows; where it isn't, the range widens
// until it is.
func viewEdit(before, after, latest string, r placement.Range) EditView {
	s, e, ok := placement.Bytes(after, r)
	if !ok {
		s, e = 0, len(after)
	}
	s = min(s, runeStart(after, commonPrefix(before, after)))
	sfx := min(len(after)-e, commonSuffix(before[s:], after[s:]))
	for sfx > 0 && !utf8.RuneStart(after[len(after)-sfx]) {
		sfx--
	}
	e = len(after) - sfx
	v := EditView{Before: strings.TrimSpace(before[s : len(before)-sfx])}
	// The blank lines around a block the owner added or deleted are no text to show.
	if t := strings.TrimLeftFunc(after[s:e], unicode.IsSpace); t != "" {
		s += len(after[s:e]) - len(t)
		e = s + len(strings.TrimRightFunc(t, unicode.IsSpace))
	} else {
		s = e
	}
	v.Owner = after[s:e]
	switch {
	case latest == after:
		first, last, _ := placement.Lines(after, placement.RangeOf(after, s, e))
		v.Lines, v.Now = &Lines{first, last}, v.Owner
	case s == e:
		// Text deleted leaves a point, which goes where the text after it goes.
		at := placement.MapPoints(after, []int{placement.RangeOf(after, s, s).Start}, latest)[0]
		if at == nil {
			v.Changed = true
			break
		}
		line, _ := placement.LineAt(latest, *at)
		v.Lines = &Lines{line, line}
	default:
		p := placement.Map(after, []placement.Range{placement.RangeOf(after, s, e)}, latest, placement.DefaultSettings())[0]
		if p.Range == nil {
			v.Changed = true
			if p.At != nil {
				line, _ := placement.LineAt(latest, *p.At)
				v.LostAt = &line
			}
			break
		}
		first, last, _ := placement.Lines(latest, *p.Range)
		v.Lines, v.Now = &Lines{first, last}, p.Text
		v.Changed = placement.Compare(v.Owner, v.Now, placement.DefaultSettings()) != placement.Unchanged
	}
	return v
}

func commonPrefix(a, b string) int {
	n := 0
	for n < len(a) && n < len(b) && a[n] == b[n] {
		n++
	}
	return n
}

func commonSuffix(a, b string) int {
	n := 0
	for n < len(a) && n < len(b) && a[len(a)-1-n] == b[len(b)-1-n] {
		n++
	}
	return n
}

// runeStart is i, or the start of the character byte i is in.
func runeStart(s string, i int) int {
	for i > 0 && i < len(s) && !utf8.RuneStart(s[i]) {
		i--
	}
	return i
}

// UnreadEdits returns the owner's edits the review's agent hasn't picked up, oldest first, as the doc's
// latest version shows them. It is the agent's read, and records that the review was used; it returns
// store.ErrNotFound for an unknown review.
func (s *Service) UnreadEdits(ctx context.Context, handle string) ([]AgentEdit, error) {
	return unreadEdits(ctx, s.db(), handle)
}

// unreadEdits is UnreadEdits within a transaction ctx carries.
func unreadEdits(ctx context.Context, st *store.Store, handle string) ([]AgentEdit, error) {
	es, err := st.DocEditsNotPickedUp(ctx, handle)
	if err != nil || len(es) == 0 {
		return nil, err
	}
	latest, err := st.LatestDocVersion(ctx, handle, store.SharedDoc)
	if err != nil {
		return nil, err
	}
	texts := newTexts(st, handle, store.SharedDoc)
	out := make([]AgentEdit, len(es))
	for i, e := range es {
		before, err := texts.get(ctx, e.Before)
		if err != nil {
			return nil, err
		}
		after, err := texts.get(ctx, e.After)
		if err != nil {
			return nil, err
		}
		out[i] = AgentEdit{ID: e.ID, Told: !e.ToldAt.IsZero(), EditView: viewEdit(before, after, string(latest.Content), placement.Range{Start: int(e.Start), End: int(e.End)})}
	}
	return out, nil
}
