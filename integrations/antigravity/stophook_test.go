package antigravity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// The Stop hook's inputs, as agy 1.5.30 gave them: at the end of a turn the agent finished, and at the
// end of the work a Stop hook asked for in that turn.
const (
	conversation   = "d14e902d-f3fa-4a1c-b77d-9ad5ac324542"
	stoppedInput   = "testdata/stop.json"
	continuedInput = "testdata/stop-continuing.json"
)

// listing is the daemon's reviews as a hook that only lists them sees them.
type listing func(ctx context.Context, session string) ([]integrations.SessionReview, error)

func (l listing) SessionReviews(ctx context.Context, session string) ([]integrations.SessionReview, error) {
	return l(ctx, session)
}

func (listing) LabelReview(context.Context, string, string) error {
	return errors.New("the Stop hook labels no review")
}

func (listing) EndSessionReviews(context.Context, string) error {
	return errors.New("the Stop hook ends no review")
}

func recorded(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// stopHook runs the hook through RunHook on input, with the conversation having rs, and returns what it
// wrote and the sessions it asked for.
func stopHook(t *testing.T, input string, rs []integrations.SessionReview) (string, []string) {
	t.Helper()
	var asked []string
	var out bytes.Buffer
	err := Harness{}.RunHook(context.Background(), "stop", strings.NewReader(input), &out, listing(func(_ context.Context, session string) ([]integrations.SessionReview, error) {
		asked = append(asked, session)
		return rs, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	return out.String(), asked
}

// At the end of a turn with a review nothing waits on, the agent continues with the reminder, which agy
// injects from the reason.
func TestStopHookRemindsOfTheReviewsNothingWaitsOn(t *testing.T) {
	out, asked := stopHook(t, recorded(t, stoppedInput), []integrations.SessionReview{
		{Handle: "R1", DocPath: "todo.md"},
		{Handle: "R2", DocPath: "plan.md", Listening: true},
	})
	if len(asked) != 1 || asked[0] != conversation {
		t.Errorf("asked for sessions %q, want %s", asked, conversation)
	}
	var got struct{ Decision, Reason string }
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("printed %q: %v", out, err)
	}
	if got.Decision != "continue" || !strings.Contains(got.Reason, "- todo.md (review R1)\n") || strings.Contains(got.Reason, "R2") {
		t.Errorf("printed %+v, want to continue with a reminder of R1 alone", got)
	}
}

func TestStopHookSaysNothing(t *testing.T) {
	idle := []integrations.SessionReview{{Handle: "R1", DocPath: "a.md"}}
	stop := recorded(t, stoppedInput)
	for _, tt := range []struct {
		name, input string
		reviews     []integrations.SessionReview
		wantAsked   bool
	}{
		{"every review listened to", stop, []integrations.SessionReview{{Handle: "R1", DocPath: "a.md", Listening: true}}, true},
		{"no review", stop, nil, true},
		// Once per turn: the agent works on what a Stop hook asked for already.
		{"continuing because of a Stop hook", recorded(t, continuedInput), idle, false},
		{"a turn the user cancelled", strings.Replace(stop, `"NO_TOOL_CALL"`, `"USER_CANCELED"`, 1), idle, false},
		{"a turn that ended on an error", strings.Replace(stop, `"NO_TOOL_CALL"`, `"ERROR"`, 1), idle, false},
		{"no conversation", `{"terminationReason":"NO_TOOL_CALL"}`, idle, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			out, asked := stopHook(t, tt.input, tt.reviews)
			if out != "" {
				t.Errorf("printed %q, want nothing", out)
			}
			if (len(asked) > 0) != tt.wantAsked {
				t.Errorf("asked the daemon for %q, want asked %v", asked, tt.wantAsked)
			}
		})
	}
}

func TestStopHookFailures(t *testing.T) {
	failing := listing(func(context.Context, string) ([]integrations.SessionReview, error) {
		return nil, errors.New("daemon unreachable")
	})
	if err := StopHook(context.Background(), strings.NewReader(recorded(t, stoppedInput)), &bytes.Buffer{}, failing); err == nil || !strings.Contains(err.Error(), "daemon unreachable") {
		t.Errorf("StopHook = %v, want the daemon's failure", err)
	}
	if err := StopHook(context.Background(), strings.NewReader(`not json`), &bytes.Buffer{}, failing); err == nil {
		t.Error("StopHook of malformed input succeeded")
	}
	if err := (Harness{}).RunHook(context.Background(), "session-end", strings.NewReader(`{}`), &bytes.Buffer{}, failing); !errors.Is(err, integrations.ErrNoHook) {
		t.Errorf("RunHook of a hook the plugin hasn't = %v, want ErrNoHook", err)
	}
}
