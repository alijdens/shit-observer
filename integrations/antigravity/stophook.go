package antigravity

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// hookTimeout bounds each of the plugin's hooks, in seconds, so a daemon that doesn't answer doesn't hold
// the conversation up for agy's default of thirty.
const hookTimeout = 10

// hookStop is the plugin's Stop hook, as `shit hook antigravity stop`.
const hookStop = "stop"

// RunHook runs the plugin's hook: StopHook.
func (Harness) RunHook(ctx context.Context, name string, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	if name == hookStop {
		return StopHook(ctx, in, out, reviews)
	}
	return integrations.ErrNoHook
}

// stopInput is what the Stop hook reads of agy's input.
type stopInput struct {
	ConversationID string `json:"conversationId"`
	// ContinuationActive is set while the agent works on what a Stop hook asked for in this turn.
	ContinuationActive bool `json:"continuationActive"`
	// TerminationReason is why the turn ended: NO_TOOL_CALL when the agent finished it.
	TerminationReason string `json:"terminationReason"`
}

// StopHook is the plugin's Stop hook: it reads agy's input from in and, when the conversation has open
// reviews nothing waits on, writes to out the output that has the agent continue with a reminder of
// them; otherwise it writes nothing. It reminds once per turn, and only of a turn the agent finished:
// one the user cancelled, or that ended on an error or a limit, ends.
func StopHook(ctx context.Context, in io.Reader, out io.Writer, reviews integrations.Reviews) error {
	var input stopInput
	if err := json.NewDecoder(in).Decode(&input); err != nil {
		return fmt.Errorf("reading the Stop hook's input: %w", err)
	}
	if input.ContinuationActive || input.ConversationID == "" || input.TerminationReason != "NO_TOOL_CALL" {
		return nil
	}
	reminder, err := integrations.IdleReminder(ctx, reviews, input.ConversationID)
	if err != nil || reminder == "" {
		return err
	}
	// agy injects the reason as a system message when the agent continues.
	return json.NewEncoder(out).Encode(struct {
		Decision string `json:"decision"`
		Reason   string `json:"reason"`
	}{"continue", reminder})
}
