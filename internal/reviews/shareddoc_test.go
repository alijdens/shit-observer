package reviews

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

const outsideDoc = "# Outside\n\nThe café opens at nine.\n"

// outsideTree adds to fileTree's tree the docs the tests share from outside the working directory, and has
// the service decide by the rules returned, the defaults until the test changes them.
func (h *harness) outsideTree(t *testing.T) *config.Files {
	t.Helper()
	h.fileTree(t)
	h.writeOutside(t, "plan.md", outsideDoc)
	h.writeOutside(t, "beside.md", "# Beside")
	h.writeOutside(t, "AGENTS.md", "# Outside agents")
	h.writeOutside(t, "notes.txt", "notes")
	h.writeOutside(t, "big.md", strings.Repeat("a", files.MaxSize+1))
	h.writeOutside(t, ".hidden/plan.md", "# Hidden")
	symlinkTo(t, h.out("plan.md"), h.path("docs/plan.md"))
	rules := config.DefaultFiles()
	h.svc.fileRules = func() config.Files { return rules }
	return &rules
}

func (h *harness) out(name string) string { return filepath.Join(h.outside, name) }

func (h *harness) writeOutside(t *testing.T, name, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(h.out(name)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.out(name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func symlinkTo(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestShareOutsideDocTheSettingsOpen(t *testing.T) {
	tests := []struct {
		name  string
		rules func(h *harness, r *config.Files)
		path  func(h *harness) string
		// real is the doc's name in the outside folder.
		real string
	}{
		{"listed in allow", func(h *harness, r *config.Files) { r.Allow = []string{h.out("plan.md")} }, nil, "plan.md"},
		{"listed in allow, matching ask", func(h *harness, r *config.Files) { r.Allow = []string{h.out("AGENTS.md")} }, nil, "AGENTS.md"},
		{"in a folder listed in allow", func(h *harness, r *config.Files) { r.Allow = []string{h.outside} }, nil, "plan.md"},
		{"open_outside", func(_ *harness, r *config.Files) { r.OpenOutside = true }, nil, "plan.md"},
		{"relative", func(_ *harness, r *config.Files) { r.OpenOutside = true }, func(*harness) string { return "../outside/plan.md" }, "plan.md"},
		{"a symlink in the project", func(_ *harness, r *config.Files) { r.OpenOutside = true }, func(*harness) string { return "docs/plan.md" }, "plan.md"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t)
			tt.rules(h, h.outsideTree(t))
			path := h.out(tt.real)
			if tt.path != nil {
				path = tt.path(h)
			}
			sh := h.share(t, path)
			r, err := h.st.Review(context.Background(), sh.Handle)
			if err != nil {
				t.Fatal(err)
			}
			if r.RootDir != h.work || r.DocPath != h.out(tt.real) {
				t.Errorf("review of %s in %s, want %s in the working directory %s", r.DocPath, r.RootDir, h.out(tt.real), h.work)
			}
			want, err := os.ReadFile(h.out(tt.real))
			if err != nil {
				t.Fatal(err)
			}
			snap := h.connect(t).snapshot(t, sh.Handle)
			if snap.GetDocPath() != "~/outside/"+tt.real || string(snap.GetDoc().GetContent()) != string(want) {
				t.Errorf("snapshot of %s with %q, want ~/outside/%s with %q", snap.GetDocPath(), snap.GetDoc().GetContent(), tt.real, want)
			}
		})
	}
}

func TestShareOutsideDocRefused(t *testing.T) {
	const (
		listed = "listing the doc in files.allow would open it"
		call   = "Changing them is the user's call: ask them in your conversation"
	)
	defaults := func(*config.Files) {}
	openOutside := func(r *config.Files) { r.OpenOutside = true }
	tests := []struct {
		name  string
		rules func(r *config.Files)
		path  string
		want  []string
		is    error
	}{
		{"the defaults", defaults, "../outside/plan.md", []string{"files.open_outside is off", listed, "files.open_outside = true", call}, nil},
		{"a symlink in the project", defaults, "docs/plan.md", []string{"files.open_outside is off", listed, call}, nil},
		{"a name matching ask", openOutside, "../outside/AGENTS.md", []string{`matches "AGENTS.md" in files.ask`, listed, call}, nil},
		{"a folder matching ask", openOutside, "../outside/.hidden/plan.md", []string{`matches ".*" in files.ask`, listed, call}, nil},
		{"not in open", func(r *config.Files) { r.OpenOutside, r.Open = true, []string{"*.go"} }, "../outside/plan.md", []string{"matches no pattern in files.open", listed, call}, nil},
		{"asks, and isn't markdown", defaults, "../outside/notes.txt", []string{"files.open_outside is off", "Only a markdown (.md) file can be shared"}, nil},
		{"not markdown", openOutside, "../outside/notes.txt", nil, files.ErrNotMarkdown},
		{"too large", openOutside, "../outside/big.md", nil, files.ErrTooLarge},
		{"missing, once the settings open it", openOutside, "../outside/gone.md", nil, files.ErrMissing},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t)
			tt.rules(h.outsideTree(t))
			_, err := h.svc.Share(context.Background(), Share{WorkingDir: h.work, Path: tt.path, AgentConnection: "c"})
			var refusal *Refusal
			if !errors.As(err, &refusal) || !strings.HasPrefix(err.Error(), tt.path) {
				t.Fatalf("Share = %v, want a refusal of %s", err, tt.path)
			}
			for _, want := range tt.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("Share = %q, want it to hold %q", err, want)
				}
			}
			if tt.is != nil && !errors.Is(err, tt.is) {
				t.Errorf("Share = %v, want %v", err, tt.is)
			}
			if rs := h.svc.WaitingAccess(""); len(rs) != 0 {
				t.Errorf("access requests %+v, want none", rs)
			}
		})
	}
}

