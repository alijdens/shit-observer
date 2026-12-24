package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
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

func stopHook(t *testing.T, input string, rs []integrations.SessionReview) (string, []string) {
	t.Helper()
	var asked []string
	var out bytes.Buffer
	err := StopHook(context.Background(), strings.NewReader(input), &out, listing(func(_ context.Context, session string) ([]integrations.SessionReview, error) {
		asked = append(asked, session)
		return rs, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	return out.String(), asked
}

func TestStopHookRemindsOfTheReviewsNothingWaitsOn(t *testing.T) {
	out, asked := stopHook(t, `{"session_id":"S1","stop_hook_active":false,"background_tasks":[]}`, []integrations.SessionReview{
		{Handle: "R1", DocPath: "docs/a.md"},
		{Handle: "R2", DocPath: "docs/b.md", Listening: true},
		{Handle: "R3", DocPath: "c.md"},
	})
	if len(asked) != 1 || asked[0] != "S1" {
		t.Errorf("asked for sessions %q, want S1", asked)
	}
	reminder := stopReminder(t, out)
	for _, want := range []string{"- docs/a.md (review R1)\n- c.md (review R3)\n", "`shit wait <review>`", "wait_for_comments"} {
		if !strings.Contains(reminder, want) {
			t.Errorf("reminder %q, want it to hold %q", reminder, want)
		}
	}
	if strings.Contains(reminder, "R2") {
		t.Errorf("reminder %q names R2, which an agent listens on", reminder)
	}
}

// stopReminder is the reminder in the Stop hook's output, which has Claude continue with it.
func stopReminder(t *testing.T, out string) string {
	t.Helper()
	var got struct {
		HookSpecificOutput struct{ HookEventName, AdditionalContext string }
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("printed %q: %v", out, err)
	}
	if got.HookSpecificOutput.HookEventName != "Stop" || got.HookSpecificOutput.AdditionalContext == "" {
		t.Fatalf("printed %q, want additional context for Stop", out)
	}
	return got.HookSpecificOutput.AdditionalContext
}

func TestStopHookSaysNothing(t *testing.T) {
	listening := []integrations.SessionReview{{Handle: "R1", DocPath: "a.md", Listening: true}}
	idle := []integrations.SessionReview{{Handle: "R1", DocPath: "a.md"}}
	for _, tt := range []struct {
		name, input string
		reviews     []integrations.SessionReview
		wantAsked   bool
	}{
		{"every review listened to", `{"session_id":"S1"}`, listening, true},
		{"no review", `{"session_id":"S1"}`, nil, true},
		// Once per turn: Claude continues because of a Stop hook already.
		{"continuing because of a Stop hook", `{"session_id":"S1","stop_hook_active":true}`, idle, false},
		{"no session", `{"stop_hook_active":false}`, idle, false},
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
	if err := StopHook(context.Background(), strings.NewReader(`{"session_id":"S1"}`), &bytes.Buffer{}, failing); err == nil || !strings.Contains(err.Error(), "daemon unreachable") {
		t.Errorf("StopHook = %v, want the daemon's failure", err)
	}
	if err := StopHook(context.Background(), strings.NewReader(`not json`), &bytes.Buffer{}, failing); err == nil {
		t.Error("StopHook of malformed input succeeded")
	}
}
