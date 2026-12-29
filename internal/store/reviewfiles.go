package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
)

// A review holds files, each with its own versions and threads: the
// shared doc, which the review's row describes, and the files the owner opens from it.

// SharedDoc is the ordinal of a review's shared doc, which every version and thread recorded before a
// review held other files belongs to.
const SharedDoc int64 = 0

// ReviewFile is a file of a review.
type ReviewFile struct {
	// Ordinal is SharedDoc for the shared doc, and numbers the others in the order they joined, from 1.
	Ordinal int64
	// Path is the shared doc's DocPath, or another file's path as opening it answered it.
	Path string
	// Unavailable says why the file can't be read, while it can't; empty otherwise.
	Unavailable string
	// RealPath is the real path another file joined with, which opens for the review whatever the rules
	// say later; empty for the shared doc, and for a file that joined before the store kept it and hasn't
	// opened since.
	RealPath string
}

// ErrReviewFull means the review holds as many files as it may.
var ErrReviewFull = errors.New("the review holds as many files as it may")

// AddReviewFile adds the file at path, whose real path is realPath, to the review, unless it holds it
// already, the shared doc included, and returns it. A file it holds keeps the real path it joined with,
// and takes realPath only when it has none. It returns ErrReviewFull when the review holds limit files
// besides the shared doc and not this one, and ErrNotFound for an unknown review.
func (s *Store) AddReviewFile(ctx context.Context, handle, path, realPath string, limit int) (ReviewFile, error) {
	var out ReviewFile
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if path == r.DocPath {
			out = ReviewFile{Ordinal: SharedDoc, Path: r.DocPath, Unavailable: r.DocUnavailable.String}
			return nil
		}
		_, err = q.reviews.GetReviewFileByPath(ctx, reviewsdb.GetReviewFileByPathParams{ReviewID: r.ID, Path: path})
		if errors.Is(err, sql.ErrNoRows) {
			rows, err := q.reviews.ListReviewFiles(ctx, r.ID)
			if err != nil {
				return err
			}
			if len(rows) >= limit {
				return ErrReviewFull
			}
		} else if err != nil {
			return err
		}
		err = q.reviews.InsertReviewFile(ctx, reviewsdb.InsertReviewFileParams{
			ReviewID: r.ID, Path: path, RealPath: sql.NullString{String: realPath, Valid: realPath != ""},
		})
		if err != nil {
			return err
		}
		row, err := q.reviews.GetReviewFileByPath(ctx, reviewsdb.GetReviewFileByPathParams{ReviewID: r.ID, Path: path})
		out = ReviewFile{Ordinal: row.Ordinal, Path: row.Path, Unavailable: row.Unavailable.String, RealPath: row.RealPath.String}
		return err
	})
	return out, err
}

// ReviewFiles lists the review's files, the shared doc first, or ErrNotFound.
func (s *Store) ReviewFiles(ctx context.Context, handle string) ([]ReviewFile, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.reviews.ListReviewFiles(ctx, r.ID)
	if err != nil {
		return nil, err
	}
	out := []ReviewFile{{Ordinal: SharedDoc, Path: r.DocPath, Unavailable: r.DocUnavailable.String}}
	for _, row := range rows {
		out = append(out, ReviewFile{Ordinal: row.Ordinal, Path: row.Path, Unavailable: row.Unavailable.String, RealPath: row.RealPath.String})
	}
	return out, nil
}

// fileInReview returns ErrNotFound unless the review holds the file.
func fileInReview(ctx context.Context, q queries, reviewID, file int64) error {
	if file == SharedDoc {
		return nil
	}
	ok, err := q.reviews.ReviewFileExists(ctx, reviewsdb.ReviewFileExistsParams{ReviewID: reviewID, Ordinal: file})
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	return nil
}
