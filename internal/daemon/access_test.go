package daemon

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// accessDaemon is a daemon serving the access requests of a reviews service, with a review of a doc
// beside AGENTS.md and .env, which ask.
type accessDaemon struct {
	svc    *reviews.Service
	api    *api.ClientWithResponses
	review string
}

func newAccessDaemon(t *testing.T, opts ...reviews.Option) *accessDaemon {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(dir, "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	bus := appapi.NewBus(connections.New(appapi.NewRouter().Serve))
	opts = append([]reviews.Option{reviews.WithAccessURL(func(id string) string { return "http://127.0.0.1:7331/access/" + id })}, opts...)
	svc := reviews.New(func(string) string { return "" }, bus, opts...)
	if err := svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Stop)
	work := filepath.Join(dir, "work")
	for name, content := range map[string]string{"plan.md": "# Plan", "AGENTS.md": "# Agents", ".env": "KEY=1"} {
		if err := os.MkdirAll(work, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(work, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	sh, err := svc.Share(ctx, reviews.Share{WorkingDir: work, Path: "plan.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, WithAccess(svc))
	h.runUntilCleanup(t)
	return &accessDaemon{svc: svc, api: h.client(t), review: sh.Handle}
}

// ask has the browser by open link in the review, which must wait.
func (d *accessDaemon) ask(t *testing.T, link string, by store.DeviceRef) reviews.AccessRequest {
	t.Helper()
	_, err := d.svc.OpenFile(context.Background(), d.review, "", link, by, false)
	var w *reviews.Waiting
	if !errors.As(err, &w) {
		t.Fatalf("OpenFile(%q) = %v, want it waiting", link, err)
	}
	return w.Request
}

func TestListAccessRequests(t *testing.T) {
	d := newAccessDaemon(t)
	ctx := context.Background()
	res, err := d.api.ListAccessRequestsWithResponse(ctx)
	if err != nil || res.JSON200 == nil || len(res.JSON200.Requests) != 0 {
		t.Fatalf("ListAccessRequests with none = %v, %v; want an empty list", res, err)
	}
	firefox := store.DeviceRef{ID: "b1", Description: "Firefox on Linux"}
	agents := d.ask(t, "AGENTS.md", firefox)
	d.ask(t, "AGENTS.md", store.DeviceRef{ID: "b2", Description: "Chrome on Android"})
	env := d.ask(t, ".env", firefox)

	res, err = d.api.ListAccessRequestsWithResponse(ctx)
	if err != nil || res.JSON200 == nil || len(res.JSON200.Requests) != 2 {
		t.Fatalf("ListAccessRequests = %v, %v; want 2 requests", res, err)
	}
	got := res.JSON200.Requests[0]
	if got.Id != agents.ID || got.Number != 1 || got.Review != d.review || got.Path != "AGENTS.md" ||
		got.Reason != api.AccessRequestReasonMatchesAsk || got.Pattern == nil || *got.Pattern != "AGENTS.md" || got.Extension != nil ||
		got.ApprovalUrl != "http://127.0.0.1:7331/access/"+agents.ID || got.State != api.AccessRequestStateWaiting ||
		len(got.Browsers) != 2 || got.Browsers[0] != "Firefox on Linux" || got.Browsers[1] != "Chrome on Android" ||
		!got.RequestedAt.Equal(agents.At) || !got.ExpiresAt.Equal(agents.ExpiresAt) {
		t.Errorf("first request = %+v, want request 1 for AGENTS.md, asked by both browsers", got)
	}
	want := api.AccessChoice{Always: api.AccessAlwaysAsk, Change: api.SettingChange{Setting: "files.ask", Op: api.SettingChangeOpRemove, Value: "AGENTS.md"}}
	if len(got.Choices) != 3 || got.Choices[0].Always != api.AccessAlwaysFile || got.Choices[1].Always != api.AccessAlwaysFolder || got.Choices[2] != want {
		t.Errorf("first request's choices = %+v, want file, folder and %+v", got.Choices, want)
	}
	if res.JSON200.Requests[1].Id != env.ID {
		t.Errorf("second request = %+v, want %s", res.JSON200.Requests[1], env.ID)
	}
}

func TestApproveAndDenyAccess(t *testing.T) {
	d := newAccessDaemon(t)
	ctx := context.Background()
	by := store.DeviceRef{ID: "b1", Description: "Firefox on Linux"}
	agents := d.ask(t, "AGENTS.md", by)
	env := d.ask(t, ".env", by)

	one := 1
	approved, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Number: &one})
	if err != nil || approved.JSON200 == nil || approved.JSON200.Request.Id != agents.ID || approved.JSON200.Request.State != api.AccessRequestStateApproved {
		t.Fatalf("ApproveAccess of number 1 = %v, %v; want request %s approved", approved, err, agents.ID)
	}
	if f, err := d.svc.OpenFile(ctx, d.review, "", "AGENTS.md", by, false); err != nil || string(f.Content) != "# Agents" {
		t.Errorf("OpenFile once approved = %q, %v; want it open", f.Content, err)
	}
	denied, err := d.api.DenyAccessWithResponse(ctx, api.AccessRequestRef{Id: &env.ID})
	if err != nil || denied.JSON200 == nil || denied.JSON200.Number != 2 || denied.JSON200.State != api.AccessRequestStateDenied {
		t.Fatalf("DenyAccess by id = %v, %v; want request 2 denied", denied, err)
	}

	// Answered already, unknown, or named wrong.
	again, err := d.api.DenyAccessWithResponse(ctx, api.AccessRequestRef{Number: &one})
	if err != nil || again.JSON409 == nil || again.JSON409.Message != "request 1 for AGENTS.md was approved already" {
		t.Errorf("DenyAccess of an approved request = %v, %v; want 409 saying so", again, err)
	}
	if res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Id: &env.ID}); err != nil || res.JSON409 == nil {
		t.Errorf("ApproveAccess of a denied request = %v, %v; want 409", res, err)
	}
	nine := 9
	if res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Number: &nine}); err != nil || res.StatusCode() != http.StatusNotFound {
		t.Errorf("ApproveAccess of an unknown number = %v, %v; want 404", res, err)
	}
	if res, err := d.api.DenyAccessWithResponse(ctx, api.AccessRequestRef{}); err != nil || res.StatusCode() != http.StatusUnprocessableEntity {
		t.Errorf("DenyAccess naming nothing = %v, %v; want 422", res, err)
	}
	if res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Number: &one, Id: &env.ID}); err != nil || res.StatusCode() != http.StatusUnprocessableEntity {
		t.Errorf("ApproveAccess naming both = %v, %v; want 422", res, err)
	}
}

