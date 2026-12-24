package opencode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// The hooks the plugin runs, as `shit hook opencode <name>`, each with what opencode gave the plugin as
// JSON on stdin.
const (
	hookIdle       = "idle"
	hookSessionEnd = "session-end"
)

// RunHook runs the plugin's hooks: IdleHook and SessionEndHook.
func (Harness) RunHook(ctx context.Context, name string, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	switch name {
	case hookIdle:
		return IdleHook(ctx, in, out, reviews)
	case hookSessionEnd:
		return SessionEndHook(ctx, in, reviews)
	}
	return integrations.ErrNoHook
}

// idleInput is what the idle hook reads of opencode's experimental.idle input.
type idleInput struct {
	SessionID string `json:"sessionID"`
}

// IdleHook is the plugin's hook before a session goes idle: it reads opencode's experimental.idle input
// from in and, when the session has open reviews nothing waits on, writes to out the reminder the plugin
// continues the session with; otherwise it writes nothing. The plugin reminds once per turn.
func IdleHook(ctx context.Context, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	var input idleInput
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("reading the idle hook's input: %w", err)
	}
	if input.SessionID == "" {
		return nil
	}
	reminder, err := integrations.IdleReminder(ctx, reviews, input.SessionID)
	if err != nil || reminder == "" {
		return err
	}
	_, err = io.WriteString(out, reminder)
	return err
}

// sessionEvent is what the session-end hook reads of an opencode event.
type sessionEvent struct {
	Type string `json:"type"`
	Data struct {
		SessionID string `json:"sessionID"`
	} `json:"data"`
}

// SessionEndHook is the plugin's hook on a session's end: it reads the opencode event from in and, when
// it archived or deleted a session, ends that session's reviews, which then show no agent connected.
// opencode sessions never close otherwise. Any other event
// ends nothing.
func SessionEndHook(ctx context.Context, in io.Reader, reviews integrations.Reviews) error {
	var event sessionEvent
	if err := json.NewDecoder(in).Decode(&event); err != nil {
		return fmt.Errorf("reading the session-end hook's input: %w", err)
	}
	if (event.Type != "session.archived" && event.Type != "session.deleted") || event.Data.SessionID == "" {
		return nil
	}
	return reviews.EndSessionReviews(ctx, event.Data.SessionID)
}