// A refusal by the settings is the same whether the doc exists or not, also through a symlink.
func TestShareRefusalHidesWhetherTheDocExists(t *testing.T) {
	h := newHarness(t)
	h.outsideTree(t)
	refusal := func(path string) string {
		t.Helper()
		_, err := h.svc.Share(context.Background(), Share{WorkingDir: h.work, Path: path, AgentConnection: "c"})
		if err == nil {
			t.Fatalf("shared %s, want a refusal", path)
		}
		return err.Error()
	}
	for _, path := range []string{"../outside/plan.md", "docs/plan.md"} {
		there := refusal(path)
		if err := os.Remove(h.out("plan.md")); err != nil {
			t.Fatal(err)
		}
		if gone := refusal(path); gone != there {
			t.Errorf("%s: refused with %q when it's missing and %q when it isn't", path, gone, there)
		}
		h.writeOutside(t, "plan.md", outsideDoc)
	}
}

func TestShareInsideDocWhateverTheSettings(t *testing.T) {
	h := newHarness(t)
	rules := h.outsideTree(t)
	rules.Open, rules.Ask = nil, []string{"*"}
	for _, path := range []string{"docs/spec.md", "AGENTS.md", ".private/notes.md"} {
		if got := h.connect(t).snapshot(t, h.share(t, path).Handle).GetDocPath(); got != path {
			t.Errorf("shared as %s, want %s", got, path)
		}
	}
}

