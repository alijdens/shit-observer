package integrations

import (
	"context"
	"fmt"
	"strings"

	"github.com/alijdens/shit-observer/internal/cmdline"
)

// IdleReminder is what a Stop hook reminds the agent of: the harness session's open reviews nothing
// waits on (no `shit wait`, by their listening state), or "" when there are none. It carries no comment
// text, which stays untrusted review feedback that only reading the threads returns. The hook runs with
// its plugin's SHIT_DAEMON and executable, so the wait it names reaches the plugin's daemon.
func IdleReminder(ctx context.Context, reviews Reviews, session string) (string, error) {
	rs, err := reviews.SessionReviews(ctx, session)
	if err != nil {
		return "", err
	}
	var idle []SessionReview
	for _, r := range rs {
		if !r.Listening {
			idle = append(idle, r)
		}
	}
	if len(idle) == 0 {
		return "", nil
	}
	var b strings.Builder
	b.WriteString("S.H.I.T.: nothing waits for the user's comments on ")
	if len(idle) == 1 {
		b.WriteString("your open review, so they won't reach you:\n")
	} else {
		b.WriteString("your open reviews, so they won't reach you:\n")
	}
	for _, r := range idle {
		fmt.Fprintf(&b, "- %s (review %s)\n", r.DocPath, r.Handle)
	}
	fmt.Fprintf(&b, "Start `%s wait <review>` for each as a background command and end your turn, or call wait_for_comments if you can't run background commands. "+
		"If the user said a doc is done, finish its review instead.", cmdline.Self())
	return b.String(), nil
}
