package claudecode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// sessionEndInput is what the SessionEnd hook reads of Claude Code's input.
type sessionEndInput struct {
	SessionID string `json:"session_id"`
}

// SessionEndHook is the plugin's SessionEnd hook, which Claude Code runs on exit, /clear and /resume: it
// ends the reviews labelled with the session in Claude Code's input from in. The MCP server's exit can't
// say so, as it outlives a session through /clear and /resume.
// Claude Code cancels the hook after about 1.5 s whatever its timeout, so it makes this one call alone.
func SessionEndHook(ctx context.Context, in io.Reader, reviews integrations.Reviews) error {
	var input sessionEndInput
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("reading the SessionEnd hook's input: %w", err)
	}
	if input.SessionID == "" {
		return nil
	}
	return reviews.EndSessionReviews(ctx, input.SessionID)
}
