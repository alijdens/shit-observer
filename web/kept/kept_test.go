package kept_test

import (
	"testing"

	"github.com/alijdens/shit-observer/internal/keptapps"
	"github.com/alijdens/shit-observer/internal/webserver"
	"github.com/alijdens/shit-observer/web/kept"
)

// The kept apps the relay embeds are ones it can serve: readable, few enough, one a line, and each of a line
// the tree's replaces. This reads no date, so an unchanged tree keeps passing.
func TestTheKeptAppsAreOnesTheRelayServes(t *testing.T) {
	if _, err := keptapps.ReadDir(kept.Archives(), webserver.Line); err != nil {
		t.Fatal(err)
	}
}
