package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"sync"
)

// rollingFile writes path and, when a write would take it past max bytes, first renames it to path.1,
// shifting path.1 to path.2 and so on, the one past path.<keep> being replaced. It rolls inside Write, so
// there are never more than keep+1 files of at most max bytes each, but for a line longer than max, which
// goes whole into an empty file. lumberjack prunes in a goroutine of its own, which nothing could wait on
// to check that bound.
type rollingFile struct {
	mu        sync.Mutex
	path      string
	max, size int64
	keep      int
	f         *os.File
	closed    bool
}

func openRolling(path string, max int64, keep int) (*rollingFile, error) {
	r := &rollingFile{path: path, max: max, keep: keep}
	if err := r.open(); err != nil {
		return nil, err
	}
	return r, nil
}

// open appends to path, so a restart goes on in the same file.
func (r *rollingFile) open() error {
	f, err := os.OpenFile(r.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o640)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	r.f, r.size = f, info.Size()
	return nil
}

func (r *rollingFile) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0, os.ErrClosed
	}
	// No file is left open after a roll failed, so the line is dropped rather than growing the file past max.
	if r.f == nil || (r.size > 0 && r.size+int64(len(p)) > r.max) {
		if err := r.roll(); err != nil {
			return 0, err
		}
	}
	n, err := r.f.Write(p)
	r.size += int64(n)
	return n, err
}

func (r *rollingFile) roll() error {
	if r.f != nil {
		r.f.Close()
		r.f = nil
	}
	for i := r.keep; i >= 1; i-- {
		from := r.path
		if i > 1 {
			from = r.backup(i - 1)
		}
		if err := os.Rename(from, r.backup(i)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return r.open()
}

func (r *rollingFile) backup(i int) string { return fmt.Sprintf("%s.%d", r.path, i) }

func (r *rollingFile) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.f == nil {
		return nil
	}
	err := r.f.Close()
	r.f = nil
	return err
}
