package reviews

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/config"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

// ownerConfig is a config file with the owner's comments and keys, which a change keeps.
const ownerConfig = `# The owner's settings.
port = 7332 # mine

[files]
# What opens.
open = ["*.md"]
ask = ["AGENTS.md", ".*"]
`

// liveSettings has the service read and save its [files] settings in a config file holding content, as
// the daemon does, and returns the file's path.
func (h *harness) liveSettings(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	live := config.NewLive(cfg)
	h.svc.fileRules = func() config.Files { return live.Config().Files }
	h.svc.fileSettings = live
	return path
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func choiceNames(cs []AccessChoice) []string {
	var out []string
	for _, c := range cs {
		out = append(out, c.Always.String())
	}
	return out
}

// A request offers its file and its folder, and the one choice that lifts the reason it asked, with the
// change each makes.
func TestARequestOffersTheChoicesThatApply(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "Makefile", "all:\n")
	sh := h.share(t, "docs/spec.md")
	h.liveSettings(t, ownerConfig)
	d := h.connect(t)
	tests := []struct {
		link string
		want []AccessChoice
	}{
		{"~/outside/secret.md", []AccessChoice{
			{AlwaysFile, SettingChange{"files.allow", AddTo, filepath.Join(h.outside, "secret.md")}},
			{AlwaysFolder, SettingChange{"files.allow", AddTo, h.outside}},
			{AlwaysOutside, SettingChange{"files.open_outside", SetTo, "true"}},
		}},
		{"../.private/notes.md", []AccessChoice{
			{AlwaysFile, SettingChange{"files.allow", AddTo, h.path(".private/notes.md")}},
			{AlwaysFolder, SettingChange{"files.allow", AddTo, h.path(".private")}},
			{AlwaysAsk, SettingChange{"files.ask", RemoveFrom, ".*"}},
		}},
		{"../main.go", []AccessChoice{
			{AlwaysFile, SettingChange{"files.allow", AddTo, h.path("main.go")}},
			{AlwaysFolder, SettingChange{"files.allow", AddTo, h.work}},
			{AlwaysType, SettingChange{"files.open", AddTo, "*.go"}},
		}},
		// No extension to add.
		{"../Makefile", []AccessChoice{
			{AlwaysFile, SettingChange{"files.allow", AddTo, h.path("Makefile")}},
			{AlwaysFolder, SettingChange{"files.allow", AddTo, h.work}},
		}},
	}
	for _, tt := range tests {
		// A browser of its own for each, past the waiting requests a browser may have.
		h.connect(t).waiting(t, sh.Handle, tt.link)
	}
	got := h.svc.WaitingAccess(sh.Handle)
	if len(got) != len(tests) {
		t.Fatalf("waiting = %+v, want %d requests", got, len(tests))
	}
	for i, tt := range tests {
		if !slices.Equal(got[i].Choices, tt.want) {
			t.Errorf("choices for %s = %+v, want %+v", tt.link, got[i].Choices, tt.want)
		}
	}
	// The browser that asked never gets them: they name real paths.
	if s := d.snapshot(t, sh.Handle).GetAccessRequests(); strings.Contains(s[0].String(), h.outside) {
		t.Errorf("the snapshot's request %v names the real path", s[0])
	}
}

func TestAnExtensionIsAddedAsAGlobMatchingItAlone(t *testing.T) {
	if got := escapeGlob(".[x*?\\"); got != `.\[x\*\?\\` {
		t.Errorf("escapeGlob = %q", got)
	}
}

