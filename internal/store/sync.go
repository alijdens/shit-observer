package store

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"time"

	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
)

// What a device following a review needs besides its threads: every version
// of its files the instance recorded, the review's revision with its recent events, and the state
// its snapshot reports. Event payloads are opaque bytes here.

// KeptReviewEvents is how many of a review's latest events are kept for devices that resume; one that
// missed more gets a snapshot.
const KeptReviewEvents = 1000

// WithKeptReviewEvents keeps n events per review instead of KeptReviewEvents.
func WithKeptReviewEvents(n int64) Option {
	return func(s *Store) { s.keptEvents = n }
}

// DocVersion is a version of a file of a review.
type DocVersion struct {
	// Number is assigned in sequence per review, from 1, whatever the file: a file's previous version is
	// its latest with a lower number.
	Number int64
	// Hash is the content's SHA-256, lowercase hex.
	Hash       string
	RecordedAt time.Time
	Author     VersionAuthor
	// Content is nil in DocVersions' list.
	Content []byte
}

// VersionAuthorKind says who made a doc version.
type VersionAuthorKind string

const (
	// ByFile is a version read from the shared doc's file, as whoever wrote it left it, usually the agent.
	ByFile VersionAuthorKind = "file"
	// ByOwner is an edit the owner saved from a paired browser.
	ByOwner VersionAuthorKind = "owner"
)

// VersionAuthor is who made a doc version.
type VersionAuthor struct {
	Kind VersionAuthorKind
	// Device is the browser an owner version was saved from, as it was then; zero for the file's.
	Device DeviceRef
}

// FileAuthor is the author of a version read from the shared doc's file.
var FileAuthor = VersionAuthor{Kind: ByFile}

// OwnerAuthor is the author of a version the owner saved from device d.
func OwnerAuthor(d DeviceRef) VersionAuthor {
	return VersionAuthor{Kind: ByOwner, Device: d}
}

func versionAuthor(kind string, id, description sql.NullString) VersionAuthor {
	return VersionAuthor{Kind: VersionAuthorKind(kind), Device: DeviceRef{ID: id.String, Description: description.String}}
}

// RecordDocVersion records content as the latest version of a file of the review, made by author, unless
// it is the file's latest already, and returns the file's latest version and whether it is new. Each
// distinct content is stored once. It returns ErrNotFound for a file the review doesn't hold. Within a
// transaction ctx carries, it joins it.
func (s *Store) RecordDocVersion(ctx context.Context, handle string, file int64, content []byte, author VersionAuthor) (DocVersion, bool, error) {
	if author.Kind != ByOwner {
		author = FileAuthor
	}
	sum := sha256.Sum256(content)
	v := DocVersion{Hash: hex.EncodeToString(sum[:]), Author: author, Content: content}
	var isNew bool
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := fileInReview(ctx, q, r.ID, file); err != nil {
			return err
		}
		latest, err := q.reviews.LatestDocVersion(ctx, reviewsdb.LatestDocVersionParams{ReviewID: r.ID, File: file})
		switch {
		case errors.Is(err, sql.ErrNoRows):
		case err != nil:
			return err
		case latest.Hash == v.Hash:
			v.Number, v.RecordedAt = latest.Version, fromMS(latest.RecordedAt)
			v.Author = versionAuthor(latest.Author, latest.DeviceID, latest.DeviceDescription)
			return nil
		}
		last, err := q.reviews.LastReviewVersion(ctx, r.ID)
		if err != nil {
			return err
		}
		v.Number = last + 1
		compressed, err := compress(content)
		if err != nil {
			return err
		}
		if err := q.reviews.InsertDocContent(ctx, reviewsdb.InsertDocContentParams{ReviewID: r.ID, Hash: v.Hash, Content: compressed}); err != nil {
			return err
		}
		now := s.now()
		v.RecordedAt, isNew = fromMS(ms(now)), true
		owner := author.Kind == ByOwner
		return q.reviews.InsertDocVersion(ctx, reviewsdb.InsertDocVersionParams{
			ReviewID:          r.ID,
			File:              file,
			Version:           v.Number,
			Hash:              v.Hash,
			RecordedAt:        ms(now),
			Author:            string(author.Kind),
			DeviceID:          nullString(author.Device.ID, owner),
			DeviceDescription: nullString(author.Device.Description, owner),
		})
	})
	if err != nil {
		return DocVersion{}, false, err
	}
	return v, isNew, nil
}

