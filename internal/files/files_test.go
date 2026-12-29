package files

import (
	"bytes"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

const secret = "secret outside the root"

// tree is a review root and a directory outside it, both real paths.
type tree struct {
	root, outside string
}

func newTree(t *testing.T) tree {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tr := tree{root: filepath.Join(base, "root"), outside: filepath.Join(base, "outside")}
	tr.mkdir(t, tr.root)
	tr.mkdir(t, tr.outside)
	tr.write(t, filepath.Join(tr.outside, "secret.md"), secret)
	tr.write(t, filepath.Join(tr.root, "doc.md"), "# Doc")
	tr.write(t, filepath.Join(tr.root, "docs", "spec.md"), "# Spec")
	return tr
}

func (tree) mkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

func (tr tree) write(t *testing.T, path, content string) {
	t.Helper()
	tr.mkdir(t, filepath.Dir(path))
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func (tr tree) in(parts ...string) string {
	return filepath.Join(append([]string{tr.root}, parts...)...)
}

func TestReadServes(t *testing.T) {
	tests := []struct {
		name     string
		setup    func(t *testing.T, tr tree)
		path     func(tr tree) string
		wantPath string
		want     string
	}{
		{name: "relative path", path: func(tree) string { return "docs/spec.md" }, wantPath: "docs/spec.md", want: "# Spec"},
		{name: "absolute path inside the root", path: func(tr tree) string { return tr.in("docs", "spec.md") }, wantPath: "docs/spec.md", want: "# Spec"},
		{name: "dot-dot staying inside", path: func(tree) string { return "docs/../doc.md" }, wantPath: "doc.md", want: "# Doc"},
		{
			name:     "symlink to a file inside the root",
			setup:    func(t *testing.T, tr tree) { symlink(t, "docs/spec.md", tr.in("link.md")) },
			path:     func(tree) string { return "link.md" },
			wantPath: "docs/spec.md", want: "# Spec",
		},
		{
			name:     "symlinked directory inside the root",
			setup:    func(t *testing.T, tr tree) { symlink(t, "docs", tr.in("alias")) },
			path:     func(tree) string { return "alias/spec.md" },
			wantPath: "docs/spec.md", want: "# Spec",
		},
		{
			name:     "non-md name linking to a markdown file",
			setup:    func(t *testing.T, tr tree) { symlink(t, "doc.md", tr.in("README")) },
			path:     func(tree) string { return "README" },
			wantPath: "doc.md", want: "# Doc",
		},
		{
			name:     "upper-case extension",
			setup:    func(t *testing.T, tr tree) { tr.write(t, tr.in("UP.MD"), "up") },
			path:     func(tree) string { return "UP.MD" },
			wantPath: "UP.MD", want: "up",
		},
		{
			name:     "mixed-case extension",
			setup:    func(t *testing.T, tr tree) { tr.write(t, tr.in("mixed.mD"), "mixed") },
			path:     func(tree) string { return "mixed.mD" },
			wantPath: "mixed.mD", want: "mixed",
		},
		{
			name:     "exactly the size limit",
			setup:    func(t *testing.T, tr tree) { tr.write(t, tr.in("big.md"), strings.Repeat("a", MaxSize)) },
			path:     func(tree) string { return "big.md" },
			wantPath: "big.md", want: strings.Repeat("a", MaxSize),
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			if tt.setup != nil {
				tt.setup(t, tr)
			}
			doc, err := Read(tr.root, tt.path(tr))
			if err != nil {
				t.Fatalf("Read = %v, want the file", err)
			}
			if doc.Path != tt.wantPath || string(doc.Content) != tt.want {
				t.Errorf("Read = %q %q, want %q %q", doc.Path, doc.Content, tt.wantPath, tt.want)
			}
		})
	}
}

func TestReadRefuses(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, tr tree)
		path  func(tr tree) string
		want  error
	}{
		{name: "dot-dot escape", path: func(tree) string { return "../outside/secret.md" }, want: ErrOutsideRoot},
		{name: "dot-dot escape through a subdirectory", path: func(tree) string { return "docs/../../outside/secret.md" }, want: ErrOutsideRoot},
		{name: "absolute path outside the root", path: func(tr tree) string { return filepath.Join(tr.outside, "secret.md") }, want: ErrOutsideRoot},
		{name: "absolute system path", path: func(tree) string { return "/etc/passwd" }, want: ErrOutsideRoot},
		{name: "the root itself", path: func(tree) string { return "." }, want: ErrNotMarkdown},
		{
			name:  "symlink to a file outside",
			setup: func(t *testing.T, tr tree) { symlink(t, filepath.Join(tr.outside, "secret.md"), tr.in("link.md")) },
			path:  func(tree) string { return "link.md" },
			want:  ErrOutsideRoot,
		},
		{
			name:  "relative symlink to a file outside",
			setup: func(t *testing.T, tr tree) { symlink(t, "../outside/secret.md", tr.in("link.md")) },
			path:  func(tree) string { return "link.md" },
			want:  ErrOutsideRoot,
		},
		{
			name:  "symlink to a directory outside",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("out")) },
			path:  func(tree) string { return "out/secret.md" },
			want:  ErrOutsideRoot,
		},
		{
			name: "symlink chain leaving through an inner link",
			setup: func(t *testing.T, tr tree) {
				symlink(t, tr.outside, tr.in("out"))
				symlink(t, "out/secret.md", tr.in("chain.md"))
			},
			path: func(tree) string { return "chain.md" },
			want: ErrOutsideRoot,
		},
		{
			name:  "symlink to a special file outside",
			setup: func(t *testing.T, tr tree) { symlink(t, "/dev/null", tr.in("null.md")) },
			path:  func(tree) string { return "null.md" },
			want:  ErrOutsideRoot,
		},
		{
			name:  "non-md file",
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("notes.txt"), "notes") },
			path:  func(tree) string { return "notes.txt" },
			want:  ErrNotMarkdown,
		},
		{
			name:  "md name linking to a non-md file",
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in(".env"), "KEY=1"); symlink(t, ".env", tr.in("env.md")) },
			path:  func(tree) string { return "env.md" },
			want:  ErrNotMarkdown,
		},
		{name: "md directory", setup: func(t *testing.T, tr tree) { tr.mkdir(t, tr.in("dir.md")) }, path: func(tree) string { return "dir.md" }, want: ErrNotRegular},
		{
			name: "fifo",
			setup: func(t *testing.T, tr tree) {
				if err := syscall.Mkfifo(tr.in("pipe.md"), 0o644); err != nil {
					t.Fatal(err)
				}
			},
			path: func(tree) string { return "pipe.md" },
			want: ErrNotRegular,
		},
		{
			name: "unix socket",
			setup: func(t *testing.T, tr tree) {
				// Socket paths are short; a relative one avoids the temp directory's length.
				t.Chdir(tr.root)
				ln, err := net.Listen("unix", "sock.md")
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { ln.Close() })
			},
			path: func(tree) string { return "sock.md" },
			want: ErrNotRegular,
		},
		{
			name:  "over the size limit",
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("big.md"), strings.Repeat("a", MaxSize+1)) },
			path:  func(tree) string { return "big.md" },
			want:  ErrTooLarge,
		},
		{name: "missing file", path: func(tree) string { return "nope.md" }, want: ErrMissing},
		{name: "path through a file", path: func(tree) string { return "doc.md/x.md" }, want: ErrMissing},
		{
			name:  "dangling symlink",
			setup: func(t *testing.T, tr tree) { symlink(t, "gone.md", tr.in("dangling.md")) },
			path:  func(tree) string { return "dangling.md" },
			want:  ErrMissing,
		},
		{
			name:  "symlink loop",
			setup: func(t *testing.T, tr tree) { symlink(t, "loop.md", tr.in("loop.md")) },
			path:  func(tree) string { return "loop.md" },
			want:  ErrUnresolvable,
		},
	}
	for _, ext := range []string{".md.txt", ".mdx", ".m", ".markdown", ".md ", ".md.", ".ｍｄ", ".mԁ", ""} {
		name := "doc" + ext
		tests = append(tests, struct {
			name  string
			setup func(t *testing.T, tr tree)
			path  func(tr tree) string
			want  error
		}{
			name:  "extension " + ext,
			setup: func(t *testing.T, tr tree) { tr.write(t, tr.in(name), "# Doc") },
			path:  func(tree) string { return name },
			want:  ErrNotMarkdown,
		})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			if tt.setup != nil {
				tt.setup(t, tr)
			}
			doc, err := readWithin(t, tr.root, tt.path(tr))
			if !errors.Is(err, tt.want) {
				t.Fatalf("Read = %q %q, %v; want %v", doc.Path, doc.Content, err, tt.want)
			}
			if doc.Content != nil {
				t.Errorf("Read returned content %q with its refusal", doc.Content)
			}
		})
	}
}

