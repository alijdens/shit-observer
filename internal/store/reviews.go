package store

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
)

// UnusedReviewLifetime is how long a review nobody uses is kept, ended or not.
const UnusedReviewLifetime = 30 * 24 * time.Hour

// BackupLifetime is how long the copy of the database taken before migrating it is kept: long enough to
// notice a bad release, not a history.
const BackupLifetime = 24 * time.Hour

// SweepInterval is how often the daemon deletes unused reviews, old deliveries and old backups. Much
// shorter than BackupLifetime, so a backup outlives it by little. Only a test sets it.
var SweepInterval = time.Hour

// handleTries is how many handles CreateReview tries: with 40 random bits, several taken in a row mean
// the generator is broken.
const handleTries = 5

// Review is a doc shared by an agent session. There is deliberately no way to list reviews but a
// session's, by its label: agents aren't told of other sessions' reviews.
type Review struct {
	// Handle is the review's id, unique in the instance; it needn't be unguessable.
	Handle  string
	RootDir string
	// DocPath is the shared doc's path from RootDir, or its absolute real path when it's outside it.
	DocPath string
	// AgentConnection is the agent connection the review belongs to.
	AgentConnection string
	CreatedAt       time.Time
	// EndedAt is zero while an agent is connected to the review.
	EndedAt    time.Time
	LastUsedAt time.Time
	// Revision is the revision of the review's last event, 0 before the first.
	Revision int64
	// Listening tells whether an agent is waiting for comments.
	Listening bool
	// AgentWarning is set while the agent's integration is of another version than the daemon.
	AgentWarning string
	// AgentName is the agent's name the owner sees on its comments, as the harness integration gave it;
	// empty when it gave none.
	AgentName string
	// SessionLabel is the harness session the review was shared from, which its hooks find it by; empty
	// when none labelled it.
	SessionLabel string
	// DocUnavailable says why the shared doc can't be read, while it can't; empty otherwise.
	DocUnavailable string
}

// Ended tells whether no agent is connected to the review: its session or connection ended, and no agent
// operation took it up since. It stays open to every operation.
func (r Review) Ended() bool { return !r.EndedAt.IsZero() }

// NewReview is what sharing a doc records.
type NewReview struct {
	RootDir         string
	DocPath         string
	AgentConnection string
	AgentWarning    string
	AgentName       string
	// SessionLabel is the harness session it is shared from, empty for none.
	SessionLabel string
}

// CreateReview creates an open review with a handle no other review has.
func (s *Store) CreateReview(ctx context.Context, n NewReview) (Review, error) {
	now := fromMS(ms(s.now()))
	r := Review{
		RootDir:         n.RootDir,
		DocPath:         n.DocPath,
		AgentConnection: n.AgentConnection,
		AgentWarning:    n.AgentWarning,
		AgentName:       n.AgentName,
		SessionLabel:    n.SessionLabel,
		CreatedAt:       now,
		LastUsedAt:      now,
	}
	for try := 1; ; try++ {
		r.Handle = s.newHandle()
		err := s.queries(ctx).reviews.InsertReview(ctx, reviewsdb.InsertReviewParams{
			Handle:          r.Handle,
			RootDir:         r.RootDir,
			DocPath:         r.DocPath,
			AgentConnection: r.AgentConnection,
			AgentWarning:    r.AgentWarning,
			AgentName:       r.AgentName,
			SessionLabel:    nullString(r.SessionLabel, r.SessionLabel != ""),
			CreatedAt:       ms(now),
			LastUsedAt:      ms(now),
		})
		if err == nil {
			return r, nil
		}
		// The handle is the only unique column an insert chooses.
		var e *sqlite.Error
		if try == handleTries || !errors.As(err, &e) || e.Code() != sqlite3.SQLITE_CONSTRAINT_UNIQUE {
			return Review{}, err
		}
	}
}

// Review returns the review with handle, or ErrNotFound.
func (s *Store) Review(ctx context.Context, handle string) (Review, error) {
	row, err := getReview(ctx, s.queries(ctx), handle)
	if err != nil {
		return Review{}, err
	}
	return Review{
		Handle:          row.Handle,
		RootDir:         row.RootDir,
		DocPath:         row.DocPath,
		AgentConnection: row.AgentConnection,
		CreatedAt:       fromMS(row.CreatedAt),
		EndedAt:         fromNullMS(row.EndedAt),
		LastUsedAt:      fromMS(row.LastUsedAt),
		Revision:        row.Revision,
		Listening:       row.Listening,
		AgentWarning:    row.AgentWarning,
		AgentName:       row.AgentName,
		SessionLabel:    row.SessionLabel.String,
		DocUnavailable:  row.DocUnavailable.String,
	}, nil
}

