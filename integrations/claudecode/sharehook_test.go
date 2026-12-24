package claudecode

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// labelling is the daemon's reviews as a hook that only labels them sees them.
type labelling func(ctx context.Context, handle, session string) error

func (labelling) SessionReviews(context.Context, string) ([]integrations.SessionReview, error) {
	return nil, errors.New("the post-share hook lists no review")
}

func (l labelling) LabelReview(ctx context.Context, handle, session string) error {
	return l(ctx, handle, session)
}

func (labelling) EndSessionReviews(context.Context, string) error {
	return errors.New("the post-share hook ends no review")
}

// postShare runs the post-share hook as the plugin does, through RunHook, on input, and returns the
// labels it set as handle=session and what it printed.
func postShare(t *testing.T, input string) (labels []string, printed string) {
	t.Helper()
	var out bytes.Buffer
	err := Harness{}.RunHook(context.Background(), "post-share", strings.NewReader(input), &out, labelling(func(_ context.Context, handle, session string) error {
		labels = append(labels, handle+"="+session)
		return nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	return labels, out.String()
}

func recorded(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Claude Code's input after a share (testdata, recorded with 2.1.346) labels the review its result names
// with the session, and the model sees nothing.
func TestPostShareHookLabelsTheSharedReview(t *testing.T) {
	labels, printed := postShare(t, recorded(t, "post-share.json"))
	if len(labels) != 1 || labels[0] != "k7qm2xbd=e223c007-2198-4b39-bd04-d4a722bd45fa" {
		t.Errorf("labelled %q, want k7qm2xbd with the session", labels)
	}
	if printed != "" {
		t.Errorf("printed %q, want nothing", printed)
	}
}

func TestPostShareHookLabelsNothing(t *testing.T) {
	for _, tt := range []struct{ name, input string }{
		// Claude Code runs PostToolUseFailure hooks for a failed call, with the error and no result, but
		// a matcher on PostToolUse may meet it all the same.
		{"a failed share", recorded(t, "post-share-failure.json")},
		{"a result naming no review", `{"session_id":"S1","tool_response":[{"type":"text","text":"spec.md isn't a file in /tmp/x"}]}`},
		{"a result that isn't content blocks", `{"session_id":"S1","tool_response":"Shared spec.md as review k7qm2xbd."}`},
		{"no session", `{"tool_response":[{"type":"text","text":"Shared spec.md as review k7qm2xbd.\n"}]}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if labels, printed := postShare(t, tt.input); len(labels) != 0 || printed != "" {
				t.Errorf("labelled %q and printed %q, want neither", labels, printed)
			}
		})
	}
}

func TestPostShareHookFailures(t *testing.T) {
	failing := labelling(func(context.Context, string, string) error { return errors.New("daemon unreachable") })
	if err := PostShareHook(context.Background(), strings.NewReader(recorded(t, "post-share.json")), failing); err == nil || !strings.Contains(err.Error(), "daemon unreachable") {
		t.Errorf("PostShareHook = %v, want the daemon's failure", err)
	}
	if err := PostShareHook(context.Background(), strings.NewReader(`not json`), failing); err == nil {
		t.Error("PostShareHook of malformed input succeeded")
	}
}
