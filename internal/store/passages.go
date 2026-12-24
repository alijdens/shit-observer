package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/alijdens/shit-observer/internal/store/internal/threadsdb"
)

// Position is where a passage is in a version of its file. Start and End are zero when it's detached.
type Position struct {
	Version int64
	Start   int64
	End     int64
	State   PlacementState
	// LostAt is a Placement's.
	LostAt *int64
}

// Passage is a passage of a file of a review that comments link by its id. It belongs to the review, not to
// the comment that made it.
type Passage struct {
	ID   int64
	File int64
	// Quote is the text it was made on, which its state is stated against.
	Quote string
	// Position is where it is in its file's latest version.
	Position
	// Last is its latest position with a range, Position itself unless it's detached, which it is placed
	// from in a later version.
	Last Position
}

// CreatePassage keeps the passage a anchors in a file of the review, placed there. It returns ErrNotFound for
// a file the review doesn't hold.
func (s *Store) CreatePassage(ctx context.Context, handle string, file int64, a Anchor) (Passage, error) {
	at := Position{Version: a.Version, Start: a.Start, End: a.End, State: Unchanged}
	p := Passage{File: file, Quote: a.Quote, Position: at, Last: at}
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := fileInReview(ctx, q, r.ID, file); err != nil {
			return err
		}
		p.ID, err = q.threads.InsertPassage(ctx, threadsdb.InsertPassageParams{
			ReviewID: r.ID, File: file, Quote: a.Quote, Version: a.Version, RangeStart: a.Start, RangeEnd: a.End,
		})
		return err
	})
	return p, err
}

// SetPassagePosition records where a passage of the review is in its file's latest version. A detached one
// keeps the last range it had.
func (s *Store) SetPassagePosition(ctx context.Context, handle string, id int64, at Position) error {
	return s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		var n int64
		if at.State == Detached {
			var lostAt sql.NullInt64
			if at.LostAt != nil {
				lostAt = sql.NullInt64{Int64: *at.LostAt, Valid: true}
			}
			n, err = q.threads.DetachPassage(ctx, threadsdb.DetachPassageParams{Version: at.Version, LostAt: lostAt, ID: id, ReviewID: r.ID})
		} else {
			n, err = q.threads.PlacePassage(ctx, threadsdb.PlacePassageParams{
				Version: at.Version, State: string(at.State), RangeStart: at.Start, RangeEnd: at.End, ID: id, ReviewID: r.ID,
			})
		}
		if err == nil && n == 0 {
			return ErrNotFound
		}
		return err
	})
}

// Passage returns a passage of the review, on any of its files, or ErrNotFound.
func (s *Store) Passage(ctx context.Context, handle string, id int64) (Passage, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return Passage{}, err
	}
	row, err := q.threads.GetPassage(ctx, threadsdb.GetPassageParams{ID: id, ReviewID: r.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return Passage{}, ErrNotFound
	}
	if err != nil {
		return Passage{}, err
	}
	return passage(row), nil
}

// Passages lists the passages of a file of the review, oldest first.
func (s *Store) Passages(ctx context.Context, handle string, file int64) ([]Passage, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.threads.ListPassages(ctx, threadsdb.ListPassagesParams{ReviewID: r.ID, File: file})
	if err != nil {
		return nil, err
	}
	out := make([]Passage, len(rows))
	for i, row := range rows {
		out[i] = passage(row)
	}
	return out, nil
}

func passage(row threadsdb.Passage) Passage {
	p := Passage{
		ID:       row.ID,
		File:     row.File,
		Quote:    row.Quote,
		Position: Position{Version: row.DocVersion, State: PlacementState(row.State)},
		// Its state there isn't kept once it's detached. It's left empty, never Detached, which placing
		// it reads as a passage with no range to search from.
		Last: Position{Version: row.PlacedVersion, Start: row.RangeStart, End: row.RangeEnd},
	}
	if p.State != Detached {
		p.Start, p.End = row.RangeStart, row.RangeEnd
		p.Last = p.Position
	} else if row.LostAt.Valid {
		p.LostAt = &row.LostAt.Int64
	}
	return p
}
