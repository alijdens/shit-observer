// Package files is the only way S.H.I.T. reaches the file system on behalf of a review: it serves
// regular markdown files inside the review's root, and writes only the shared doc, for the owner's
// edits. Code that reads a file of a review calls Read, never os.Open on a review path, and code that
// writes the shared doc calls Write. Decide says whether a file other than a doc shared from inside the
// root opens without the owner's approval, and Open reads one it opens. A doc shared from outside the
// root is decided once, when it's shared, and read with ReadReal from then on.
package files

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// MaxSize is the largest file Read serves, in bytes.
const MaxSize = 1 << 20

// Every error Read, ReadReal, Open or Write returns wraps exactly one of these.
var (
	ErrFolder      = errors.New("a folder, not a file")
	ErrBinary      = errors.New("neither text nor an image")
	ErrMissing     = errors.New("no such file")
	ErrOutsideRoot = errors.New("outside the review's directory")
	ErrNotMarkdown = errors.New("not a markdown (.md) file")
	ErrNotRegular  = errors.New("not a regular file")
	ErrTooLarge    = fmt.Errorf("larger than %d bytes", MaxSize)
	// ErrChanged means a file or directory on the path was replaced between checking and reading it;
	// reading it again checks the new one. From Write, it means the file isn't the content the caller
	// read.
	ErrChanged    = errors.New("changed while being read")
	ErrUnreadable = errors.New("can't be read")
	ErrUnwritable = errors.New("can't be written")
	// ErrUnresolvable means the path's symlinks couldn't be followed to a file (a loop, a directory
	// that can't be searched), so where it leads isn't known.
	ErrUnresolvable = errors.New("can't be resolved")
	// ErrLeadsElsewhere means what was a file's real path now goes through a symlink.
	ErrLeadsElsewhere = errors.New("leads to another file now")
)

// Doc is a file Read served.
type Doc struct {
	// Path is the file's real path (symlinks resolved), relative to the root, with slashes.
	Path    string
	Content []byte
}

// testHook, when set, runs at each point of Read, ReadReal and Write where an agent could swap files, so tests
// can swap them there: "opened root", "verified root", "checked", "stat" and Write's "written".
var testHook func(at string)

func hook(at string) {
	if testHook != nil {
		testHook(at)
	}
}

// Read returns the file at name if it may be served from root, and a refusal saying why otherwise. It
// is the single check that keeps the tool from becoming a way into the rest of the file system.
// name is relative to root, or absolute. root is a real path
// (no symlinks), such as a review's root; once it no longer is, nothing under it is served.
//
// A file is served only if its real path is inside root, has the .md extension (in any case), is a
// regular file and is at most MaxSize bytes. Those checks run on paths, and an agent can change files
// between them and the read, so the read goes through root opened before the checks, opens the checked
// path without following symlinks and checks the opened file again.
func Read(root, name string) (Doc, error) {
	r, err := openRoot(root)
	if err != nil {
		return Doc{}, fmt.Errorf("%s: %w", name, err)
	}
	defer r.Close()
	rel, err := check(root, name)
	if err != nil {
		return Doc{}, fmt.Errorf("%s: %w", name, err)
	}
	hook("checked")
	content, err := readChecked(r, rel)
	if err != nil {
		return Doc{}, fmt.Errorf("%s: %w", name, err)
	}
	return Doc{Path: filepath.ToSlash(rel), Content: content}, nil
}

