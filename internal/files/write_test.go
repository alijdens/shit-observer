package files

import (
	"crypto/sha256"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

const edited = "# Doc, edited"

func sum(s string) [sha256.Size]byte { return sha256.Sum256([]byte(s)) }

func entries(t *testing.T, dir string) []string {
	t.Helper()
	des, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, de := range des {
		names = append(names, de.Name())
	}
	return names
}

// noTempLeft fails the test if dir holds other entries than before.
func noTempLeft(t *testing.T, dir string, before []string) {
	t.Helper()
	if after := entries(t, dir); !slices.Equal(after, before) {
		t.Errorf("%s holds %q, want %q", dir, after, before)
	}
}

func content(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestWriteKeepsMode(t *testing.T) {
	// The temp file is created under a umask that would narrow 0o666 and 0o777.
	old := unix.Umask(0o022)
	t.Cleanup(func() { unix.Umask(old) })
	for _, mode := range []fs.FileMode{0o600, 0o644, 0o666, 0o777} {
		t.Run(mode.String(), func(t *testing.T) {
			tr := newTree(t)
			if err := os.Chmod(tr.in("docs", "spec.md"), mode); err != nil {
				t.Fatal(err)
			}
			before := entries(t, tr.in("docs"))
			if err := Write(tr.root, "docs/spec.md", []byte(edited), sum("# Spec")); err != nil {
				t.Fatalf("Write = %v", err)
			}
			if got := content(t, tr.in("docs", "spec.md")); got != edited {
				t.Errorf("file = %q, want %q", got, edited)
			}
			info, err := os.Lstat(tr.in("docs", "spec.md"))
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode() != mode {
				t.Errorf("mode = %v, want %v", info.Mode(), mode)
			}
			noTempLeft(t, tr.in("docs"), before)
		})
	}
}

func TestWriteRefuses(t *testing.T) {
	tests := []struct {
		name    string
		setup   func(t *testing.T, tr tree)
		root    func(tr tree) string
		path    string
		was     string
		content string
		want    error
	}{
		{
			// The link leads to a file with the content the caller read, so only the link is refused.
			name:  "a link",
			setup: func(t *testing.T, tr tree) { symlink(t, "docs/spec.md", tr.in("link.md")) },
			path:  "link.md", was: "# Spec",
			want: ErrNotRegular,
		},
		{
			name: "a fifo",
			setup: func(t *testing.T, tr tree) {
				if err := syscall.Mkfifo(tr.in("fifo.md"), 0o644); err != nil {
					t.Fatal(err)
				}
			},
			path: "fifo.md", was: "",
			want: ErrNotRegular,
		},
		{
			name:  "a directory",
			setup: func(t *testing.T, tr tree) { tr.mkdir(t, tr.in("dir.md")) },
			path:  "dir.md", was: "",
			want: ErrNotRegular,
		},
		{name: "a path climbing out of the root", path: "../outside/secret.md", was: secret, want: ErrOutsideRoot},
		{name: "an absolute path", path: "/doc.md", was: "# Doc", want: ErrOutsideRoot},
		{
			// os.Root refuses to leave the root, which the real path the caller names never does.
			name:  "a directory linked outside the root",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  "out/secret.md", was: secret,
			want: ErrChanged,
		},
		{
			name:  "not markdown",
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("notes.txt"), "notes") },
			path:  "notes.txt", was: "notes",
			want: ErrNotMarkdown,
		},
		{name: "a missing file", path: "gone.md", was: "", want: ErrMissing},
		{name: "a file changed since the caller read it", path: "doc.md", was: "# Doc, as the caller read it", want: ErrChanged},
		{name: "content over the size limit", path: "doc.md", was: "# Doc", content: strings.Repeat("a", MaxSize+1), want: ErrTooLarge},
		{name: "a relative root", root: func(tree) string { return "root" }, path: "doc.md", was: "# Doc", want: ErrUnreadable},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			if tt.setup != nil {
				tt.setup(t, tr)
			}
			root := tr.root
			if tt.root != nil {
				root = tt.root(tr)
			}
			written := edited
			if tt.content != "" {
				written = tt.content
			}
			before, outside := entries(t, tr.root), entries(t, tr.outside)
			if err := Write(root, tt.path, []byte(written), sum(tt.was)); !errors.Is(err, tt.want) {
				t.Fatalf("Write = %v, want %v", err, tt.want)
			}
			noTempLeft(t, tr.root, before)
			noTempLeft(t, tr.outside, outside)
			for path, want := range map[string]string{
				tr.in("doc.md"):                        "# Doc",
				tr.in("docs", "spec.md"):               "# Spec",
				filepath.Join(tr.outside, "secret.md"): secret,
			} {
				if got := content(t, path); got != want {
					t.Errorf("%s = %q, want %q", path, got, want)
				}
			}
		})
	}
}

func TestWriteRefusesUnwritableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes any directory")
	}
	tr := newTree(t)
	if err := os.Chmod(tr.root, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(tr.root, 0o755) })
	before := entries(t, tr.root)
	if err := Write(tr.root, "doc.md", []byte(edited), sum("# Doc")); !errors.Is(err, ErrUnwritable) {
		t.Fatalf("Write = %v, want ErrUnwritable", err)
	}
	noTempLeft(t, tr.root, before)
	if got := content(t, tr.in("doc.md")); got != "# Doc" {
		t.Errorf("doc = %q, want it untouched", got)
	}
}

// TestWriteSwapBeforeRename changes the file once the temp file is written, before the last check.
func TestWriteSwapBeforeRename(t *testing.T) {
	tests := []struct {
		name  string
		swap  func(t *testing.T, tr tree)
		want  error
		check func(t *testing.T, tr tree)
	}{
		{
			// The link leads to a file with the content the caller read, so only the link is refused.
			name: "file for a link",
			swap: func(t *testing.T, tr tree) {
				tr.write(t, tr.in("same.md"), "# Doc")
				rename(t, tr.in("doc.md"), tr.in("moved.md"))
				symlink(t, "same.md", tr.in("doc.md"))
			},
			want: ErrNotRegular,
			check: func(t *testing.T, tr tree) {
				if target, err := os.Readlink(tr.in("doc.md")); err != nil || target != "same.md" {
					t.Errorf("doc.md = link to %q, %v; want the link left", target, err)
				}
				if got := content(t, tr.in("same.md")); got != "# Doc" {
					t.Errorf("link target = %q, want it untouched", got)
				}
			},
		},
		{
			name: "file written in place",
			swap: func(t *testing.T, tr tree) { tr.write(t, tr.in("doc.md"), "# Doc, by the agent") },
			want: ErrChanged,
			check: func(t *testing.T, tr tree) {
				if got := content(t, tr.in("doc.md")); got != "# Doc, by the agent" {
					t.Errorf("doc = %q, want the agent's", got)
				}
			},
		},
		{
			name: "file replaced",
			swap: func(t *testing.T, tr tree) {
				tr.write(t, tr.in("new.md"), "# Doc, by the agent")
				rename(t, tr.in("new.md"), tr.in("doc.md"))
			},
			want: ErrChanged,
			check: func(t *testing.T, tr tree) {
				if got := content(t, tr.in("doc.md")); got != "# Doc, by the agent" {
					t.Errorf("doc = %q, want the agent's", got)
				}
			},
		},
		{
			name:  "file grown over the size limit",
			swap:  func(t *testing.T, tr tree) { tr.write(t, tr.in("doc.md"), strings.Repeat("a", MaxSize+1)) },
			want:  ErrChanged,
			check: func(t *testing.T, tr tree) {},
		},
		{
			name: "file removed",
			swap: func(t *testing.T, tr tree) {
				if err := os.Remove(tr.in("doc.md")); err != nil {
					t.Fatal(err)
				}
			},
			want: ErrMissing,
			check: func(t *testing.T, tr tree) {
				if _, err := os.Lstat(tr.in("doc.md")); !errors.Is(err, fs.ErrNotExist) {
					t.Errorf("doc.md: %v, want it still removed", err)
				}
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			var before []string
			swapAt(t, "written", func() {
				tt.swap(t, tr)
				before = slices.DeleteFunc(entries(t, tr.root), func(name string) bool { return strings.HasSuffix(name, ".tmp") })
			})
			if err := Write(tr.root, "doc.md", []byte(edited), sum("# Doc")); !errors.Is(err, tt.want) {
				t.Fatalf("Write = %v, want %v", err, tt.want)
			}
			if before == nil {
				t.Fatal("Write never reached the point the file is swapped at")
			}
			noTempLeft(t, tr.root, before)
			tt.check(t, tr)
		})
	}
}

func TestWriteTakesModeChangedBeforeRename(t *testing.T) {
	tr := newTree(t)
	swapAt(t, "written", func() {
		if err := os.Chmod(tr.in("doc.md"), 0o600); err != nil {
			t.Fatal(err)
		}
	})
	if err := Write(tr.root, "doc.md", []byte(edited), sum("# Doc")); err != nil {
		t.Fatalf("Write = %v", err)
	}
	info, err := os.Lstat(tr.in("doc.md"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode() != 0o600 || content(t, tr.in("doc.md")) != edited {
		t.Errorf("doc = %v, %q; want 0o600 and the edit", info.Mode(), content(t, tr.in("doc.md")))
	}
}
