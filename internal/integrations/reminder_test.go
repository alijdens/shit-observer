package integrations

import (
	"context"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/cmdline"
)

type idleReviews []SessionReview

func (r idleReviews) SessionReviews(context.Context, string) ([]SessionReview, error) { return r, nil }
func (idleReviews) LabelReview(context.Context, string, string) error                 { return nil }
func (idleReviews) EndSessionReviews(context.Context, string) error                   { return nil }

// The hook runs with its plugin's SHIT_DAEMON, so the wait it reminds of reaches that plugin's daemon:
// plain shit for the default one.
func TestIdleReminderReachesThePluginsDaemon(t *testing.T) {
	for _, tt := range []struct{ socket, want string }{
		{"", "Start `shit wait <review>` for each"},
		{"/tmp/shit dev/daemon.sock", "Start `SHIT_DAEMON='/tmp/shit dev/daemon.sock' " + cmdline.Quote(cmdline.Executable()) + " wait <review>` for each"},
	} {
		t.Setenv("SHIT_DAEMON", tt.socket)
		got, err := IdleReminder(context.Background(), idleReviews{{Handle: "R1", DocPath: "a.md"}}, "S1")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(got, tt.want) {
			t.Errorf("IdleReminder with SHIT_DAEMON %q = %q, want it to say %q", tt.socket, got, tt.want)
		}
	}
}
