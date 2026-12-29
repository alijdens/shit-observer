package files

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// Write replaces the file at rel under root with content, if the file's content still hashes to was
// (SHA-256), the content the caller last read. It is the one write the package makes: the shared doc,
// for an owner's edit. rel is the file's real path relative to root, as Read's
// Doc.Path gives it, and root is a real path, as for Read. A doc outside the review's root is written
// through its own folder, by its name.
//
// The file is refused, nothing written, when it is a link, isn't a regular markdown file, is outside
// root or isn't the content the caller read. The new content goes to a temp file in the file's
// directory, created exclusively without following a link, given the file's mode, synced and renamed
// over the file, so a reader sees the old file or the new one whole. The file is checked again right
// before the rename: an agent's write landing after that check is still replaced unseen, since no
// file system offers a rename on condition of the content.
func Write(root, rel string, content []byte, was [sha256.Size]byte) error {
	if err := write(root, rel, content, was); err != nil {
		return fmt.Errorf("%s: %w", rel, err)
	}
	return nil
}

func write(root, rel string, content []byte, was [sha256.Size]byte) error {
	rel = filepath.FromSlash(rel)
	if !filepath.IsLocal(rel) {
		return ErrOutsideRoot
	}
	if !IsMarkdown(rel) {
		return ErrNotMarkdown
	}
	if len(content) > MaxSize {
		return ErrTooLarge
	}
	r, err := openRoot(root)
	if err != nil {
		return err
	}
	defer r.Close()
	dir, err := r.OpenFile(filepath.Dir(rel), os.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK, 0)
	if err != nil {
		return openError(err)
	}
	defer dir.Close()
	dirfd, name := int(dir.Fd()), filepath.Base(rel)
	mode, err := current(dirfd, name, was)
	if err != nil {
		return err
	}
	tmp, err := tempName(name)
	if err != nil {
		return unwritable(err)
	}
	fd, err := unix.Openat(dirfd, tmp, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return unwritable(err)
	}
	renamed := false
	defer func() {
		if !renamed {
			unix.Unlinkat(dirfd, tmp, 0)
		}
	}()
	f := os.NewFile(uintptr(fd), tmp)
	defer f.Close()
	if err := fill(f, content, mode); err != nil {
		return unwritable(err)
	}
	hook("written")
	now, err := current(dirfd, name, was)
	if err != nil {
		return err
	}
	if now != mode {
		if err := f.Chmod(now); err != nil {
			return unwritable(err)
		}
	}
	if err := unix.Renameat(dirfd, tmp, dirfd, name); err != nil {
		return unwritable(err)
	}
	renamed = true
	return nil
}

// current checks that name in the directory dirfd is a regular file, not a link, whose content
// hashes to was, and returns its mode.
func current(dirfd int, name string, was [sha256.Size]byte) (fs.FileMode, error) {
	fd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		// A link fails with ELOOP or EMLINK, depending on the system.
		var st unix.Stat_t
		if unix.Fstatat(dirfd, name, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFLNK {
			return 0, ErrNotRegular
		}
		return 0, openError(err)
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, unreadable(err)
	}
	if !info.Mode().IsRegular() {
		return 0, ErrNotRegular
	}
	// A file past MaxSize isn't what the caller read, so the hash, not the size, refuses it.
	content, err := io.ReadAll(io.LimitReader(f, MaxSize+1))
	if err != nil {
		return 0, unreadable(err)
	}
	if sha256.Sum256(content) != was {
		return 0, ErrChanged
	}
	return info.Mode() & (fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky), nil
}

// tempName is a hidden name beside name that no reader takes for markdown.
func tempName(name string) (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "." + name + "." + hex.EncodeToString(b[:]) + ".tmp", nil
}

// fill writes content to f, gives it mode, which the umask may have narrowed at its creation, and
// syncs it, so the rename never puts a file that isn't whole on disk in the doc's place.
func fill(f *os.File, content []byte, mode fs.FileMode) error {
	if _, err := f.Write(content); err != nil {
		return err
	}
	if err := f.Chmod(mode); err != nil {
		return err
	}
	return f.Sync()
}

func unwritable(err error) error {
	return fmt.Errorf("%w: %v", ErrUnwritable, cause(err))
}