// The doc's folder doesn't become part of the project: a file beside it goes by the settings alone.
func TestSharedOutsideDocOpensNothingBesideIt(t *testing.T) {
	h := newHarness(t)
	rules := h.outsideTree(t)
	rules.Allow = []string{h.out("plan.md")}
	sh := h.share(t, h.out("plan.md"))
	own := answered{kind: "markdown", path: "~/outside/plan.md", content: outsideDoc, sharedDoc: true}
	beside := answered{kind: "markdown", path: "~/outside/beside.md", content: "# Beside"}
	open := func(from, link string) answered {
		t.Helper()
		return flatten(openedFile(t, h.openFile(t, sh.Handle, from, link)))
	}

	for _, from := range []string{"", "~/outside/plan.md"} {
		if got := open(from, "plan.md"); got != own {
			t.Errorf("the doc by its own link from %q = %+v, want %+v", from, got, own)
		}
		if got := open(from, "beside.md"); got.kind != "waiting" || got.path != beside.path {
			t.Errorf("a file beside the doc from %q = %+v, want it waiting", from, got)
		}
	}
	if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "beside.md")); got.GetRefusal().GetReason() != appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT {
		t.Errorf("OpenLinkedDoc of a file beside the doc = %v, want it refused as outside", got)
	}
	rs := h.svc.WaitingAccess(sh.Handle)
	if len(rs) != 1 || rs[0].Doc != own.path {
		t.Errorf("access requests %+v, want one, from the review of %s", rs, own.path)
	}

	rules.OpenOutside = true
	if got := open("", "beside.md"); got != beside {
		t.Errorf("a file beside the doc, with open_outside = %+v, want %+v", got, beside)
	}
	// Not beside the doc, so from the working directory.
	if got := open("", "README.md"); got.path != "README.md" || got.content != "# Readme" {
		t.Errorf("README.md = %+v, want the project's", got)
	}
}

// Once shared, the doc is read, opened and edited whatever the settings say, by a daemon started since too.
func TestSharedOutsideDocOutlivesTheSettings(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.outsideTree(t).OpenOutside = true
	sh, err := h.svc.Share(ctx, Share{WorkingDir: h.work, Path: h.out("plan.md"), AgentConnection: "conn-1", SessionLabel: "S1"})
	if err != nil {
		t.Fatal(err)
	}
	h.stop()
	h.start(t, h.dbPath) // With the default settings, which ask.

	want := answered{kind: "markdown", path: "~/outside/plan.md", content: outsideDoc, sharedDoc: true}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "~/outside/plan.md", "plan.md"))); got != want {
		t.Errorf("the doc by its own link = %+v, want %+v", got, want)
	}

	d := h.connect(t)
	d.subscribe(t, sh.Handle, nil)
	d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, outsideDoc, "The café opens at nine.", "The café opens at ten."))
	edited := strings.Replace(outsideDoc, "nine", "ten", 1)
	if got := readFile(t, h.out("plan.md")); got != edited {
		t.Fatalf("file %q after the edit, want %q", got, edited)
	}

	sub := h.watch(t, sh.Handle)
	wantContent(t, sub.Current, edited)
	h.writeOutside(t, "plan.md", edited+"\nThe agent's.\n")
	h.settle(t)
	wantContent(t, next(t, sub), edited+"\nThe agent's.\n")
	wantVersions(t, h, sh.Handle, "file: "+outsideDoc, "owner: "+edited, "file: "+edited+"\nThe agent's.\n")

	if out, err := h.svc.AgentFileComment(ctx, sh.Handle, "~/outside/plan.md", "The agent's.", "Here?", 0); err != nil || out.File != "" {
		t.Errorf("a thread on the doc by its path = %+v, %v; want it on the shared doc", out, err)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || read.DocPath != want.path || len(read.Threads) != 1 || len(read.Files) != 0 {
		t.Errorf("the agent reads %+v, %v; want one thread on %s", read, err, want.path)
	}
	rs, err := h.svc.OpenSessionReviews(ctx, "S1")
	if err != nil || len(rs) != 1 || ShownDoc(rs[0]) != want.path {
		t.Errorf("the session's reviews = %+v, %v; want one of %s", rs, err, want.path)
	}
	if got := h.reviewFiles(t, sh.Handle); len(got) != 1 {
		t.Errorf("the review's files = %q, want the shared doc alone", got)
	}
}