// LatestDocVersion returns the latest version of a file of the review with its content, or ErrNotFound
// when it has none.
func (s *Store) LatestDocVersion(ctx context.Context, handle string, file int64) (DocVersion, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return DocVersion{}, err
	}
	latest, err := q.reviews.LatestDocVersion(ctx, reviewsdb.LatestDocVersionParams{ReviewID: r.ID, File: file})
	if errors.Is(err, sql.ErrNoRows) {
		return DocVersion{}, ErrNotFound
	}
	if err != nil {
		return DocVersion{}, err
	}
	return docVersion(ctx, q, r.ID, file, latest.Version)
}

// DocVersion returns version number of a file of the review with its content, or ErrNotFound, also for a
// version of another file.
func (s *Store) DocVersion(ctx context.Context, handle string, file, number int64) (DocVersion, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return DocVersion{}, err
	}
	return docVersion(ctx, q, r.ID, file, number)
}

// PreviousDocVersion returns the number of the version of a file of the review before version number,
// its latest with a lower number, or 0 when it has none.
func (s *Store) PreviousDocVersion(ctx context.Context, handle string, file, number int64) (int64, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, err
	}
	return q.reviews.PreviousDocVersion(ctx, reviewsdb.PreviousDocVersionParams{ReviewID: r.ID, File: file, Version: number})
}

// DocVersions lists the versions of a file of the review, oldest first, without their content.
func (s *Store) DocVersions(ctx context.Context, handle string, file int64) ([]DocVersion, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.reviews.ListDocVersions(ctx, reviewsdb.ListDocVersionsParams{ReviewID: r.ID, File: file})
	if err != nil {
		return nil, err
	}
	out := make([]DocVersion, len(rows))
	for i, row := range rows {
		out[i] = DocVersion{Number: row.Version, Hash: row.Hash, RecordedAt: fromMS(row.RecordedAt), Author: versionAuthor(row.Author, row.DeviceID, row.DeviceDescription)}
	}
	return out, nil
}

func docVersion(ctx context.Context, q queries, reviewID, file, number int64) (DocVersion, error) {
	row, err := q.reviews.GetDocVersion(ctx, reviewsdb.GetDocVersionParams{ReviewID: reviewID, File: file, Version: number})
	if errors.Is(err, sql.ErrNoRows) {
		return DocVersion{}, ErrNotFound
	}
	if err != nil {
		return DocVersion{}, err
	}
	content, err := decompress(row.Content)
	if err != nil {
		return DocVersion{}, err
	}
	return DocVersion{Number: row.Version, Hash: row.Hash, RecordedAt: fromMS(row.RecordedAt), Author: versionAuthor(row.Author, row.DeviceID, row.DeviceDescription), Content: content}, nil
}

// OwnerVersionBytes returns the stored, compressed bytes of the review's versions the owner made, each
// content once, which their budget goes by, or ErrNotFound.
func (s *Store) OwnerVersionBytes(ctx context.Context, handle string) (int64, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, err
	}
	return q.reviews.OwnerVersionBytes(ctx, r.ID)
}

