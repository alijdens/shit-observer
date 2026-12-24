package daemon

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/agents"
)

func endNothing(context.Context, string) error { return nil }

// fakeAgents knows the connection "C", and records why each attach of it ended.
type fakeAgents struct {
	attaching chan struct{}
	causes    chan error
	ended     []string
	err       error
	info      agents.Info
	noticed   string
}

func newFakeAgents() *fakeAgents {
	return &fakeAgents{attaching: make(chan struct{}, 1), causes: make(chan error, 1)}
}

func (f *fakeAgents) Register(info agents.Info) (string, error) {
	f.info = info
	return "C", nil
}

func (f *fakeAgents) Update(conn string, info agents.Info) error {
	if conn != "C" {
		return agents.ErrUnknown
	}
	f.info = info
	return nil
}

func (f *fakeAgents) Info(conn string) (agents.Info, bool) { return f.info, conn == "C" }

func (f *fakeAgents) Attach(ctx context.Context, conn string) error {
	if conn != "C" {
		return agents.ErrUnknown
	}
	f.attaching <- struct{}{}
	<-ctx.Done()
	f.causes <- context.Cause(ctx)
	return ctx.Err()
}

func (f *fakeAgents) Notify(conn, version string) bool {
	if conn != "C" || f.noticed == version {
		return false
	}
	f.noticed = version
	return true
}

func (f *fakeAgents) End(_ context.Context, conn string) error {
	if conn != "C" {
		return agents.ErrUnknown
	}
	f.ended = append(f.ended, conn)
	return f.err
}

func TestAgentConnectionOperations(t *testing.T) {
	fake := newFakeAgents()
	h := newHarness(t, WithAgents(fake))
	h.runUntilCleanup(t)
	c := h.client(t)
	ctx := context.Background()

	if conn := registered(t, h); conn != "C" {
		t.Fatalf("registered %q, want C", conn)
	}
	unknown, err := c.AttachAgentWithResponse(ctx, "X")
	if err != nil || unknown.JSON404 == nil || !strings.Contains(unknown.JSON404.Message, "no agent connection X") {
		t.Fatalf("AttachAgent of an unknown connection = %v, %v; want 404", unknown, err)
	}
	ended, err := c.EndAgentWithResponse(ctx, "C")
	if err != nil || ended.StatusCode() != http.StatusNoContent || len(fake.ended) != 1 {
		t.Fatalf("EndAgent = %v, %v (ended %q); want 204 ending C", ended, err, fake.ended)
	}
	missing, err := c.EndAgentWithResponse(ctx, "X")
	if err != nil || missing.JSON404 == nil {
		t.Fatalf("EndAgent of an unknown connection = %v, %v; want 404", missing, err)
	}
	fake.err = errors.New("disk full")
	failed, err := c.EndAgentWithResponse(ctx, "C")
	if err != nil || failed.StatusCode() != http.StatusInternalServerError {
		t.Fatalf("EndAgent failing = %v, %v; want 500", failed, err)
	}
}

// An attach ends when its agent goes away, which counts down the grace period.
func TestAttachEndsWithItsClient(t *testing.T) {
	fake := newFakeAgents()
	h := newHarness(t, WithAgents(fake))
	h.runUntilCleanup(t)
	ctx, cancel := context.WithCancel(context.Background())
	go h.client(t).AttachAgentWithResponse(ctx, "C")
	<-fake.attaching
	cancel()
	if cause := <-fake.causes; errors.Is(cause, agents.ErrClosed) {
		t.Fatalf("attach ended with cause %v, want the agent gone", cause)
	}
}

// A pending attach doesn't hold up stopping the daemon, and ends as the daemon stopping, which counts
// down no grace period.
func TestAttachEndsWhenTheDaemonStops(t *testing.T) {
	fake := newFakeAgents()
	h := newHarness(t, WithAgents(fake))
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	type response struct {
		status int
		err    error
	}
	done := make(chan response, 1)
	go func() {
		res, err := h.client(t).AttachAgentWithResponse(context.Background(), "C")
		if err != nil {
			done <- response{err: err}
			return
		}
		done <- response{status: res.StatusCode()}
	}()
	<-fake.attaching
	cancel()
	if err := h.wait(t); err != nil {
		t.Fatalf("Run = %v, want nil", err)
	}
	if cause := <-fake.causes; !errors.Is(cause, agents.ErrClosed) {
		t.Errorf("attach ended with cause %v, want ErrClosed", cause)
	}
	if r := <-done; r.err != nil || r.status != http.StatusServiceUnavailable {
		t.Fatalf("AttachAgent = %d, %v; want 503", r.status, r.err)
	}
}
