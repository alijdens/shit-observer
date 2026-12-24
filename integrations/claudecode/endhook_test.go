package claudecode

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// ending is the daemon's reviews as a hook that only ends a session's sees them.
type ending func(ctx context.Context, session string) error

func (ending) SessionReviews(context.Context, string) ([]integrations.SessionReview, error) {
	return nil, errors.New("the SessionEnd hook lists no review")
}

func (ending) LabelReview(context.Context, string, string) error {
	return errors.New("the SessionEnd hook labels no review")
}

func (e ending) EndSessionReviews(ctx context.Context, session string) error {
	return e(ctx, session)
}

// Claude Code's input as a session ends (testdata, recorded with 2.1.346) ends that session's reviews and
// writes nothing; an input with no session ends none.
func TestSessionEndHook(t *testing.T) {
	for _, tt := range []struct {
		name, input string
		want        []string
	}{
		{"recorded", recorded(t, "session-end.json"), []string{"85d07c7a-2a8b-4ed5-94f7-0ce6e0dcd4c3"}},
		{"no session", `{"hook_event_name":"SessionEnd","reason":"other"}`, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var ended []string
			var out bytes.Buffer
			err := Harness{}.RunHook(context.Background(), "session-end", strings.NewReader(tt.input), &out, ending(func(_ context.Context, session string) error {
				ended = append(ended, session)
				return nil
			}))
			if err != nil || !slices.Equal(ended, tt.want) || out.Len() > 0 {
				t.Errorf("the hook = %v, ended %q, printed %q; want %q ended and nothing printed", err, ended, out.String(), tt.want)
			}
		})
	}
}

func TestSessionEndHookFailures(t *testing.T) {
	failing := ending(func(context.Context, string) error { return errors.New("daemon unreachable") })
	if err := SessionEndHook(context.Background(), strings.NewReader(recorded(t, "session-end.json")), failing); err == nil || !strings.Contains(err.Error(), "daemon unreachable") {
		t.Errorf("SessionEndHook = %v, want the daemon's failure", err)
	}
	if err := SessionEndHook(context.Background(), strings.NewReader(`not json`), failing); err == nil {
		t.Error("SessionEndHook of malformed input succeeded")
	}
}