// ReadReal returns the markdown file at path, a real path outside the review's root, by Read's rules but
// the root's. The caller decided that the file at that very path may be read, so no symlink is followed,
// not even to a file beside it: once one is on the path, it is ErrLeadsElsewhere. The errors don't name
// the file: the caller names it as the owner sees it.
func ReadReal(path string) ([]byte, error) {
	if !IsMarkdown(path) {
		return nil, ErrNotMarkdown
	}
	r, err := openRoot(filepath.Dir(path))
	if errors.Is(err, ErrOutsideRoot) {
		return nil, ErrLeadsElsewhere
	}
	if err != nil {
		return nil, err
	}
	defer r.Close()
	name := filepath.Base(path)
	info, err := r.Lstat(name)
	if err != nil {
		return nil, resolveError(err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return nil, ErrLeadsElsewhere
	}
	if err := checkFile(info); err != nil {
		return nil, err
	}
	hook("checked")
	return readChecked(r, name)
}

// openRoot opens root and makes sure the directory opened is the one reached from / through root's
// names without following a symlink: os.OpenRoot follows symlinks, and root or a directory above it
// can be swapped for one at any time.
func openRoot(root string) (*os.Root, error) {
	if !filepath.IsAbs(root) {
		return nil, fmt.Errorf("%w: the review's directory %q isn't absolute", ErrUnreadable, root)
	}
	r, err := os.OpenRoot(root)
	if err != nil {
		return nil, resolveError(err)
	}
	hook("opened root")
	if err := verifyRoot(r, root); err != nil {
		r.Close()
		return nil, err
	}
	hook("verified root")
	return r, nil
}

// verifyRoot walks root one name at a time, each opened relative to the last without following a
// symlink, so no swap between the steps can make the walk end outside root's real path.
func verifyRoot(r *os.Root, root string) error {
	opened, err := r.Stat(".")
	if err != nil {
		return unreadable(err)
	}
	fd, err := unix.Open("/", walkMode|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return unreadable(err)
	}
	for _, name := range strings.Split(root, "/") {
		if name == "" {
			continue
		}
		next, err := unix.Openat(fd, name, walkMode|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err != nil {
			// A symlink fails with ELOOP or ENOTDIR, depending on the system.
			var st unix.Stat_t
			isLink := unix.Fstatat(fd, name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFLNK
			unix.Close(fd)
			if isLink {
				return ErrOutsideRoot
			}
			return resolveError(err)
		}
		unix.Close(fd)
		fd = next
	}
	dir := os.NewFile(uintptr(fd), root)
	defer dir.Close()
	walked, err := dir.Stat()
	if err != nil {
		return unreadable(err)
	}
	if !os.SameFile(opened, walked) {
		return ErrOutsideRoot
	}
	return nil
}

// check resolves name and applies the rules to it, returning its real path relative to root.
func check(root, name string) (string, error) {
	path := name
	if !filepath.IsAbs(path) {
		path = filepath.Join(root, name)
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		if errors.Is(resolveError(err), ErrMissing) {
			return "", ErrMissing
		}
		return "", unresolvable(err)
	}
	rel, err := filepath.Rel(root, real)
	if err != nil || !filepath.IsLocal(rel) {
		return "", ErrOutsideRoot
	}
	if !IsMarkdown(real) {
		return "", ErrNotMarkdown
	}
	// real has no symlinks left, so Lstat describes the file itself.
	info, err := os.Lstat(real)
	if err != nil {
		return "", resolveError(err)
	}
	return rel, checkFile(info)
}

func checkFile(info fs.FileInfo) error {
	if !info.Mode().IsRegular() {
		return ErrNotRegular
	}
	if info.Size() > MaxSize {
		return ErrTooLarge
	}
	return nil
}

// readChecked reads the file at rel under r. The file opened is a .md entry (rel's last element) of
// a directory os.Root reached without leaving r, opened without following a symlink, and it is
// checked again once open, so whatever replaced the checked file still follows the rules.
func readChecked(r *os.Root, rel string) ([]byte, error) {
	f, info, err := openNoFollow(r, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := checkFile(info); err != nil {
		return nil, err
	}
	hook("stat")
	// The file may grow after Stat.
	content, err := io.ReadAll(io.LimitReader(f, MaxSize+1))
	if err != nil {
		return nil, unreadable(err)
	}
	if len(content) > MaxSize {
		return nil, ErrTooLarge
	}
	return content, nil
}

// openNoFollow opens rel's last element, without following a symlink, in the directory os.Root reaches
// under r, and returns it with what it is.
func openNoFollow(r *os.Root, rel string) (*os.File, fs.FileInfo, error) {
	// Non-blocking opens, so a directory or file swapped for a FIFO doesn't hang.
	dir, err := r.OpenFile(filepath.Dir(rel), os.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, openError(err)
	}
	defer dir.Close()
	fd, err := unix.Openat(int(dir.Fd()), filepath.Base(rel), unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, openError(err)
	}
	f := os.NewFile(uintptr(fd), rel)
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, unreadable(err)
	}
	return f, info, nil
}

// IsMarkdown tells whether path's name has the .md extension, in any case, as Read requires of a
// file's real path. It compares bytes, so no Unicode case folding can make another extension pass.
func IsMarkdown(path string) bool {
	ext := filepath.Ext(path)
	return len(ext) == 3 && ext[0] == '.' && ext[1]|0x20 == 'm' && ext[2]|0x20 == 'd'
}

func resolveError(err error) error {
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ENOTDIR) {
		return ErrMissing
	}
	return unreadable(err)
}

// openError takes a failure to open what passed the checks for a swap, unless the file is gone or
// forbidden: os.Root refusing to leave root, a symlink where the file was, a directory replaced.
func openError(err error) error {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return ErrMissing
	case errors.Is(err, fs.ErrPermission):
		return unreadable(err)
	}
	return ErrChanged
}

// unreadable keeps the cause but not its path, which may lie outside the root.
func unreadable(err error) error {
	return fmt.Errorf("%w: %v", ErrUnreadable, cause(err))
}

func unresolvable(err error) error {
	return fmt.Errorf("%w: %v", ErrUnresolvable, cause(err))
}

func cause(err error) error {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err
	}
	return err
}