// Versions are stored whole and gzipped. The format is the store's alone, so it can move to deltas
// without touching the protocol.
func compress(content []byte) ([]byte, error) {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write(content); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func decompress(stored []byte) ([]byte, error) {
	r, err := gzip.NewReader(bytes.NewReader(stored))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(r)
}

// SetDocUnavailable records why a file of the review can't be read, or with an empty reason that it can
// again, and reports whether that changed. It returns ErrNotFound for a file the review doesn't hold.
func (s *Store) SetDocUnavailable(ctx context.Context, handle string, file int64, reason string) (bool, error) {
	var changed bool
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := fileInReview(ctx, q, r.ID, file); err != nil {
			return err
		}
		why := sql.NullString{String: reason, Valid: reason != ""}
		var n int64
		if file == SharedDoc {
			n, err = q.reviews.SetDocUnavailable(ctx, reviewsdb.SetDocUnavailableParams{Reason: why, ID: r.ID})
		} else {
			n, err = q.reviews.SetFileUnavailable(ctx, reviewsdb.SetFileUnavailableParams{Reason: why, ReviewID: r.ID, Ordinal: file})
		}
		changed = n > 0
		return err
	})
	return changed, err
}

// SetListening records whether an agent is waiting for comments on the review, and reports whether
// that changed.
func (s *Store) SetListening(ctx context.Context, handle string, listening bool) (bool, error) {
	var changed bool
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		n, err := q.reviews.SetReviewListening(ctx, reviewsdb.SetReviewListeningParams{Listening: listening, ID: r.ID})
		changed = n > 0
		return err
	})
	return changed, err
}

// ClearListening records that no agent waits on any review, and returns the handles of those that had
// one: when the daemon starts, no agent waits yet.
func (s *Store) ClearListening(ctx context.Context) ([]string, error) {
	return s.queries(ctx).reviews.ClearReviewsListening(ctx)
}

// SetAgentWarning records warning on the open reviews of the agent connection, and returns the handles
// of those it changed.
func (s *Store) SetAgentWarning(ctx context.Context, conn, warning string) ([]string, error) {
	return s.queries(ctx).reviews.SetAgentWarning(ctx, reviewsdb.SetAgentWarningParams{Warning: warning, AgentConnection: conn})
}

// ClearAgentWarnings removes every review's agent warning, and returns the handles of those that had
// one: a daemon that starts knows no connection's integration until the connection tells it.
func (s *Store) ClearAgentWarnings(ctx context.Context) ([]string, error) {
	return s.queries(ctx).reviews.ClearAgentWarnings(ctx)
}

// ReviewEvent is an event of a review, as AppendReviewEvent stored it.
type ReviewEvent struct {
	Revision int64
	Payload  []byte
}

// AppendReviewEvent adds payload as the review's next event and returns its revision, one more than the
// last. Only the latest events are kept (KeptReviewEvents).
func (s *Store) AppendReviewEvent(ctx context.Context, handle string, payload []byte) (int64, error) {
	var rev int64
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if rev, err = q.reviews.NextReviewRevision(ctx, r.ID); err != nil {
			return err
		}
		if err := q.reviews.InsertReviewEvent(ctx, reviewsdb.InsertReviewEventParams{ReviewID: r.ID, Revision: rev, Payload: payload}); err != nil {
			return err
		}
		return q.reviews.DeleteReviewEventsUpTo(ctx, reviewsdb.DeleteReviewEventsUpToParams{ReviewID: r.ID, Revision: rev - s.keptEvents})
	})
	return rev, err
}

// ReviewEventsSince returns the review's events after revision since, in order, and whether they are
// all there: not when some are no longer kept, or since is past the review's revision.
func (s *Store) ReviewEventsSince(ctx context.Context, handle string, since int64) ([]ReviewEvent, bool, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, false, err
	}
	if since > r.Revision || since < 0 {
		return nil, false, nil
	}
	rows, err := q.reviews.ListReviewEventsAfter(ctx, reviewsdb.ListReviewEventsAfterParams{ReviewID: r.ID, Revision: since})
	if err != nil {
		return nil, false, err
	}
	if int64(len(rows)) != r.Revision-since {
		return nil, false, nil
	}
	out := make([]ReviewEvent, len(rows))
	for i, row := range rows {
		out[i] = ReviewEvent{Revision: row.Revision, Payload: row.Payload}
	}
	return out, true, nil
}