// Each choice saves its change in the config file, keeping the rest of it, applies it at once, and opens
// the file in its review as just this time does; the change reaches every review.
func TestEachChoiceChangesTheSettings(t *testing.T) {
	tests := []struct {
		always Always
		link   string
		// line is the key's line in the file once changed, with the outside folder's real path for OUT.
		line string
		// then is a link the change opens in another review, at once.
		then string
	}{
		{AlwaysFile, "~/outside/secret.md", `allow = ["OUT/secret.md"]`, "~/outside/secret.md"},
		{AlwaysFolder, "~/outside/secret.md", `allow = ["OUT"]`, "~/outside/more.md"},
		{AlwaysOutside, "~/outside/secret.md", `open_outside = true`, "~/outside/more.md"},
		{AlwaysType, "../main.go", `open = ["*.md", "*.go"]`, "../main.go"},
		{AlwaysAsk, "../AGENTS.md", `ask = [".*"]`, "../AGENTS.md"},
	}
	for _, tt := range tests {
		t.Run(tt.always.String(), func(t *testing.T) {
			h := newHarness(t)
			h.fileTree(t)
			if err := os.WriteFile(filepath.Join(h.outside, "more.md"), []byte("# More"), 0o644); err != nil {
				t.Fatal(err)
			}
			sh := h.share(t, "docs/spec.md")
			other := h.share(t, "docs/other.md")
			path := h.liveSettings(t, ownerConfig)
			d := h.connect(t)
			r := d.waiting(t, sh.Handle, tt.link)

			a, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(r.GetId()), tt.always)
			if err != nil {
				t.Fatal(err)
			}
			if a.Request.State != AccessApproved || a.Change == nil || a.File != path || len(a.Also) != 0 {
				t.Errorf("approval = %+v, want the request approved, its change saved in %s", a, path)
			}
			text := readFile(t, path)
			line := strings.ReplaceAll(tt.line, "OUT", h.outside)
			for _, kept := range []string{"# The owner's settings.\n", "port = 7332 # mine\n", "# What opens.\n", line + "\n"} {
				if !strings.Contains(text, kept) {
					t.Errorf("config file = %q, want it to hold %q", text, kept)
				}
			}
			if got := flatten(d.open(t, sh.Handle, tt.link)); got.kind == "waiting" || got.kind == "refusal" {
				t.Errorf("OpenFile of the approved file = %+v, want it open", got)
			}
			if got := flatten(d.openFrom(t, other.Handle, "", tt.then)); got.kind == "waiting" || got.kind == "refusal" {
				t.Errorf("OpenFile(%s) in another review = %+v, want it open by the new settings", tt.then, got)
			}
		})
	}
}

// A choice that doesn't lift the reason the request asked is refused, and nothing is saved or approved.
func TestAChoiceThatDoesntApplyIsRefused(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "Makefile", "all:\n")
	sh := h.share(t, "docs/spec.md")
	path := h.liveSettings(t, ownerConfig)
	tests := []struct {
		link   string
		always Always
		want   string
	}{
		{"../AGENTS.md", AlwaysOutside, `request 1 for AGENTS.md asks because it matches "AGENTS.md" in files.ask, which "outside" doesn't lift: it takes file, folder or ask`},
		{"../main.go", AlwaysAsk, `request 2 for main.go asks because it matches no files.open pattern, which "ask" doesn't lift: it takes file, folder or type`},
		{"~/outside/secret.md", AlwaysType, `request 3 for ~/outside/secret.md asks because it's outside the project, which "type" doesn't lift: it takes file, folder or outside`},
		{"../Makefile", AlwaysType, `request 4 for Makefile asks because it matches no files.open pattern, and has no extension to add, which "type" doesn't lift: it takes file or folder`},
	}
	for _, tt := range tests {
		r := h.connect(t).waiting(t, sh.Handle, tt.link)
		_, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(r.GetId()), tt.always)
		var refused *ChoiceRefused
		if !errors.As(err, &refused) || err.Error() != tt.want {
			t.Errorf("approving %s with %s = %v, want %q", tt.link, tt.always, err, tt.want)
		}
	}
	if got := readFile(t, path); got != ownerConfig {
		t.Errorf("config file after the refusals = %q, want it unchanged", got)
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != len(tests) {
		t.Errorf("waiting after the refusals = %+v, want every request", got)
	}
}

