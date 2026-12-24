package opencode

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// The plugin's inputs to its hooks, as opencode 2.5.1 gave them to the plugin: experimental.idle's input,
// and the events that archived and deleted a session.
const (
	idleRecorded  = "testdata/idle.json"
	archivedInput = "testdata/session-archived.json"
	deletedInput  = "testdata/session-deleted.json"
	idleSession   = "ses_d94a96231ffecjJd7m3E3jLUtZ"
)

// fakeReviews is the daemon's reviews as a hook sees them: each session's, and the sessions ended.
type fakeReviews struct {
	reviews map[string][]integrations.SessionReview
	asked   []string
	ended   []string
	err     error
}

func (f *fakeReviews) SessionReviews(_ context.Context, session string) ([]integrations.SessionReview, error) {
	f.asked = append(f.asked, session)
	return f.reviews[session], f.err
}

func (*fakeReviews) LabelReview(context.Context, string, string) error {
	return errors.New("no opencode hook labels a review")
}

func (f *fakeReviews) EndSessionReviews(_ context.Context, session string) error {
	f.ended = append(f.ended, session)
	return f.err
}

func recorded(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// runHook runs the hook through RunHook on input and returns what it printed.
func runHook(t *testing.T, name, input string, reviews *fakeReviews) string {
	t.Helper()
	var out bytes.Buffer
	if err := (Harness{}).RunHook(context.Background(), name, strings.NewReader(input), &out, reviews); err != nil {
		t.Fatal(err)
	}
	return out.String()
}

// Before a session goes idle with a review nothing waits on, the idle hook prints the reminder the plugin
// continues the session with: the reviews nothing waits on, and no comment text.
func TestIdleHookRemindsOfTheReviewsNothingWaitsOn(t *testing.T) {
	reviews := &fakeReviews{reviews: map[string][]integrations.SessionReview{idleSession: {
		{Handle: "R1", DocPath: "supper.md"},
		{Handle: "R2", DocPath: "plan.md", Listening: true},
	}}}
	out := runHook(t, "idle", recorded(t, idleRecorded), reviews)
	if len(reviews.asked) != 1 || reviews.asked[0] != idleSession {
		t.Errorf("asked for sessions %q, want %s", reviews.asked, idleSession)
	}
	if !strings.HasPrefix(out, "S.H.I.T.: ") || !strings.Contains(out, "- supper.md (review R1)\n") || strings.Contains(out, "R2") {
		t.Errorf("printed %q, want a reminder of R1 alone", out)
	}
}

func TestIdleHookSaysNothing(t *testing.T) {
	input := recorded(t, idleRecorded)
	for _, tt := range []struct {
		name, input string
		reviews     []integrations.SessionReview
		wantAsked   bool
	}{
		{"every review listened to", input, []integrations.SessionReview{{Handle: "R1", DocPath: "a.md", Listening: true}}, true},
		{"no review", input, nil, true},
		{"no session", `{"background":[]}`, []integrations.SessionReview{{Handle: "R1", DocPath: "a.md"}}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			reviews := &fakeReviews{reviews: map[string][]integrations.SessionReview{idleSession: tt.reviews, "": tt.reviews}}
			if out := runHook(t, "idle", tt.input, reviews); out != "" {
				t.Errorf("printed %q, want nothing", out)
			}
			if (len(reviews.asked) > 0) != tt.wantAsked {
				t.Errorf("asked the daemon for %q, want asked %v", reviews.asked, tt.wantAsked)
			}
		})
	}
}

// Archiving or deleting a session ends its reviews, and prints nothing.
func TestSessionEndHookEndsTheSessionsReviews(t *testing.T) {
	for _, tt := range []struct{ name, input, session string }{
		{"archived", archivedInput, idleSession},
		{"deleted", deletedInput, "ses_d94b53017ffe63oxm6hPBjwBoz"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			reviews := &fakeReviews{}
			if out := runHook(t, "session-end", recorded(t, tt.input), reviews); out != "" {
				t.Errorf("printed %q, want nothing", out)
			}
			if len(reviews.ended) != 1 || reviews.ended[0] != tt.session {
				t.Errorf("ended sessions %q, want %s", reviews.ended, tt.session)
			}
		})
	}
}

func TestSessionEndHookEndsNothingElse(t *testing.T) {
	archived := recorded(t, archivedInput)
	for _, tt := range []struct{ name, input string }{
		{"another event", strings.Replace(archived, `"session.archived"`, `"session.unarchived"`, 1)},
		{"no session", `{"type":"session.deleted","data":{}}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			reviews := &fakeReviews{}
			runHook(t, "session-end", tt.input, reviews)
			if len(reviews.ended) > 0 {
				t.Errorf("ended sessions %q, want none", reviews.ended)
			}
		})
	}
}

func TestHookFailures(t *testing.T) {
	failing := &fakeReviews{err: errors.New("daemon unreachable")}
	for _, tt := range []struct{ name, input string }{
		{"idle", recorded(t, idleRecorded)},
		{"session-end", recorded(t, archivedInput)},
	} {
		err := (Harness{}).RunHook(context.Background(), tt.name, strings.NewReader(tt.input), &bytes.Buffer{}, failing)
		if err == nil || !strings.Contains(err.Error(), "daemon unreachable") {
			t.Errorf("the %s hook = %v, want the daemon's failure", tt.name, err)
		}
		if err := (Harness{}).RunHook(context.Background(), tt.name, strings.NewReader(`not json`), &bytes.Buffer{}, failing); err == nil {
			t.Errorf("the %s hook of malformed input succeeded", tt.name)
		}
	}
	if err := (Harness{}).RunHook(context.Background(), "stop", strings.NewReader(`{}`), &bytes.Buffer{}, failing); !errors.Is(err, integrations.ErrNoHook) {
		t.Errorf("RunHook of a hook the plugin hasn't = %v, want ErrNoHook", err)
	}
}
