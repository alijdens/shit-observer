package daemon

import (
	"context"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/update"
)

const channelURL = "https://github.example/owner/repo/releases"

// fakeUpdates knows status, and tells the owner while tell is set.
type fakeUpdates struct {
	status update.Status
	tell   bool
}

func (f *fakeUpdates) Status() update.Status { return f.status }

func (f *fakeUpdates) TellOwner() (update.Status, bool) { return f.status, f.tell }

// newerStatus is a check that found 2.0.0, a breaking release after 1.2.3-test, at checked.
func newerStatus(t *testing.T, checked time.Time) update.Status {
	t.Helper()
	v, err := update.Parse("2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	return update.Status{Checked: checked, Latest: &v, Newer: true, Breaking: true}
}

func TestVersionReportsTheCheck(t *testing.T) {
	checked := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	h := newHarness(t, WithUpdates(channelURL, &fakeUpdates{status: newerStatus(t, checked)}))
	h.runUntilCleanup(t)
	v, err := h.client(t).GetVersionWithResponse(context.Background())
	if err != nil || v.JSON200 == nil || v.JSON200.Update == nil {
		t.Fatalf("GetVersion = %v, %v; want the check", v, err)
	}
	u := v.JSON200.Update
	if u.Channel != channelURL || u.Latest == nil || *u.Latest != "2.0.0" || !u.Newer || !u.Breaking || u.Checked == nil || !u.Checked.Equal(checked) {
		t.Errorf("GetVersion's update = %s, want the channel and 2.0.0, newer and breaking, checked at %s", v.Body, checked)
	}
}

// A daemon that doesn't check still names its channel, and tells the owner nothing.
func TestVersionWithoutACheck(t *testing.T) {
	h := newHarness(t, WithUpdates(channelURL, nil))
	h.runUntilCleanup(t)
	c := h.client(t)
	v, err := c.GetVersionWithResponse(context.Background())
	if err != nil || v.JSON200 == nil || v.JSON200.Update == nil {
		t.Fatalf("GetVersion = %v, %v; want the channel", v, err)
	}
	if u := v.JSON200.Update; u.Channel != channelURL || u.Latest != nil || u.Newer || u.Checked != nil {
		t.Errorf("GetVersion's update = %s, want the channel alone", v.Body)
	}
	told, err := c.TakeOwnerNoticeWithResponse(context.Background())
	if err != nil || told.StatusCode() != 204 {
		t.Errorf("TakeOwnerNotice = %v, %v; want 204", told, err)
	}
}

func TestTakeOwnerNotice(t *testing.T) {
	updates := &fakeUpdates{status: newerStatus(t, time.Now()), tell: true}
	h := newHarness(t, WithUpdates(channelURL, updates))
	h.runUntilCleanup(t)
	c := h.client(t)
	told, err := c.TakeOwnerNoticeWithResponse(context.Background())
	if err != nil || told.JSON200 == nil || told.JSON200.Update == nil || *told.JSON200.Update.Latest != "2.0.0" || told.JSON200.Version != "1.2.3-test" {
		t.Fatalf("TakeOwnerNotice = %v, %v; want 2.0.0 and the daemon's version", told, err)
	}
	updates.tell = false
	told, err = c.TakeOwnerNoticeWithResponse(context.Background())
	if err != nil || told.StatusCode() != 204 {
		t.Errorf("TakeOwnerNotice once told = %v, %v; want 204", told, err)
	}
}

// Registering, telling the daemon again what a connection serves and waiting on one of its reviews each
// carry the notice, and only the first of them does.
func TestAgentHearsOfANewerVersionOnce(t *testing.T) {
	want := agents.UpdateNotice("2.0.0", "1.2.3-test", true, true)
	for _, first := range []string{"register", "update", "wait"} {
		t.Run(first, func(t *testing.T) {
			updates := &fakeUpdates{}
			h := newHarness(t, WithAgents(newFakeAgents()), WithReviews(&fakeReviews{}), WithUpdates(channelURL, updates))
			h.runUntilCleanup(t)
			c := h.client(t)
			ctx := context.Background()
			notices := map[string]func() *string{
				"register": func() *string {
					res, err := c.RegisterAgentWithResponse(ctx, api.AgentInfo{})
					if err != nil || res.JSON201 == nil {
						t.Fatalf("RegisterAgent = %v, %v", res, err)
					}
					return res.JSON201.Notice
				},
				"update": func() *string {
					res, err := c.UpdateAgentWithResponse(ctx, "C", api.AgentInfo{})
					if err != nil || res.JSON200 == nil {
						t.Fatalf("UpdateAgent = %v, %v", res, err)
					}
					return res.JSON200.Notice
				},
				"wait": func() *string {
					res, err := c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
					if err != nil || res.JSON200 == nil {
						t.Fatalf("WaitForComments = %v, %v", res, err)
					}
					return res.JSON200.Notice
				},
			}
			if n := notices[first](); n != nil {
				t.Errorf("%s with no newer version noticed %q, want nothing", first, *n)
			}
			updates.status = newerStatus(t, time.Now())
			if n := notices[first](); n == nil || *n != want {
				t.Errorf("%s noticed %v, want %q", first, n, want)
			}
			for name, notice := range notices {
				if n := notice(); n != nil {
					t.Errorf("%s after the connection was told noticed %q, want nothing", name, *n)
				}
			}
		})
	}
}

// A daemon other than the default one tells its agents to set up again with the command that reaches it,
// and leaves updating its build to the user.
func TestAnotherDaemonsTextsReachIt(t *testing.T) {
	updates := &fakeUpdates{status: newerStatus(t, time.Now())}
	exe := "/home/me/my builds/shit"
	h := newHarness(t, WithAgents(newFakeAgents()), WithReviews(&fakeReviews{}), WithUpdates(channelURL, updates), WithExecutable(exe, false))
	h.runUntilCleanup(t)
	res, err := h.client(t).RegisterAgentWithResponse(context.Background(), api.AgentInfo{PluginVersion: optional("1.0.0"), Harness: optional("claude-code")})
	if err != nil || res.JSON201 == nil {
		t.Fatalf("RegisterAgent = %v, %v", res, err)
	}
	if got, want := res.JSON201.Warning, agents.RestartWarning("1.0.0", "1.2.3-test", "claude-code", cmdline.For(h.path, exe)); got == nil || *got != want {
		t.Errorf("warning %v, want %q", got, want)
	}
	if got, want := res.JSON201.Notice, agents.UpdateNotice("2.0.0", "1.2.3-test", true, false); got == nil || *got != want {
		t.Errorf("notice %v, want %q", got, want)
	}
}