// readWithin fails the test if Read blocks, as it would opening a FIFO.
func readWithin(t *testing.T, root, name string) (Doc, error) {
	t.Helper()
	type result struct {
		doc Doc
		err error
	}
	done := make(chan result, 1)
	go func() {
		doc, err := Read(root, name)
		done <- result{doc, err}
	}()
	select {
	case r := <-done:
		return r.doc, r.err
	case <-time.After(waitTimeout):
		t.Fatal("Read blocked")
		return Doc{}, nil
	}
}

func rename(t *testing.T, from, to string) {
	t.Helper()
	if err := os.Rename(from, to); err != nil {
		t.Fatal(err)
	}
}

func TestReadRefusesWhenRootIsNoLongerReal(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, tr tree)
	}{
		{
			name: "root is a symlink",
			setup: func(t *testing.T, tr tree) {
				tr.write(t, filepath.Join(tr.outside, "doc.md"), secret)
				rename(t, tr.root, tr.root+"-moved")
				symlink(t, tr.outside, tr.root)
			},
		},
		{
			// Lstat on root follows a symlink above it, so only resolving the whole path sees it.
			name: "a directory above root is a symlink",
			setup: func(t *testing.T, tr tree) {
				base := filepath.Dir(tr.root)
				rename(t, base, base+"-moved")
				symlink(t, base+"-moved", base)
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			tt.setup(t, tr)
			if doc, err := Read(tr.root, "doc.md"); !errors.Is(err, ErrOutsideRoot) {
				t.Fatalf("Read = %q, %v; want ErrOutsideRoot", doc.Content, err)
			}
		})
	}
}

