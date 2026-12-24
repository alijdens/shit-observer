package reviews

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/store"
)

// DocEvent is a file of the review as it is now.
type DocEvent struct {
	// Content is the file's content; nil when Err is set.
	Content []byte
	// Err is the read's refusal when the file can't be served any more. A deleted or moved file is
	// files.ErrMissing.
	Err error
}

func (e DocEvent) same(o DocEvent) bool {
	if e.Err != nil || o.Err != nil {
		return e.Err != nil && o.Err != nil && e.Err.Error() == o.Err.Error()
	}
	return bytes.Equal(e.Content, o.Content)
}

// errUnread is the DocEvent of a file the watch hasn't read yet, which no read is the same as.
var errUnread = errors.New("not read yet")

// Subscription follows a review's shared doc, and holds the watch on every file of the review.
type Subscription struct {
	// Current is the doc when the subscription started.
	Current DocEvent
	events  chan DocEvent
	s       *Service
	w       *watch
}

// Events delivers the doc each time it changes. A subscriber that falls behind gets only the latest
// version, which is all it needs: every event carries the whole doc. The channel is closed when the
// subscription is closed or the service stops.
func (sub *Subscription) Events() <-chan DocEvent { return sub.events }

// Close ends the subscription.
func (sub *Subscription) Close() {
	sub.s.mu.Lock()
	defer sub.s.mu.Unlock()
	w := sub.w
	if _, ok := w.subs[sub]; !ok {
		return
	}
	delete(w.subs, sub)
	close(sub.events)
	if len(w.subs) == 0 {
		w.cancel()
		delete(sub.s.watches, w.handle)
	}
}

// watch polls the files of one review while it has subscribers. subs and files are guarded by
// Service.mu.
type watch struct {
	handle string
	review store.Review
	ctx    context.Context
	cancel context.CancelFunc
	subs   map[*Subscription]struct{}
	// files are the review's files, all polled, the shared doc first.
	files []*watchedFile
}

// watchedFile is a file a watch polls. current and writes are guarded by Service.mu; last, pending and
// quiet belong to the watch's poll.
type watchedFile struct {
	file store.ReviewFile
	// name is the absolute path stat tells changes by.
	name    string
	current DocEvent
	// writes counts the versions commands wrote to the file (wrote), so a read made before one isn't
	// published after it.
	writes  uint64
	last    fs.FileInfo
	pending bool
	quiet   int
}

// end stops the watch and closes its subscriptions. It is called with Service.mu held.
func (w *watch) end() {
	w.cancel()
	for sub := range w.subs {
		close(sub.events)
	}
	clear(w.subs)
}

// WatchDoc subscribes to the review's shared doc, and marks the review as used. The review's files are
// watched only while it has subscribers: a device following the review, or an agent waiting on it. While
// watched, each change of one is recorded as a version of it, and so is each file when the watch starts
// if it changed since its last version, so changes made while nobody watched become one version.
// It returns store.ErrNotFound for an unknown review.
func (s *Service) WatchDoc(ctx context.Context, handle string) (*Subscription, error) {
	r, err := s.review(ctx, handle)
	if err != nil {
		return nil, err
	}
	rfs, err := s.db().ReviewFiles(ctx, handle)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return nil, ErrStopped
	}
	w, ok := s.watches[handle]
	if !ok {
		w = s.startWatch(r, rfs)
		s.watches[handle] = w
	}
	sub := &Subscription{Current: w.files[0].current, events: make(chan DocEvent, 1), s: s, w: w}
	w.subs[sub] = struct{}{}
	s.mu.Unlock()
	if !ok {
		if err := s.recordWatched(ctx, w, w.files[0]); err != nil {
			sub.Close()
			return nil, err
		}
	}
	return sub, nil
}

// watchFile has the review's watch, if it runs, poll f too.
func (s *Service) watchFile(handle string, f store.ReviewFile) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w, ok := s.watches[handle]
	if !ok {
		return
	}
	for _, wf := range w.files {
		if wf.file.Ordinal == f.Ordinal {
			return
		}
	}
	w.files = append(w.files, s.otherFile(w.review, f))
}

// endWatch stops watching the review's files, closing its subscriptions.
func (s *Service) endWatch(handle string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w, ok := s.watches[handle]; ok {
		w.end()
		delete(s.watches, handle)
	}
}

// startWatch reads the shared doc and starts polling the review's files, rfs as ReviewFiles lists them.
// It is called with Service.mu held, so the other files are left to the polls to read, as changed since
// nobody watched them.
func (s *Service) startWatch(r store.Review, rfs []store.ReviewFile) *watch {
	ctx, cancel := context.WithCancel(context.Background())
	w := &watch{handle: r.Handle, review: r, ctx: ctx, cancel: cancel, subs: map[*Subscription]struct{}{}}
	doc := &watchedFile{file: rfs[0], name: filepath.Join(r.RootDir, r.DocPath)}
	// Stat before reading, so a change made after the read is seen on the next poll.
	doc.last = stat(doc)
	doc.current = s.read(r.RootDir, r.DocPath)
	doc.pending = errors.Is(doc.current.Err, files.ErrChanged)
	w.files = append(w.files, doc)
	for _, f := range rfs[1:] {
		w.files = append(w.files, s.otherFile(r, f))
	}
	ticks, stopTicks := s.ticker()
	go func() {
		defer stopTicks()
		s.poll(w, ticks)
	}()
	return w
}