// The other waiting requests a change opens are approved with it, in any review, and the browsers
// following those reviews hear of it; the rest keep waiting.
func TestAChangeApprovesTheRequestsItOpens(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	if err := os.WriteFile(filepath.Join(h.outside, "more.md"), []byte("# More"), 0o644); err != nil {
		t.Fatal(err)
	}
	sh := h.share(t, "docs/spec.md")
	other := h.share(t, "docs/other.md")
	h.liveSettings(t, ownerConfig)
	a, b := h.connect(t), h.connect(t)
	b.snapshot(t, other.Handle)
	first := a.waiting(t, sh.Handle, "~/outside/secret.md")
	agents := a.waiting(t, sh.Handle, "../AGENTS.md")
	sameInOther := b.waiting(t, other.Handle, "~/outside/secret.md")
	more := b.waiting(t, other.Handle, "~/outside/more.md")

	got, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(first.GetId()), AlwaysFolder)
	if err != nil {
		t.Fatal(err)
	}
	var also []string
	for _, r := range got.Also {
		if r.State == AccessApproved {
			also = append(also, r.ID)
		}
	}
	if !slices.Equal(also, []string{sameInOther.GetId(), more.GetId()}) {
		t.Errorf("approved with it = %+v, want requests %d and %d", got.Also, sameInOther.GetNumber(), more.GetNumber())
	}
	for _, want := range []string{sameInOther.GetId(), more.GetId()} {
		if ev := b.answered(t); ev.GetId() != want || ev.GetAnswer() != appv1.AccessAnswered_ANSWER_APPROVED {
			t.Errorf("event = %v, want request %s approved", ev, want)
		}
		// The approval has it join the review.
		b.event(t, &appv1.FileChanged{})
	}
	if w := h.svc.WaitingAccess(""); len(w) != 1 || w[0].ID != agents.GetId() {
		t.Errorf("waiting = %+v, want AGENTS.md's request alone, which the folder doesn't open", w)
	}
	// Just this time changes nothing, so it approves no other.
	again := a.waiting(t, sh.Handle, "../.private/notes.md")
	if got, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(again.GetId()), JustThisTime); err != nil || got.Change != nil || len(got.Also) != 0 {
		t.Errorf("approving just this time = %+v, %v; want no change", got, err)
	}
}

// A config file that can't take the change, such as one writing the key as a dotted key, gets nothing
// written, and the request stays waiting.
func TestAChangeTheFileCantTakeApprovesNothing(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	content := "files.allow = []\n"
	path := h.liveSettings(t, content)
	r := h.connect(t).waiting(t, sh.Handle, "~/outside/secret.md")
	_, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(r.GetId()), AlwaysFile)
	var notSaved *SettingNotSaved
	if !errors.As(err, &notSaved) || !strings.HasPrefix(err.Error(), "request 1 for ~/outside/secret.md isn't approved: changing files.allow: ") {
		t.Errorf("approving = %v, want it not saved", err)
	}
	if got := readFile(t, path); got != content {
		t.Errorf("config file = %q, want it unchanged", got)
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 1 || got[0].State != AccessWaiting {
		t.Errorf("waiting = %+v, want the request still waiting", got)
	}
}

// An ended request saves nothing, whatever the choice.
func TestAnEndedRequestSavesNoChoice(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	path := h.liveSettings(t, ownerConfig)
	r := h.connect(t).waiting(t, sh.Handle, "~/outside/secret.md")
	if _, err := h.svc.DenyAccess(context.Background(), AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	var ended *AccessEnded
	if _, err := h.svc.ApproveAccessAlways(context.Background(), AccessByID(r.GetId()), AlwaysOutside); !errors.As(err, &ended) {
		t.Errorf("approving a denied request = %v, want it ended", err)
	}
	if got := readFile(t, path); got != ownerConfig {
		t.Errorf("config file = %q, want it unchanged", got)
	}
}