// swapAt runs swap when Read reaches the point at.
func swapAt(t *testing.T, at string, swap func()) {
	testHook = func(point string) {
		if point == at {
			swap()
		}
	}
	t.Cleanup(func() { testHook = nil })
}

// putBack replaces the symlink at path with the directory moved away to moved.
func putBack(t *testing.T, path, moved string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	rename(t, moved, path)
}

// TestReadRootSwappedWhileOpening swaps the root, or a directory above it, around the time it is opened.
func TestReadRootSwappedWhileOpening(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, tr tree)
	}{
		{
			name: "root for a symlink outside, once opened",
			setup: func(t *testing.T, tr tree) {
				swapAt(t, "opened root", func() {
					rename(t, tr.root, tr.root+"-moved")
					symlink(t, tr.outside, tr.root)
				})
			},
		},
		{
			// os.OpenRoot followed the symlink outside, and the real root is back by the time it's verified.
			name: "symlink outside for root, once opened",
			setup: func(t *testing.T, tr tree) {
				rename(t, tr.root, tr.root+"-moved")
				symlink(t, tr.outside, tr.root)
				swapAt(t, "opened root", func() { putBack(t, tr.root, tr.root+"-moved") })
			},
		},
		{
			// The directory above root leads to another tree while root is opened and verified, and is
			// back before the checks.
			name: "symlink for the directory above root, once verified",
			setup: func(t *testing.T, tr tree) {
				base := filepath.Dir(tr.root)
				tr.write(t, filepath.Join(base+"-other", "root", "doc.md"), secret)
				rename(t, base, base+"-moved")
				symlink(t, base+"-other", base)
				swapAt(t, "verified root", func() { putBack(t, base, base+"-moved") })
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			tr.write(t, filepath.Join(tr.outside, "doc.md"), secret)
			tt.setup(t, tr)
			if doc, err := Read(tr.root, "doc.md"); !errors.Is(err, ErrOutsideRoot) {
				t.Fatalf("Read = %q, %v; want ErrOutsideRoot", doc.Content, err)
			}
		})
	}
}