// otherFile is f, a file of r other than the shared doc, to watch from the next poll, which reads it.
func (s *Service) otherFile(r store.Review, f store.ReviewFile) *watchedFile {
	name, _ := s.opener(r, nil).abs(f.Path, r.RootDir)
	return &watchedFile{file: f, name: name, current: DocEvent{Err: errUnread}, pending: true}
}

// poll publishes a file once a change has settled: after a change, it waits until settlePolls polls in a
// row see the file unchanged, so a file written in several steps isn't read half-written.
func (s *Service) poll(w *watch, ticks <-chan time.Time) {
	for {
		select {
		case <-w.ctx.Done():
			return
		case <-ticks:
		}
		s.mu.Lock()
		watched := w.files
		s.mu.Unlock()
		for _, f := range watched {
			if info := stat(f); changed(f.last, info) {
				f.last, f.pending, f.quiet = info, true, 0
			} else if f.pending {
				f.quiet++
				if f.quiet >= settlePolls {
					s.mu.Lock()
					writes := f.writes
					s.mu.Unlock()
					ev := s.readFile(w.review, f.file)
					// A swap caught halfway, or a read a command's write overtook, is read again on the next
					// poll.
					f.pending = errors.Is(ev.Err, files.ErrChanged) || !s.publish(w, f, ev, writes)
				}
			}
		}
		if s.polled != nil {
			s.polled()
		}
	}
}

// publish records ev, read when f's writes were at writes, as f's version and, for the shared doc, sends
// it to the subscriptions, unless f is unchanged. It reports false when a command wrote f since, leaving
// ev out: it may be older than what the command wrote.
func (s *Service) publish(w *watch, f *watchedFile, ev DocEvent, writes uint64) bool {
	s.mu.Lock()
	if f.writes != writes {
		s.mu.Unlock()
		return false
	}
	if w.ctx.Err() != nil || f.current.same(ev) {
		s.mu.Unlock()
		return true
	}
	f.current = ev
	if f.file.Ordinal == store.SharedDoc {
		for sub := range w.subs {
			select {
			case <-sub.events:
			default:
			}
			sub.events <- ev
		}
	}
	s.mu.Unlock()
	if err := s.recordWatched(w.ctx, w, f); err != nil && w.ctx.Err() == nil {
		slog.Error("recording a file's version", "review", w.handle, "file", f.file.Ordinal, "err", err)
	}
	return true
}

// wrote makes content, which a command wrote to the review's shared doc and recorded, what the review's
// watch last read, so a read the watch made before it isn't recorded as a later version. The recording
// lock is held.
func (s *Service) wrote(handle string, content []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w, ok := s.watches[handle]; ok {
		w.files[0].current = DocEvent{Content: content}
		w.files[0].writes++
	}
}

// recordWatched records f as the watch last read it.
func (s *Service) recordWatched(ctx context.Context, w *watch, f *watchedFile) error {
	return s.recordDoc(ctx, w.handle, f.file, func() DocEvent {
		s.mu.Lock()
		defer s.mu.Unlock()
		return f.current
	})
}

// read reads the shared doc.
func (s *Service) read(root, doc string) DocEvent {
	d, err := s.readWatched(root, doc)
	if err != nil {
		return DocEvent{Err: err}
	}
	return DocEvent{Content: d.Content}
}

// readFile reads f, a file of r: the shared doc as read does, another as OpenFile opens a file of the
// review. One that became an image, which takes no versions, reads as binary.
func (s *Service) readFile(r store.Review, f store.ReviewFile) DocEvent {
	if f.Ordinal == store.SharedDoc {
		return s.read(r.RootDir, r.DocPath)
	}
	o := s.opener(r, map[string]bool{})
	if f.RealPath != "" {
		o.joined[f.RealPath] = true
	}
	p, ok := o.abs(f.Path, r.RootDir)
	if !ok {
		return DocEvent{Err: &openFileError{f.Path, files.ErrMissing}}
	}
	opened, err := o.open(p)
	switch {
	case err != nil:
		return DocEvent{Err: err}
	case opened.Kind == files.Image:
		return DocEvent{Err: &openFileError{f.Path, files.ErrBinary}}
	}
	return DocEvent{Content: opened.Content}
}

// stat only tells when to read the file again; nil means it's gone.
func stat(f *watchedFile) fs.FileInfo {
	info, err := os.Stat(f.name)
	if err != nil {
		return nil
	}
	return info
}

// changed compares what stat sees. A rewrite keeping the size within the file system's timestamp
// granularity goes unseen until the next change.
func changed(a, b fs.FileInfo) bool {
	if a == nil || b == nil {
		return (a == nil) != (b == nil)
	}
	return !os.SameFile(a, b) || a.Size() != b.Size() || !a.ModTime().Equal(b.ModTime()) || a.Mode() != b.Mode()
}
