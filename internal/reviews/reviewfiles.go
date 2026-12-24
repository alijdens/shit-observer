package reviews

import (
	"context"
	"errors"
	"fmt"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/store"
)

// A review holds files: the shared doc, and each markdown or text
// file the owner opens from it, which joins it then. Everything kept about the shared doc is kept about
// each of them by the same code given the file: its versions, its threads placed in them, the watch and
// its unavailable state. Only the messages differ, so an older app never reads another file's as the
// shared doc's.

// joinApproved has the file at path, which the owner approved in the review, join it, as OpenFile has a
// file the rules open join it: from then it opens in the review whatever the rules say, while the review
// exists, past the daemon's memory of the approval. A file missing now joins when it is opened.
func (s *Service) joinApproved(ctx context.Context, handle, path string) error {
	r, err := s.review(ctx, handle)
	if err != nil {
		return err
	}
	o := s.opener(r, nil)
	p, ok := o.abs(path, r.RootDir)
	if !ok {
		return &openFileError{path, files.ErrMissing}
	}
	f, err := o.open(p)
	if err != nil {
		return err
	}
	_, err = s.join(ctx, r, f)
	return err
}

// agentFile is the file of the review at path, as the agent names it: from the review's root, ~/… or
// absolute. It is read through the same decision as OpenFile, so a file the review doesn't hold joins it
// only when it opens without asking: a thread never shows a file the owner hasn't opened or the rules
// wouldn't open. check runs on the file as read before it joins,
// so a thread check refuses never adds a file to the review. It refuses a file that asks, one that can't
// be opened, an image and a file that can't join with a *Refusal.
func (s *Service) agentFile(ctx context.Context, handle, path string, check func(path string, content []byte) error) (store.ReviewFile, error) {
	r, err := s.review(ctx, handle)
	if err != nil {
		return store.ReviewFile{}, err
	}
	o, err := s.reviewOpener(ctx, r)
	if err != nil {
		return store.ReviewFile{}, err
	}
	p, ok := o.abs(path, r.RootDir)
	if !ok {
		return store.ReviewFile{}, &Refusal{&openFileError{path, files.ErrMissing}}
	}
	f, err := o.open(p)
	var (
		asks    *needsApproval
		refused *openFileError
	)
	switch {
	case errors.As(err, &asks):
		return store.ReviewFile{}, &Refusal{fmt.Errorf("%s isn't open in the review, and the rules ask the owner before opening it: the owner has to open it in the review first", asks.path)}
	case errors.As(err, &refused):
		return store.ReviewFile{}, &Refusal{refused}
	case err != nil:
		return store.ReviewFile{}, err
	case f.SharedDoc:
		return sharedDoc, nil
	case f.Kind == files.Image:
		return store.ReviewFile{}, &Refusal{fmt.Errorf("%s is an image, which takes no comments", f.Path)}
	}
	if err := check(f.Path, f.Content); err != nil {
		return store.ReviewFile{}, err
	}
	if f, err = s.join(ctx, r, f); err != nil {
		return store.ReviewFile{}, err
	}
	if f.Version == nil {
		return store.ReviewFile{}, &Refusal{fmt.Errorf("%s can't join the review, which holds %d files besides the shared doc already", f.Path, maxJoinedFiles)}
	}
	return fileAt(ctx, s.db(), handle, f.Path)
}

// reviewOpener is the opener of r's links, with the real paths r's other files joined with.
func (s *Service) reviewOpener(ctx context.Context, r store.Review) (opener, error) {
	rfs, err := s.db().ReviewFiles(ctx, r.Handle)
	if err != nil {
		return opener{}, err
	}
	joined := map[string]bool{}
	for _, f := range rfs[1:] {
		if f.RealPath != "" {
			joined[f.RealPath] = true
		}
	}
	return s.opener(r, joined), nil
}

// maxJoinedFiles bounds the files a review holds besides the shared doc, so a paired browser's OpenFile
// can't have the daemon keep and watch any number of them; the watch polls them all.
const maxJoinedFiles = 50

// join has f, a file OpenFile opened, join the review unless it is an image, records it as it was read,
// and has the review's watch poll it. f comes back with that version, and its threads' placements and its
// passages in it, or as it opened when it is an image or the review holds maxJoinedFiles other files already.
func (s *Service) join(ctx context.Context, r store.Review, f Opened) (Opened, error) {
	if f.Kind == files.Image {
		return f, nil
	}
	file := sharedDoc
	if !f.SharedDoc {
		var err error
		file, err = s.db().AddReviewFile(ctx, r.Handle, f.Path, f.realPath, maxJoinedFiles)
		if errors.Is(err, store.ErrReviewFull) {
			return f, nil
		}
		if err != nil {
			return Opened{}, err
		}
	}
	if err := s.recordOpened(ctx, r.Handle, file, &f); err != nil {
		return Opened{}, err
	}
	s.watchFile(r.Handle, file)
	return f, nil
}

// recordOpened records f's content, which OpenFile read from a file of the review, as the file's latest
// version, under the recording lock as the watch records one. It sets f's version to the latest, with the
// placements of the file's threads and its passages in it.
func (s *Service) recordOpened(ctx context.Context, handle string, file store.ReviewFile, f *Opened) error {
	st := s.db()
	if st.InTx(ctx) {
		return errRecordingInTx
	}
	s.recording.Lock()
	defer s.recording.Unlock()
	return st.Tx(ctx, func(ctx context.Context) error {
		v, err := s.recordVersion(ctx, st, handle, file, f.Content, store.FileAuthor)
		if err != nil {
			return err
		}
		f.Version = &v
		if f.Placements, err = st.Placements(ctx, handle, file.Ordinal, v.Number); err != nil {
			return err
		}
		f.Passages, err = st.Passages(ctx, handle, file.Ordinal)
		return err
	})
}

// fileAt is the file of the review at path, as OpenFile answered it, other than the shared doc, or
// store.ErrNotFound.
func fileAt(ctx context.Context, st *store.Store, handle, path string) (store.ReviewFile, error) {
	return findFile(ctx, st, handle, func(f store.ReviewFile) bool { return f.Ordinal != store.SharedDoc && f.Path == path })
}

// fileOf is the file of the review with ordinal, or store.ErrNotFound.
func fileOf(ctx context.Context, st *store.Store, handle string, ordinal int64) (store.ReviewFile, error) {
	return findFile(ctx, st, handle, func(f store.ReviewFile) bool { return f.Ordinal == ordinal })
}

func findFile(ctx context.Context, st *store.Store, handle string, match func(store.ReviewFile) bool) (store.ReviewFile, error) {
	rfs, err := st.ReviewFiles(ctx, handle)
	if err != nil {
		return store.ReviewFile{}, err
	}
	for _, f := range rfs {
		if match(f) {
			return f, nil
		}
	}
	return store.ReviewFile{}, store.ErrNotFound
}