func TestReadRefusesFileGrownAfterStat(t *testing.T) {
	tr := newTree(t)
	swapAt(t, "stat", func() { tr.write(t, tr.in("doc.md"), strings.Repeat("a", MaxSize+1)) })
	if doc, err := Read(tr.root, "doc.md"); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("Read = %d bytes, %v; want ErrTooLarge", len(doc.Content), err)
	}
}

func TestReadServesUnderSearchOnlyDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads any directory")
	}
	tr := newTree(t)
	base := filepath.Dir(tr.root)
	if err := os.Chmod(base, 0o311); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(base, 0o755) })
	if doc, err := Read(tr.root, "doc.md"); err != nil || string(doc.Content) != "# Doc" {
		t.Fatalf("Read = %q, %v; want the doc", doc.Content, err)
	}
}

func TestReadRefusesRelativeRoot(t *testing.T) {
	if _, err := Read("root", "doc.md"); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("Read = %v, want ErrUnreadable", err)
	}
}

func TestReadRefusesUnreadableFile(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads any file")
	}
	tr := newTree(t)
	if err := os.Chmod(tr.in("doc.md"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(tr.root, "doc.md"); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("Read = %v, want ErrUnreadable", err)
	}
}

// TestReadSwapBetweenCheckAndRead swaps the checked file, a directory on its path or the root, right
// after the checks pass.
func TestReadSwapBetweenCheckAndRead(t *testing.T) {
	replace := func(t *testing.T, path string, with func(path string) error) {
		t.Helper()
		if err := os.RemoveAll(path); err != nil {
			t.Fatal(err)
		}
		if err := with(path); err != nil {
			t.Fatal(err)
		}
	}
	tests := []struct {
		name string
		path string
		swap func(t *testing.T, tr tree)
		want error
	}{
		{
			name: "file for an absolute symlink outside",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				replace(t, tr.in("doc.md"), func(p string) error { return os.Symlink(filepath.Join(tr.outside, "secret.md"), p) })
			},
			want: ErrChanged,
		},
		{
			name: "file for a relative symlink outside",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				replace(t, tr.in("doc.md"), func(p string) error { return os.Symlink("../outside/secret.md", p) })
			},
			want: ErrChanged,
		},
		{
			name: "file for a symlink to a non-md file inside",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				tr.write(t, tr.in("notes.txt"), secret)
				replace(t, tr.in("doc.md"), func(p string) error { return os.Symlink("notes.txt", p) })
			},
			want: ErrChanged,
		},
		{
			name: "directory for a symlink outside",
			path: "docs/spec.md",
			swap: func(t *testing.T, tr tree) {
				tr.write(t, filepath.Join(tr.outside, "spec.md"), secret)
				replace(t, tr.in("docs"), func(p string) error { return os.Symlink(tr.outside, p) })
			},
			want: ErrChanged,
		},
		{
			// The read goes through the root opened before the swap.
			name: "root for a symlink outside",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				tr.write(t, filepath.Join(tr.outside, "doc.md"), secret)
				rename(t, tr.root, tr.root+"-moved")
				symlink(t, tr.outside, tr.root)
			},
			want: nil,
		},
		{
			name: "file for a fifo",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				replace(t, tr.in("doc.md"), func(p string) error { return syscall.Mkfifo(p, 0o644) })
			},
			want: ErrNotRegular,
		},
		{
			name: "directory for a fifo",
			path: "docs/spec.md",
			swap: func(t *testing.T, tr tree) {
				replace(t, tr.in("docs"), func(p string) error { return syscall.Mkfifo(p, 0o644) })
			},
			want: ErrChanged,
		},
		{
			name: "file grown over the limit",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) { tr.write(t, tr.in("doc.md"), strings.Repeat("a", MaxSize+1)) },
			want: ErrTooLarge,
		},
		{
			name: "file removed",
			path: "doc.md",
			swap: func(t *testing.T, tr tree) {
				if err := os.Remove(tr.in("doc.md")); err != nil {
					t.Fatal(err)
				}
			},
			want: ErrMissing,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			swapAt(t, "checked", func() { tt.swap(t, tr) })
			doc, err := readWithin(t, tr.root, tt.path)
			if !errors.Is(err, tt.want) {
				t.Fatalf("Read = %q, %v; want %v", doc.Content, err, tt.want)
			}
			if bytes.Contains(doc.Content, []byte(secret)) {
				t.Errorf("Read served %q", doc.Content)
			}
		})
	}
}

