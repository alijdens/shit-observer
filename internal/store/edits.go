package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
)

// DocEdit is an edit the owner saved to a review's shared doc, kept until the review's agent picks it up.
// Its texts are its two versions'.
type DocEdit struct {
	ID int64
	// Before is the version the edit was merged onto, and After the version it made, which is the owner's.
	Before int64
	After  int64
	// Start and End are the edit's range in After's source, in UTF-16 code units as anchors are.
	Start int64
	End   int64
	// NewBytes are the UTF-8 bytes of the owner's new text.
	NewBytes int64
	// Device saved the edit: After's author.
	Device DeviceRef
	// SavedAt is when After was recorded.
	SavedAt time.Time
	// PickedUpAt is when the agent picked the edit up, and ToldAt when the owner told the agent about
	// it; zero until then.
	PickedUpAt time.Time
	ToldAt     time.Time
}

// NewDocEdit is an edit to record, once its version is.
type NewDocEdit struct {
	Before   int64
	After    int64
	Start    int64
	End      int64
	NewBytes int64
}

// RecordDocEdit records an edit the owner saved, whose result e.After is a version the owner made, and
// returns it. It returns ErrNotFound for an unknown review or after version. Within a transaction ctx carries,
// it joins it.
func (s *Store) RecordDocEdit(ctx context.Context, handle string, e NewDocEdit) (DocEdit, error) {
	var out DocEdit
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		// The owner edits only the shared doc.
		after, err := q.reviews.GetDocVersion(ctx, reviewsdb.GetDocVersionParams{ReviewID: r.ID, File: SharedDoc, Version: e.After})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if VersionAuthorKind(after.Author) != ByOwner {
			return fmt.Errorf("doc version %d is the %s's, not the owner's", e.After, after.Author)
		}
		id, err := q.reviews.InsertDocEdit(ctx, reviewsdb.InsertDocEditParams{
			ReviewID:      r.ID,
			BeforeVersion: e.Before,
			AfterVersion:  e.After,
			RangeStart:    e.Start,
			RangeEnd:      e.End,
			NewBytes:      e.NewBytes,
		})
		if err != nil {
			return err
		}
		out = DocEdit{
			ID:       id,
			Before:   e.Before,
			After:    e.After,
			Start:    e.Start,
			End:      e.End,
			NewBytes: e.NewBytes,
			Device:   DeviceRef{ID: after.DeviceID.String, Description: after.DeviceDescription.String},
			SavedAt:  fromMS(after.RecordedAt),
		}
		return nil
	})
	return out, err
}

// DocEdits lists the review's edits, oldest first, or ErrNotFound.
func (s *Store) DocEdits(ctx context.Context, handle string) ([]DocEdit, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.reviews.ListDocEdits(ctx, r.ID)
	if err != nil {
		return nil, err
	}
	return docEdits(rows), nil
}

// DocEditsNotPickedUp lists the review's edits its agent hasn't picked up, oldest first. It is the
// agent's read, and records that the review was used.
func (s *Store) DocEditsNotPickedUp(ctx context.Context, handle string) ([]DocEdit, error) {
	var rows []reviewsdb.ListDocEditsNotPickedUpRow
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		rows, err = q.reviews.ListDocEditsNotPickedUp(ctx, r.ID)
		return err
	})
	if err != nil {
		return nil, err
	}
	all := make([]reviewsdb.ListDocEditsRow, len(rows))
	for i, row := range rows {
		all[i] = reviewsdb.ListDocEditsRow(row)
	}
	return docEdits(all), nil
}

// DocEditsUntold counts the review's edits its agent hasn't picked up and the owner hasn't told it
// about, or returns ErrNotFound.
func (s *Store) DocEditsUntold(ctx context.Context, handle string) (int64, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, err
	}
	return q.reviews.CountDocEditsUntold(ctx, r.ID)
}

// DocEditsUnread counts the review's edits its agent hasn't picked up, and how many of those the owner
// hasn't told it about, or returns ErrNotFound.
func (s *Store) DocEditsUnread(ctx context.Context, handle string) (unread, untold int64, err error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, 0, err
	}
	if unread, err = q.reviews.CountDocEditsUnread(ctx, r.ID); err != nil {
		return 0, 0, err
	}
	untold, err = q.reviews.CountDocEditsUntold(ctx, r.ID)
	return unread, untold, err
}

// MarkDocEditsPickedUp records that the review's agent picked up the given edits, and returns the ids of
// those that weren't picked up before. Ids of other reviews' edits and unknown ids are ignored, so an
// edit saved after the agent's read stays unread.
func (s *Store) MarkDocEditsPickedUp(ctx context.Context, handle string, ids []int64) ([]int64, error) {
	var marked []int64
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		now := nullMS(s.now())
		for _, id := range ids {
			n, err := q.reviews.MarkDocEditPickedUp(ctx, reviewsdb.MarkDocEditPickedUpParams{PickedUpAt: now, ID: id, ReviewID: r.ID})
			if err != nil {
				return err
			}
			if n > 0 {
				marked = append(marked, id)
			}
		}
		return nil
	})
	return marked, err
}

// MarkDocEditsTold records that the owner told the agent about the review's edits it hasn't picked up
// and wasn't told about yet, and returns how many those were.
func (s *Store) MarkDocEditsTold(ctx context.Context, handle string) (int64, error) {
	var n int64
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		n, err = q.reviews.MarkDocEditsTold(ctx, reviewsdb.MarkDocEditsToldParams{ToldAt: nullMS(s.now()), ReviewID: r.ID})
		return err
	})
	return n, err
}

func docEdits(rows []reviewsdb.ListDocEditsRow) []DocEdit {
	out := make([]DocEdit, len(rows))
	for i, row := range rows {
		out[i] = DocEdit{
			ID:         row.ID,
			Before:     row.BeforeVersion,
			After:      row.AfterVersion,
			Start:      row.RangeStart,
			End:        row.RangeEnd,
			NewBytes:   row.NewBytes,
			Device:     DeviceRef{ID: row.DeviceID.String, Description: row.DeviceDescription.String},
			SavedAt:    fromMS(row.RecordedAt),
			PickedUpAt: fromNullMS(row.PickedUpAt),
			ToldAt:     fromNullMS(row.ToldAt),
		}
	}
	return out
}