// The approval's choice reaches the service, and what it changed comes back; a choice the request doesn't
// offer, or none the API knows, is refused.
func TestApproveAccessAlways(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte("# mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	live := config.NewLive(cfg)
	d := newAccessDaemon(t, reviews.WithFileRules(func() config.Files { return live.Config().Files }), reviews.WithFileSettings(live))
	ctx := context.Background()
	by := store.DeviceRef{ID: "b1", Description: "Firefox on Linux"}
	agents := d.ask(t, "AGENTS.md", by)
	env := d.ask(t, ".env", by)

	for _, always := range []api.AccessAlways{"outside", "never"} {
		res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Id: &agents.ID, Always: &always})
		if err != nil || res.JSON422 == nil {
			t.Errorf("ApproveAccess with %q = %v, %v; want 422", always, res, err)
		}
	}
	always := api.AccessAlwaysAsk
	res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Id: &agents.ID, Always: &always})
	if err != nil || res.JSON200 == nil {
		t.Fatalf("ApproveAccess with ask = %v, %v", res, err)
	}
	a := res.JSON200
	if a.Request.Id != agents.ID || a.Request.State != api.AccessRequestStateApproved || a.ConfigFile == nil || *a.ConfigFile != path ||
		a.Change == nil || *a.Change != (api.SettingChange{Setting: "files.ask", Op: api.SettingChangeOpRemove, Value: "AGENTS.md"}) {
		t.Errorf("ApproveAccess with ask = %+v, want AGENTS.md removed from files.ask in %s", a, path)
	}
	if len(a.Also) != 0 {
		t.Errorf("approved with it = %+v, want none: .env still matches .*", a.Also)
	}
	if res, err := d.api.ApproveAccessWithResponse(ctx, api.AccessApproval{Id: &env.ID}); err != nil || res.JSON200 == nil || res.JSON200.Change != nil {
		t.Errorf("ApproveAccess just this time = %v, %v; want no change", res, err)
	}
}
