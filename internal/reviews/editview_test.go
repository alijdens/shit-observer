package reviews

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

func TestViewEdit(t *testing.T) {
	const before = "# Relay\n\nThe relay keeps little state between connections.\n\nIt runs in one region.\n"
	changed := "# Relay\n\nThe relay keeps **no** state between connections.\nIt only forwards ciphertext.\n\nIt runs in one region.\n"
	added := before + "\nIt answers in 50 ms.\n"
	deleted := "# Relay\n\nIt runs in one region.\n"
	line := func(n int) *int { return &n }
	tests := []struct {
		name                  string
		before, after, latest string
		// passage is the edit's range in after, as the first occurrence of passage; "" at at.
		passage string
		at      int
		want    EditView
	}{
		{
			name: "a changed paragraph", before: before, after: changed, latest: changed,
			passage: "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
			want: EditView{
				Lines:  &Lines{3, 4},
				Now:    "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Owner:  "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Before: "The relay keeps little state between connections.",
			},
		},
		{
			name: "an added block", before: before, after: added, latest: added,
			passage: "\nIt answers in 50 ms.\n",
			want:    EditView{Lines: &Lines{7, 7}, Now: "It answers in 50 ms.", Owner: "It answers in 50 ms."},
		},
		{
			name: "a deleted block", before: before, after: deleted, latest: deleted,
			at:   len("# Relay\n\n"),
			want: EditView{Lines: &Lines{3, 3}, Before: "The relay keeps little state between connections."},
		},
		{
			name: "a deleted block, the text after it moved later", before: before, after: deleted,
			latest: "# Relay\n\nIntro.\n\nMore intro.\n\nIt runs in one region.\n",
			at:     len("# Relay\n\n"),
			want:   EditView{Lines: &Lines{7, 7}, Before: "The relay keeps little state between connections."},
		},
		{
			name: "an edit whose lines moved in a later version", before: before, after: changed,
			latest:  "# Relay\n\nA new intro.\n\nThe relay keeps **no** state between connections.\nIt only forwards ciphertext.\n\nIt runs in one region.\n",
			passage: "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
			want: EditView{
				Lines:  &Lines{5, 6},
				Now:    "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Owner:  "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Before: "The relay keeps little state between connections.",
			},
		},
		{
			name: "an edit later rewritten by the agent", before: before, after: changed,
			latest:  "# Relay\n\nThe relay keeps **no** state between connections at all.\nIt only forwards ciphertext.\n\nIt runs in one region.\n",
			passage: "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
			want: EditView{
				Lines:   &Lines{3, 4},
				Now:     "The relay keeps **no** state between connections at all.\nIt only forwards ciphertext.",
				Owner:   "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Before:  "The relay keeps little state between connections.",
				Changed: true,
			},
		},
		{
			name: "an edit the agent deleted later", before: before, after: changed,
			latest:  "# Relay\n\nIt runs in one region.\n",
			passage: "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
			want: EditView{
				LostAt:  line(3),
				Owner:   "The relay keeps **no** state between connections.\nIt only forwards ciphertext.",
				Before:  "The relay keeps little state between connections.",
				Changed: true,
			},
		},
		{
			// A range that misses text the edit changed widens to it, by whole characters: è and é share
			// their first byte.
			name: "a range short of the changed text", before: "Cafè opens.", after: "Café opens.", latest: "Café opens.",
			passage: "opens.",
			want:    EditView{Lines: &Lines{1, 1}, Now: "é opens.", Owner: "é opens.", Before: "è opens."},
		},
		{
			name: "a range short of the changed text, at its end", before: "Café ☕ opens.", after: "Café 😀 opens.", latest: "Café 😀 opens.",
			passage: "Café",
			want:    EditView{Lines: &Lines{1, 1}, Now: "Café 😀", Owner: "Café 😀", Before: "Café ☕"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s, e := tt.at, tt.at
			if tt.passage != "" {
				s = strings.Index(tt.after, tt.passage)
				if s < 0 {
					t.Fatalf("%q isn't in after", tt.passage)
				}
				e = s + len(tt.passage)
			}
			got := viewEdit(tt.before, tt.after, tt.latest, placement.RangeOf(tt.after, s, e))
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("viewEdit =\n%+v\nwant\n%+v", show(got), show(tt.want))
			}
		})
	}
}

// The agent reads the owner's edits it hasn't picked up with the threads, a single thread's too, as the
// latest version shows them, and reading them picks them up; one saved since stays unread.
func TestAgentReadsTheOwnersEdits(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	d.subscribe(t, sh.Handle, nil)
	th := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, Quote: "agent's"})
	d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))
	// The agent's change after the edit moves it down a line.
	v3 := "# Café 😀\n\nIntro.\nThe café opens at ten.\n\nThe agent's paragraph."
	h.record(t, sh.Handle, v3)
	d.command(t, "e2", "EditDoc", editReq(sh.Handle, 3, v3, "The agent's paragraph.", "The owner's paragraph."))

	unread, err := h.svc.UnreadEdits(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, int64(th.GetThread()))
	if err != nil {
		t.Fatal(err)
	}
	want := []EditView{
		{Lines: &Lines{4, 4}, Now: "The café opens at ten.", Owner: "The café opens at ten.", Before: "The café opens at nine."},
		{Lines: &Lines{6, 6}, Now: "The owner's paragraph.", Owner: "The owner's paragraph.", Before: "The agent's paragraph."},
	}
	if got := views(read.Edits); !reflect.DeepEqual(got, want) {
		t.Errorf("edits read = %+v, want %+v", got, want)
	}
	if !reflect.DeepEqual(unread, read.Edits) {
		t.Errorf("UnreadEdits = %+v, want the edits the read returned", unread)
	}
	for _, e := range h.edits(t, sh.Handle) {
		if e.PickedUpAt.IsZero() {
			t.Errorf("edit %d not picked up", e.ID)
		}
	}

	v5 := "# Café 😀\n\nThe café opens at ten.\n\nThe owner's paragraph."
	h.record(t, sh.Handle, v5)
	d.command(t, "e3", "EditDoc", editReq(sh.Handle, 5, v5, "The café opens at ten.", "The café opens at eleven."))
	read, err = h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	want = []EditView{{Lines: &Lines{3, 3}, Now: "The café opens at eleven.", Owner: "The café opens at eleven.", Before: "The café opens at ten."}}
	if got := views(read.Edits); !reflect.DeepEqual(got, want) {
		t.Errorf("the next read's edits = %+v, want only the one saved since", got)
	}
	if unread, err := h.svc.UnreadEdits(ctx, sh.Handle); err != nil || len(unread) != 0 {
		t.Errorf("UnreadEdits after the read = %+v, %v, want none", unread, err)
	}
}

func views(es []AgentEdit) []EditView {
	out := make([]EditView, len(es))
	for i, e := range es {
		out[i] = e.EditView
	}
	return out
}

// show is v with its pointers followed, for a failure message.
func show(v EditView) map[string]any {
	m := map[string]any{"Now": v.Now, "Owner": v.Owner, "Before": v.Before, "Changed": v.Changed}
	if v.Lines != nil {
		m["Lines"] = *v.Lines
	}
	if v.LostAt != nil {
		m["LostAt"] = *v.LostAt
	}
	return m
}
