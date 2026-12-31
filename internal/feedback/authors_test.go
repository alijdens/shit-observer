package feedback

import (
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/store"
)

// What anyone else wrote, or resolved, is never said to be the owner's, one this package doesn't know included.
func TestOnlyTheOwnersIsSaidToBeTheirs(t *testing.T) {
	for _, a := range append([]store.Author{"newer"}, store.Authors...) {
		author, by := api.ThreadCommentAuthor(a), api.AgentThreadResolvedBy(a)
		if a != "newer" && !author.Valid() {
			t.Errorf("the local API has no comment author %q", a)
		}
		out := Format("R", api.ThreadList{DocPath: "spec.md", Threads: []api.AgentThread{
			{Id: 1, Quote: "x", ResolvedBy: &by, Comments: []api.ThreadComment{{Id: 7, Author: author, Text: "Why?"}}},
		}})
		for _, says := range []string{"The owner wrote comment 7", "resolved by the owner"} {
			if got := strings.Contains(out, says); got != (a == store.Owner) {
				t.Errorf("of the author %q it says %q: %v\n%s", a, says, got, out)
			}
		}
		if got := strings.Contains(out, "A guest wrote comment 7"); got != (a == store.GuestAuthor) {
			t.Errorf("of the author %q it says a guest wrote it: %v\n%s", a, got, out)
		}
	}
}
