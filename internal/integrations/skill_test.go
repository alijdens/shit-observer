package integrations

import (
	"regexp"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/feedback"
)

// anotherDaemon is the command line that reaches a daemon other than the default one, with a space to quote.
var anotherDaemon = cmdline.For("/Users/a/Library/Application Support/shit-dev/daemon.sock", "/Users/a/my builds/shit")

// TestReviewLoopSkillOfAWokenAgent has an agent that share_doc says is woken start no wait.
func TestReviewLoopSkillOfAWokenAgent(t *testing.T) {
	const want = "When `share_doc`'s result says you're woken when the user comments, start no wait, now or later: end your turn"
	if !strings.Contains(string(reviewLoopSkill), want) {
		t.Errorf("the review-loop skill doesn't say %q", want)
	}
}

func TestReviewLoopSkillUnderItsOwnName(t *testing.T) {
	for _, command := range []string{cmdline.Default, anotherDaemon} {
		got := string(ReviewLoopSkill(ReviewLoopName, command))
		if want := strings.ReplaceAll(strings.Replace(string(reviewLoopSkill), skillGuests, feedback.GuestComments, 1), skillCommand, command); got != want {
			t.Errorf("ReviewLoopSkill(%q, %q) = %s\nwant the skill's file with the command %s", ReviewLoopName, command, got, want)
		}
		if !strings.HasPrefix(got, "---\nname: review-loop\n") {
			t.Errorf("ReviewLoopSkill(%q, %q) = %s\nwant its frontmatter to name it review-loop", ReviewLoopName, command, got)
		}
	}
}

// TestReviewLoopSkillNamedAfterThePlugin renames the skill in its frontmatter, and nowhere else.
func TestReviewLoopSkillNamedAfterThePlugin(t *testing.T) {
	got := string(ReviewLoopSkill("shit-dev", cmdline.Default))
	if !strings.HasPrefix(got, "---\nname: shit-dev\ndescription: ") {
		t.Errorf("ReviewLoopSkill(\"shit-dev\") = %s\nwant its frontmatter to name it shit-dev", got)
	}
	if want := strings.Replace(string(ReviewLoopSkill(ReviewLoopName, cmdline.Default)), "name: review-loop", "name: shit-dev", 1); got != want {
		t.Errorf("ReviewLoopSkill(\"shit-dev\") = %s\nwant %s", got, want)
	}
}

// TestReviewLoopSkillReachesItsDaemon has every command the skill gives the agent reach the plugin's
// daemon: plain shit for the default one, and SHIT_DAEMON with its executable for another.
func TestReviewLoopSkillReachesItsDaemon(t *testing.T) {
	for _, tt := range []struct{ command, want string }{
		{cmdline.Default, "`shit wait <review>`"},
		{anotherDaemon, "`SHIT_DAEMON='/Users/a/Library/Application Support/shit-dev/daemon.sock' '/Users/a/my builds/shit' wait <review>`"},
	} {
		got := string(ReviewLoopSkill(ReviewLoopName, tt.command))
		if !strings.Contains(got, tt.want) {
			t.Errorf("ReviewLoopSkill with %q = %s\nwant it to say %s", tt.command, got, tt.want)
		}
		if strings.Contains(got, skillCommand) {
			t.Errorf("ReviewLoopSkill with %q = %s\nwant no %s left", tt.command, got, skillCommand)
		}
	}
	// The program itself, not a command line to run, is named as it is.
	if !strings.Contains(string(reviewLoopSkill), "what the `shit` command can do") {
		t.Error("the review-loop skill's file doesn't name the `shit` command as it is")
	}
	// A command line written out in the file would reach the default daemon whatever the plugin's.
	if m := regexp.MustCompile("`shit [a-z][^`]*`").FindAll(reviewLoopSkill, -1); len(m) > 0 {
		t.Errorf("the review-loop skill's file gives %q literally, want each through %s", m, skillCommand)
	}
}

// TestReviewLoopSkillNamesNoHarness keeps the skill generic: every harness's integration writes it as it
// is.
func TestReviewLoopSkillNamesNoHarness(t *testing.T) {
	for _, harness := range []string{"claude", "anthropic", "opencode", "antigravity", "agy", "codex", "gemini", "cursor", "copilot"} {
		if regexp.MustCompile(`(?i)\b` + harness).Match(reviewLoopSkill) {
			t.Errorf("the review-loop skill names %q", harness)
		}
	}
	// Harnesses' own tools, paths and variables.
	for _, name := range []string{"Bash", "Monitor", "Task", "Skill", "BashOutput", "CLAUDE_", "OPENCODE_", "plugin.json", ".mcp.json", "${"} {
		if strings.Contains(string(reviewLoopSkill), name) {
			t.Errorf("the review-loop skill names %q", name)
		}
	}
}
