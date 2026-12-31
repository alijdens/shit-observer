package integrations

import (
	"bytes"
	_ "embed"

	"github.com/alijdens/shit-observer/internal/feedback"
)

// reviewLoopSkill teaches the review loop and how to treat comments. It is the same for every harness,
// so it names none of them, and each integration writes it into its plugin.
//
//go:embed skill/SKILL.md
var reviewLoopSkill []byte

// ReviewLoopName is the review-loop skill's own name, which a harness that namespaces skills by plugin
// keeps.
const ReviewLoopName = "review-loop"

var skillNameLine = []byte("\nname: " + ReviewLoopName + "\n")

// skillCommand stands in the skill's file for the command line of every shit command it gives the agent
// to run.
const skillCommand = "{{shit}}"

// skillGuests stands in the skill's file for the paragraph about guests' comments.
const skillGuests = "{{guests}}"

// ReviewLoopSkill is the review-loop skill's SKILL.md, named name, giving command, the command line that
// reaches the plugin's daemon (cmdline.For), for every shit command it has the agent run. A harness that
// doesn't namespace skills by plugin names it after the plugin, so the skills of two daemons' plugins
// don't clash.
func ReviewLoopSkill(name, command string) []byte {
	skill := bytes.Replace(reviewLoopSkill, skillNameLine, []byte("\nname: "+name+"\n"), 1)
	skill = bytes.Replace(skill, []byte(skillGuests), []byte(feedback.GuestComments), 1)
	return bytes.ReplaceAll(skill, []byte(skillCommand), []byte(command))
}