// SetSessionLabel labels the review with the harness session label, replacing any label it had; an empty
// label removes it. The label grants nothing, so setting it is no use of the review: it records no event
// and leaves when the review was last used alone. It
// returns ErrNotFound for an unknown review.
func (s *Store) SetSessionLabel(ctx context.Context, handle, label string) error {
	n, err := s.queries(ctx).reviews.SetSessionLabel(ctx, reviewsdb.SetSessionLabelParams{Label: nullString(label, label != ""), Handle: handle})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// OpenReviewsOfSession returns the handles of the reviews labelled with the harness session that haven't
// ended, oldest first; none for an empty session.
func (s *Store) OpenReviewsOfSession(ctx context.Context, session string) ([]string, error) {
	if session == "" {
		return nil, nil
	}
	return s.queries(ctx).reviews.ListOpenReviewsOfSession(ctx, nullString(session, true))
}

// TouchReview records that a device or an agent used the review now. Operations that change a
// review, Threads and CommentsNotPickedUp record it themselves; whoever serves another read to a
// device or an agent calls this.
func (s *Store) TouchReview(ctx context.Context, handle string) error {
	return s.tx(ctx, func(q queries) error {
		_, err := s.useReview(ctx, q, handle)
		return err
	})
}

// EndReview records that no agent is connected to the review; it changes nothing else.
// It reports whether the review ended now: ending an ended
// review does nothing.
func (s *Store) EndReview(ctx context.Context, handle string) (bool, error) {
	var ended bool
	err := s.tx(ctx, func(q queries) error {
		row, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		n, err := q.reviews.EndReview(ctx, reviewsdb.EndReviewParams{EndedAt: nullMS(s.now()), ID: row.ID})
		ended = n > 0
		return err
	})
	return ended, err
}

// ConnectReview records that an agent is connected to the review again, undoing EndReview, and reports
// whether it was ended. The review keeps its agent connection.
func (s *Store) ConnectReview(ctx context.Context, handle string) (bool, error) {
	var connected bool
	err := s.tx(ctx, func(q queries) error {
		row, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		n, err := q.reviews.ConnectReview(ctx, row.ID)
		connected = n > 0
		return err
	})
	return connected, err
}

// OpenReviewsOfAgent returns the handles of the reviews of the agent connection that haven't ended,
// oldest first.
func (s *Store) OpenReviewsOfAgent(ctx context.Context, conn string) ([]string, error) {
	return s.queries(ctx).reviews.ListOpenReviewsOfAgent(ctx, conn)
}

// AgentsWithOpenReviews returns the agent connections that have reviews that haven't ended.
func (s *Store) AgentsWithOpenReviews(ctx context.Context) ([]string, error) {
	return s.queries(ctx).reviews.ListAgentsWithOpenReviews(ctx)
}

// DeleteReview deletes the review with all its threads, placements and comments.
func (s *Store) DeleteReview(ctx context.Context, handle string) error {
	n, err := s.queries(ctx).reviews.DeleteReview(ctx, handle)
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// DeletedReview is a review the sweeps deleted.
type DeletedReview struct {
	Handle string
	// Revision is the review's revision when it was deleted.
	Revision int64
	// Guests are the keys of the guests of its share, wherever they stood, whose open connections are still open.
	Guests [][]byte
}

// WithReviewsDeleted has the sweeps call f with the reviews they deleted.
func WithReviewsDeleted(f func([]DeletedReview)) Option {
	return func(s *Store) { s.reviewsDeleted = f }
}

// DeleteUnusedReviews deletes the reviews, open or ended, last used more than UnusedReviewLifetime
// ago, and returns how many.
func (s *Store) DeleteUnusedReviews(ctx context.Context) (int64, error) {
	since := ms(s.now().Add(-UnusedReviewLifetime))
	var deleted []DeletedReview
	err := s.tx(ctx, func(q queries) error {
		// Read first: they go with their reviews.
		guests, err := q.shares.ListGuestKeysOfReviewsUnusedSince(ctx, since)
		if err != nil {
			return err
		}
		keys := map[string][][]byte{}
		for _, g := range guests {
			keys[g.Handle] = append(keys[g.Handle], g.StaticKey)
		}
		rows, err := q.reviews.DeleteReviewsUnusedSince(ctx, since)
		if err != nil {
			return err
		}
		for _, r := range rows {
			deleted = append(deleted, DeletedReview{Handle: r.Handle, Revision: r.Revision, Guests: keys[r.Handle]})
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	if len(deleted) > 0 && s.reviewsDeleted != nil {
		s.reviewsDeleted(deleted)
	}
	return int64(len(deleted)), nil
}

// RunSweeps deletes unused reviews, old deliveries, handled or unacknowledged, and old backups, now and
// on every tick, until ctx is canceled. A failed sweep is logged and tried again on the next tick.
func (s *Store) RunSweeps(ctx context.Context, tick <-chan time.Time) {
	for {
		for _, sweep := range []struct {
			what string
			run  func(context.Context) (int64, error)
		}{
			{"unused reviews", s.DeleteUnusedReviews},
			{"old handled deliveries", s.DeleteOldHandledDeliveries},
			{"old unacknowledged deliveries", s.DeleteOldOutboundDeliveries},
			{"old backups", s.DeleteOldBackups},
		} {
			n, err := sweep.run(ctx)
			switch {
			case ctx.Err() != nil:
				return
			case err != nil:
				slog.Error("deleting "+sweep.what, "err", err)
			case n > 0:
				slog.Info("deleted "+sweep.what, "count", n)
			}
		}
		if s.swept != nil {
			s.swept()
		}
		select {
		case <-ctx.Done():
			return
		case <-tick:
		}
	}
}

func getReview(ctx context.Context, q queries, handle string) (reviewsdb.Review, error) {
	row, err := q.reviews.GetReview(ctx, handle)
	if errors.Is(err, sql.ErrNoRows) {
		return reviewsdb.Review{}, ErrNotFound
	}
	return row, err
}

// useReview looks up the review and records that it was used now.
func (s *Store) useReview(ctx context.Context, q queries, handle string) (reviewsdb.Review, error) {
	row, err := getReview(ctx, q, handle)
	if err != nil {
		return reviewsdb.Review{}, err
	}
	return row, q.reviews.TouchReview(ctx, reviewsdb.TouchReviewParams{LastUsedAt: ms(s.now()), ID: row.ID})
}