// Once the path the doc was shared at leads to another file, neither is read or written, even where the
// settings would open the other one.
func TestSharedOutsideDocThatLeadsElsewhere(t *testing.T) {
	const other = "# Other\n\nThe café opens at nine.\n"
	swapFile := func(target string) func(t *testing.T, h *harness) {
		return func(t *testing.T, h *harness) {
			if err := os.Remove(h.out("plan.md")); err != nil {
				t.Fatal(err)
			}
			symlinkTo(t, target, h.out("plan.md"))
		}
	}
	tests := []struct {
		name string
		swap func(t *testing.T, h *harness)
		// other is where the file it leads to is, from the outside folder.
		other string
	}{
		{"a file in the same folder", swapFile("other.md"), "other.md"},
		{"a file in another folder", swapFile("sub/plan.md"), "sub/plan.md"},
		{"its folder swapped for a symlink", func(t *testing.T, h *harness) {
			if err := os.Rename(h.outside, h.outside+"-moved"); err != nil {
				t.Fatal(err)
			}
			symlinkTo(t, h.outside+"-moved/sub", h.outside)
		}, "plan.md"},
	}
	for _, tt := range tests {
		setup := func(t *testing.T) (*harness, Shared, *device) {
			h := newHarness(t)
			h.outsideTree(t).OpenOutside = true
			h.writeOutside(t, "other.md", other)
			h.writeOutside(t, "sub/plan.md", other)
			sh := h.share(t, h.out("plan.md"))
			d := h.connect(t)
			d.subscribe(t, sh.Handle, nil)
			return h, sh, d
		}
		edit := func(sh Shared) *appv1.EditDocRequest {
			return editReq(sh.Handle, 1, outsideDoc, "The café opens at nine.", "The café opens at ten.")
		}
		t.Run(tt.name, func(t *testing.T) {
			h, sh, d := setup(t)
			sub := h.watch(t, sh.Handle)
			tt.swap(t, h)
			h.settle(t)
			if ev := next(t, sub); !errors.Is(ev.Err, files.ErrLeadsElsewhere) || !strings.HasPrefix(ev.Err.Error(), "~/outside/plan.md: ") {
				t.Errorf("the watch read %q, %v; want ~/outside/plan.md leading elsewhere", ev.Content, ev.Err)
			}
			res := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "plan.md")))
			if res.kind != "refusal" || res.reason != appv1.OpenFileRefusal_REASON_UNREADABLE {
				t.Errorf("the doc by its own link = %+v, want it refused", res)
			}
			ack, _ := d.command(t, "e1", "EditDoc", edit(sh))
			wantError(t, ack, appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
			if got := readFile(t, h.out(tt.other)); got != other {
				t.Errorf("the other file holds %q, want it untouched", got)
			}
			wantVersions(t, h, sh.Handle, "file: "+outsideDoc)
			if got := h.reviewFiles(t, sh.Handle); !slices.Equal(got, []string{h.out("plan.md")}) {
				t.Errorf("the review's files = %q, want the shared doc alone", got)
			}
		})
		t.Run(tt.name+", right before the write", func(t *testing.T) {
			h, sh, d := setup(t)
			// The same content, so only where the path leads can refuse it.
			for _, name := range []string{"other.md", "sub/plan.md"} {
				h.writeOutside(t, name, outsideDoc)
			}
			h.svc.writeDoc = func(root, rel string, content []byte, was [sha256.Size]byte) error {
				tt.swap(t, h)
				return files.Write(root, rel, content, was)
			}
			ack, _ := d.command(t, "e1", "EditDoc", edit(sh))
			wantError(t, ack, appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
			if got := readFile(t, h.out(tt.other)); got != outsideDoc {
				t.Errorf("the other file holds %q, want it untouched", got)
			}
		})
	}
}

func TestShownDoc(t *testing.T) {
	t.Setenv("HOME", "/owner")
	for doc, want := range map[string]string{
		"docs/spec.md":         "docs/spec.md",
		"/owner/other/plan.md": "~/other/plan.md",
		"/srv/plan.md":         "/srv/plan.md",
	} {
		if got := ShownDoc(store.Review{RootDir: "/owner/work", DocPath: doc}); got != want {
			t.Errorf("ShownDoc of %s = %s, want %s", doc, got, want)
		}
	}
}
