package claudecode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// hookTimeout bounds each of the plugin's hooks, in seconds, so a daemon that doesn't answer doesn't hold
// the session up for Claude Code's default of ten minutes.
const hookTimeout = 10

// The hooks the plugin runs, as `shit hook claude-code <name>`.
const (
	hookStop       = "stop"
	hookPostShare  = "post-share"
	hookSessionEnd = "session-end"
)

// RunHook runs the plugin's hooks: StopHook, PostShareHook and SessionEndHook.
func (Harness) RunHook(ctx context.Context, name string, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	switch name {
	case hookStop:
		return StopHook(ctx, in, out, reviews)
	case hookPostShare:
		return PostShareHook(ctx, in, reviews)
	case hookSessionEnd:
		return SessionEndHook(ctx, in, reviews)
	}
	return integrations.ErrNoHook
}

// stopInput is what the Stop hook reads of Claude Code's input.
type stopInput struct {
	SessionID string `json:"session_id"`
	// StopHookActive is set while Claude continues because a Stop hook told it to.
	StopHookActive bool `json:"stop_hook_active"`
}

// StopHook is the plugin's Stop hook: it reads Claude Code's input from in and, when the session has
// open reviews nothing waits on (no `shit wait`, by their listening state), writes to out the output
// that has Claude continue with a reminder of them; otherwise it writes nothing. It doesn't remind a
// Claude that continues because of a Stop hook already, so it reminds once per turn. reviews lists
// the session's open reviews.
func StopHook(ctx context.Context, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	var input stopInput
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("reading the Stop hook's input: %w", err)
	}
	if input.StopHookActive || input.SessionID == "" {
		return nil
	}
	reminder, err := integrations.IdleReminder(ctx, reviews, input.SessionID)
	if err != nil || reminder == "" {
		return err
	}
	// Additional context has Claude continue with the reminder, as a "block" decision does, without
	// Claude Code showing the user a "stop hook problem" (observed with 2.1.337).
	type output struct {
		HookEventName     string `json:"hookEventName"`
		AdditionalContext string `json:"additionalContext"`
	}
	return json.NewEncoder(out).Encode(map[string]output{"hookSpecificOutput": {HookEventName: "Stop", AdditionalContext: reminder}})
}
