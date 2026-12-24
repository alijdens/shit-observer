package files

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/config"
)

func opens(r Reason, path, base string) Decision {
	return Decision{Opens: true, Reason: r, Path: path, Base: base}
}

func asks(r Reason, path, base string) Decision {
	return Decision{Reason: r, Path: path, Base: base}
}

func asksFor(pattern, path, base string) Decision {
	return Decision{Reason: MatchesAsk, Pattern: pattern, Path: path, Base: base}
}

func (tr tree) out(parts ...string) string {
	return filepath.Join(append([]string{tr.outside}, parts...)...)
}

// parent is the directory holding root and outside.
func (tr tree) parent() string {
	return filepath.Dir(tr.root)
}

func TestDecide(t *testing.T) {
	tests := []struct {
		name    string
		rules   func(r *config.Files, tr tree)
		setup   func(t *testing.T, tr tree)
		workdir func(tr tree) string
		path    func(tr tree) string
		want    func(tr tree) Decision
		wantErr error
		// asNonRoot skips the case for root, who searches any directory.
		asNonRoot bool
	}{
		{
			name: "project file",
			path: func(tree) string { return "docs/spec.md" },
			want: func(tr tree) Decision { return opens(MatchesOpen, tr.in("docs", "spec.md"), tr.root) },
		},
		{
			name: "missing file in the project",
			path: func(tree) string { return "nope.go" },
			want: func(tr tree) Decision { return opens(MatchesOpen, tr.in("nope.go"), tr.root) },
		},
		{
			name: "path through a file",
			path: func(tree) string { return "doc.md/x.md" },
			want: func(tr tree) Decision { return opens(MatchesOpen, tr.in("doc.md", "x.md"), tr.root) },
		},
		{
			name: "agent instructions",
			path: func(tree) string { return "AGENTS.md" },
			want: func(tr tree) Decision { return asksFor("AGENTS.md", tr.in("AGENTS.md"), tr.root) },
		},
		{
			name: "agent instructions in another case",
			path: func(tree) string { return "docs/claude.MD" },
			want: func(tr tree) Decision { return asksFor("CLAUDE.md", tr.in("docs", "claude.MD"), tr.root) },
		},
		{
			name: "dot file",
			path: func(tree) string { return ".env" },
			want: func(tr tree) Decision { return asksFor(".*", tr.in(".env"), tr.root) },
		},
		{
			name: "file in a dot folder",
			path: func(tree) string { return ".claude/plan.md" },
			want: func(tr tree) Decision { return asksFor(".*", tr.in(".claude", "plan.md"), tr.root) },
		},
		{
			name:  "folder matching ask in another case",
			rules: func(r *config.Files, _ tree) { r.Ask = []string{"Secrets"} },
			path:  func(tree) string { return "SECRETS/a.md" },
			want:  func(tr tree) Decision { return asksFor("Secrets", tr.in("SECRETS", "a.md"), tr.root) },
		},
		{
			name:  "name matching open in another case",
			rules: func(r *config.Files, _ tree) { r.Open = []string{"*.MD"} },
			path:  func(tree) string { return "docs/spec.md" },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.in("docs", "spec.md"), tr.root) },
		},
		{
			name:  "not in open",
			rules: func(r *config.Files, _ tree) { r.Open = []string{"*.md"} },
			path:  func(tree) string { return "main.go" },
			want: func(tr tree) Decision {
				return Decision{Reason: NotInOpen, Ext: ".go", Path: tr.in("main.go"), Base: tr.root}
			},
		},
		{
			name:  "not in open, with no extension",
			rules: func(r *config.Files, _ tree) { r.Open = []string{"*.md"} },
			path:  func(tree) string { return "Makefile" },
			want:  func(tr tree) Decision { return asks(NotInOpen, tr.in("Makefile"), tr.root) },
		},
		{
			name: "the working directory itself",
			path: func(tree) string { return "." },
			want: func(tr tree) Decision { return opens(MatchesOpen, tr.root, tr.root) },
		},
		{
			name: "outside",
			path: func(tr tree) string { return tr.out("secret.md") },
			want: func(tr tree) Decision { return asks(Outside, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "sibling folder named like the project",
			rules: func(r *config.Files, _ tree) { r.Ask = nil },
			path:  func(tree) string { return "../rootx/a.md" },
			want: func(tr tree) Decision {
				return asks(Outside, filepath.Join(tr.parent(), "rootx", "a.md"), filepath.Join(tr.parent(), "rootx"))
			},
		},
		{
			name:  "outside with open_outside",
			rules: func(r *config.Files, _ tree) { r.OpenOutside = true },
			path:  func(tr tree) string { return tr.out("secret.md") },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "dot folder outside with open_outside",
			rules: func(r *config.Files, _ tree) { r.OpenOutside = true },
			path:  func(tr tree) string { return tr.out(".ssh", "config") },
			want:  func(tr tree) Decision { return asksFor(".*", tr.out(".ssh", "config"), tr.out(".ssh")) },
		},
		{
			name: "symlink in the project to a dot folder outside",
			setup: func(t *testing.T, tr tree) {
				tr.write(t, tr.out(".ssh", "config"), "Host *")
				symlink(t, tr.out(".ssh", "config"), tr.in("config"))
			},
			path: func(tree) string { return "config" },
			want: func(tr tree) Decision { return asksFor(".*", tr.out(".ssh", "config"), tr.out(".ssh")) },
		},
		{
			name:  "symlink in the project to a file outside",
			setup: func(t *testing.T, tr tree) { symlink(t, "../outside/secret.md", tr.in("link.md")) },
			path:  func(tree) string { return "link.md" },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "symlink outside to a project file",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.in("doc.md"), tr.out("in.md")) },
			path:  func(tr tree) string { return tr.out("in.md") },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.in("doc.md"), tr.root) },
		},
		{
			name:  "symlinked folder in the project to a dot folder in it",
			setup: func(t *testing.T, tr tree) { tr.mkdir(t, tr.in(".claude")); symlink(t, ".claude", tr.in("alias")) },
			path:  func(tree) string { return "alias/plan.md" },
			want:  func(tr tree) Decision { return asksFor(".*", tr.in(".claude", "plan.md"), tr.root) },
		},
		{
			name: "dot-dot staying inside",
			path: func(tree) string { return "docs/../doc.md" },
			want: func(tr tree) Decision { return opens(MatchesOpen, tr.in("doc.md"), tr.root) },
		},
		{
			name: "dot-dot leaving",
			path: func(tree) string { return "docs/../../outside/secret.md" },
			want: func(tr tree) Decision { return asks(Outside, tr.out("secret.md"), tr.outside) },
		},
		{
			name: "dot-dot after a symlinked folder leads from its target",
			setup: func(t *testing.T, tr tree) {
				tr.mkdir(t, tr.out("sub"))
				symlink(t, tr.out("sub"), tr.in("sub"))
			},
			path: func(tree) string { return "sub/../secret.md" },
			want: func(tr tree) Decision { return asks(Outside, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "missing file under a symlinked folder",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  func(tree) string { return "out/new.md" },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("new.md"), tr.outside) },
		},
		{
			name:  "missing folder under a symlinked folder",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  func(tree) string { return "out/new/a.md" },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("new", "a.md"), tr.out("new")) },
		},
		{
			name:  "dangling symlink leading outside",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.out("gone", "a.md"), tr.in("gone.md")) },
			path:  func(tree) string { return "gone.md" },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("gone", "a.md"), tr.out("gone")) },
		},
		{
			name:  "dot-dot after a missing name back through a symlink",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  func(tree) string { return "nope/../out/secret.md" },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "allowed file outside",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.out("secret.md")} },
			path:  func(tr tree) string { return tr.out("secret.md") },
			want:  func(tr tree) Decision { return opens(AllowedFile, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "allowed dot file in the project",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.in(".env")} },
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in(".env"), "KEY=1") },
			path:  func(tree) string { return ".env" },
			want:  func(tr tree) Decision { return opens(AllowedFile, tr.in(".env"), tr.root) },
		},
		{
			name:  "allowed file listed through a symlink",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.out("alias.md")} },
			setup: func(t *testing.T, tr tree) { symlink(t, "secret.md", tr.out("alias.md")) },
			path:  func(tr tree) string { return tr.out("secret.md") },
			want:  func(tr tree) Decision { return opens(AllowedFile, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "symlink in the project to an allowed file",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.out("secret.md")} },
			setup: func(t *testing.T, tr tree) { symlink(t, tr.out("secret.md"), tr.in("link.md")) },
			path:  func(tree) string { return "link.md" },
			want:  func(tr tree) Decision { return opens(AllowedFile, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "missing allowed file",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.out("gone.md")} },
			path:  func(tr tree) string { return tr.out("gone.md") },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("gone.md"), tr.outside) },
		},
		{
			name:  "allowed folder",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.outside} },
			path:  func(tr tree) string { return tr.out("secret.md") },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "allowed folder listed through a symlink",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.in("out")} },
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  func(tr tree) string { return tr.out("secret.md") },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.out("secret.md"), tr.outside) },
		},
		{
			name:  "dot file in an allowed folder",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.outside} },
			path:  func(tr tree) string { return tr.out(".env") },
			want:  func(tr tree) Decision { return asksFor(".*", tr.out(".env"), tr.outside) },
		},
		{
			name:  "agent instructions in an allowed folder",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.outside} },
			path:  func(tr tree) string { return tr.out("sub", "AGENTS.md") },
			want:  func(tr tree) Decision { return asksFor("AGENTS.md", tr.out("sub", "AGENTS.md"), tr.outside) },
		},
		{
			name:  "missing allowed folder",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.out("gone")} },
			path:  func(tr tree) string { return tr.out("gone", "a.md") },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("gone", "a.md"), tr.out("gone")) },
		},
		{
			name:  "allowed dot folder in the project is the deepest base",
			rules: func(r *config.Files, tr tree) { r.Allow = []string{tr.in(".notes")} },
			setup: func(t *testing.T, tr tree) { tr.mkdir(t, tr.in(".notes")) },
			path:  func(tree) string { return ".notes/a.md" },
			want:  func(tr tree) Decision { return opens(MatchesOpen, tr.in(".notes", "a.md"), tr.in(".notes")) },
		},
		{
			name:    "project in a dot folder of an allowed folder is the deepest base",
			rules:   func(r *config.Files, tr tree) { r.Allow = []string{tr.parent()} },
			setup:   func(t *testing.T, tr tree) { tr.mkdir(t, filepath.Join(tr.parent(), ".claude", "worktrees", "p")) },
			workdir: func(tr tree) string { return filepath.Join(tr.parent(), ".claude", "worktrees", "p") },
			path:    func(tree) string { return "main.go" },
			want: func(tr tree) Decision {
				p := filepath.Join(tr.parent(), ".claude", "worktrees", "p")
				return opens(MatchesOpen, filepath.Join(p, "main.go"), p)
			},
		},
		{
			name:    "project in a dot folder",
			setup:   func(t *testing.T, tr tree) { tr.mkdir(t, tr.in(".claude", "worktrees", "p")) },
			workdir: func(tr tree) string { return tr.in(".claude", "worktrees", "p") },
			path:    func(tree) string { return "docs/plan.md" },
			want: func(tr tree) Decision {
				return opens(MatchesOpen, tr.in(".claude", "worktrees", "p", "docs", "plan.md"), tr.in(".claude", "worktrees", "p"))
			},
		},
		{
			name:    "working directory given through a symlink",
			setup:   func(t *testing.T, tr tree) { symlink(t, tr.root, filepath.Join(tr.parent(), "rootlink")) },
			workdir: func(tr tree) string { return filepath.Join(tr.parent(), "rootlink") },
			path:    func(tr tree) string { return tr.in("doc.md") },
			want:    func(tr tree) Decision { return opens(MatchesOpen, tr.in("doc.md"), tr.root) },
		},
		{
			name:    "symlink loop that would open",
			setup:   func(t *testing.T, tr tree) { symlink(t, "loop.md", tr.in("loop.md")) },
			path:    func(tree) string { return "loop.md" },
			want:    func(tr tree) Decision { return opens(MatchesOpen, tr.in("loop.md"), tr.root) },
			wantErr: ErrUnresolvable,
		},
		{
			name:  "symlink loop that asks",
			setup: func(t *testing.T, tr tree) { symlink(t, ".loop", tr.in(".loop")) },
			path:  func(tree) string { return ".loop" },
			want:  func(tr tree) Decision { return asksFor(".*", tr.in(".loop"), tr.root) },
		},
		{
			name:  "symlink loop outside",
			setup: func(t *testing.T, tr tree) { symlink(t, "loop.md", tr.out("loop.md")) },
			path:  func(tr tree) string { return tr.out("loop.md") },
			want:  func(tr tree) Decision { return asks(Outside, tr.out("loop.md"), tr.outside) },
		},
		{
			name:      "unsearchable folder that would open",
			setup:     func(t *testing.T, tr tree) { lock(t, tr.in("locked")) },
			path:      func(tree) string { return "locked/a.md" },
			want:      func(tr tree) Decision { return opens(MatchesOpen, tr.in("locked", "a.md"), tr.root) },
			wantErr:   ErrUnresolvable,
			asNonRoot: true,
		},
		{
			name:      "unsearchable folder outside",
			setup:     func(t *testing.T, tr tree) { lock(t, tr.out("locked")) },
			path:      func(tr tree) string { return tr.out("locked", "a.md") },
			want:      func(tr tree) Decision { return asks(Outside, tr.out("locked", "a.md"), tr.out("locked")) },
			asNonRoot: true,
		},
	}
	// Outside every base, ask sees the whole real path, so a dot folder above the temp dir would ask
	// before the rule a case is about.
	if tmp, err := filepath.EvalSymlinks(t.TempDir()); err == nil && strings.Contains(tmp, "/.") {
		t.Skipf("the temp dir %s is under a dot folder: set TMPDIR to one that isn't", tmp)
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.asNonRoot && os.Geteuid() == 0 {
				t.Skip("root searches any directory")
			}
			tr := newTree(t)
			c, err := config.Default()
			if err != nil {
				t.Fatal(err)
			}
			rules := c.Files
			if tt.rules != nil {
				tt.rules(&rules, tr)
			}
			if tt.setup != nil {
				tt.setup(t, tr)
			}
			workdir := tr.root
			if tt.workdir != nil {
				workdir = tt.workdir(tr)
			}
			got := decideWithin(t, rules, workdir, tt.path(tr))
			gotErr := got.Err
			got.Err = nil
			if want := tt.want(tr); got != want {
				t.Errorf("Decide =\n  %+v\nwant\n  %+v", got, want)
			}
			if !errors.Is(gotErr, tt.wantErr) {
				t.Errorf("Decide's Err = %v, want %v", gotErr, tt.wantErr)
			}
		})
	}
}

// decideWithin fails the test if Decide doesn't return, as it wouldn't following a symlink loop.
func decideWithin(t *testing.T, rules config.Files, workdir, name string) Decision {
	t.Helper()
	done := make(chan Decision, 1)
	go func() { done <- Decide(rules, workdir, name) }()
	select {
	case d := <-done:
		return d
	case <-time.After(waitTimeout):
		t.Fatalf("Decide(%q) didn't return", name)
		return Decision{}
	}
}

// lock makes a folder that can't be searched.
func lock(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o755) })
}