func TestReadReal(t *testing.T) {
	tr := newTree(t)
	path := filepath.Join(tr.outside, "secret.md")
	if got, err := ReadReal(path); err != nil || string(got) != secret {
		t.Fatalf("ReadReal = %q, %v; want %q", got, err, secret)
	}

	tr.write(t, filepath.Join(tr.outside, "notes.txt"), secret)
	tr.write(t, filepath.Join(tr.outside, "big.md"), strings.Repeat("a", MaxSize+1))
	tr.mkdir(t, filepath.Join(tr.outside, "dir.md"))
	symlink(t, "secret.md", filepath.Join(tr.outside, "beside.md"))
	symlink(t, "gone.md", filepath.Join(tr.outside, "dangling.md"))
	symlink(t, tr.outside, filepath.Join(filepath.Dir(tr.outside), "alias"))
	for name, want := range map[string]error{
		"outside/beside.md":   ErrLeadsElsewhere,
		"outside/dangling.md": ErrLeadsElsewhere,
		"alias/secret.md":     ErrLeadsElsewhere,
		"outside/notes.txt":   ErrNotMarkdown,
		"outside/big.md":      ErrTooLarge,
		"outside/dir.md":      ErrNotRegular,
		"outside/gone.md":     ErrMissing,
		"gone/secret.md":      ErrMissing,
	} {
		if got, err := ReadReal(filepath.Join(filepath.Dir(tr.outside), name)); !errors.Is(err, want) || got != nil {
			t.Errorf("ReadReal of %s = %q, %v; want %v", name, got, err, want)
		}
	}
}

func TestReadRealSwapBetweenCheckAndRead(t *testing.T) {
	tr := newTree(t)
	path := filepath.Join(tr.outside, "doc.md")
	tr.write(t, path, "# Doc")
	swapAt(t, "checked", func() {
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		symlink(t, "secret.md", path)
	})
	if got, err := ReadReal(path); !errors.Is(err, ErrChanged) || got != nil {
		t.Fatalf("ReadReal = %q, %v; want %v", got, err, ErrChanged)
	}
}

func TestReadErrorNamesThePathAsGiven(t *testing.T) {
	tr := newTree(t)
	symlink(t, filepath.Join(tr.outside, "secret.md"), tr.in("link.md"))
	_, err := Read(tr.root, "link.md")
	if err == nil || err.Error() != "link.md: outside the review's directory" {
		t.Fatalf("Read = %v, want the given path and the reason", err)
	}
	if strings.Contains(err.Error(), tr.outside) {
		t.Errorf("error %q reveals the path outside the root", err)
	}
}
