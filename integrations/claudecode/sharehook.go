package claudecode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"regexp"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// postShareInput is what the post-share hook reads of Claude Code's PostToolUse input. Claude Code runs it
// only for a share_doc call that succeeded, a failed one being a PostToolUseFailure, with the tool's
// result as its content blocks (recorded with 2.1.346).
type postShareInput struct {
	SessionID    string          `json:"session_id"`
	ToolResponse json.RawMessage `json:"tool_response"`
}

// sharedAs finds the review's handle in share_doc's result. TestPostShareLabelsWithTheNewSession
// (cmd/shit) feeds the hook the result the MCP server gives, so a change to its wording fails there.
var sharedAs = regexp.MustCompile(`(?m)^Shared .+ as review (\S+)\.$`)

// PostShareHook is the plugin's hook after share_doc: it labels the review the share's result names
// with the session in Claude Code's input from in. Claude Code's MCP calls carry no session, and its MCP
// server outlives a session through /clear and /resume, so only the hook knows which session shared.
// A result that names no review labels nothing. It
// writes nothing, so nothing reaches the model.
func PostShareHook(ctx context.Context, in io.Reader, reviews integrations.Reviews) error {
	var input postShareInput
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("reading the PostToolUse hook's input: %w", err)
	}
	handle := sharedReview(input.ToolResponse)
	if handle == "" || input.SessionID == "" {
		return nil
	}
	return reviews.LabelReview(ctx, handle, input.SessionID)
}

// sharedReview is the handle of the review a share_doc result names, empty when it names none.
func sharedReview(response json.RawMessage) string {
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(response, &blocks) != nil {
		return ""
	}
	for _, b := range blocks {
		if m := sharedAs.FindStringSubmatch(b.Text); b.Type == "text" && m != nil {
			return m[1]
		}
	}
	return ""
}
