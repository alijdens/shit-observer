// Package joining serves the joins of browsers that opened a share link: a handshake that proves the browser
// holds the link's secret and its own key, one question and its answer.
package joining

import (
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/alijdens/shit-observer/internal/channel"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

const (
	// maxJoins and maxJoinsPerShare bound the joins in progress, so that whoever holds one link can't stop the
	// joins of another.
	maxJoins         = 8
	maxJoinsPerShare = 3
	// joinTimeout bounds a whole join over its connection, and how long one Check let through counts before its
	// connection opens: the relay forgets it by then.
	joinTimeout = 10 * time.Second
)

// errNotOpen means the service isn't open yet, or was closed.
var errNotOpen = errors.New("joining not open")

// Reviews is what browsers join.
type Reviews interface {
	// ShareSecret returns the secret of the live share a link names linkID, or an error when there is none.
	ShareSecret(ctx context.Context, linkID []byte) ([]byte, error)
	// Join returns where the browser with key stands with the share a link names linkID, once it asked to be let in
	// under name, unless name is empty; or an error when that share is no more. The browser has proven that it holds
	// the share's secret and its key.
	Join(ctx context.Context, linkID, key []byte, name string) (*channelv1.JoinAnswer, error)
}

// Service serves joins. Its errors, which are logged, tell nothing of the share, its link or who joins. Its
// methods are safe for concurrent use.
type Service struct {
	reviews Reviews

	mu  sync.Mutex
	key *ecdh.PrivateKey
	ctx context.Context
	// open are the joins being served, and expected those Check let through that didn't open yet, with when each
	// stops counting: both by the share's id.
	open     map[string]int
	expected map[string][]time.Time
	serving  sync.WaitGroup
}

// New returns a service of joins into the shares of reviews.
func New(reviews Reviews) *Service {
	return &Service{reviews: reviews, open: map[string]int{}, expected: map[string][]time.Time{}}
}

// Open starts serving joins for the instance whose static key is key; ctx bounds every connection.
func (s *Service) Open(ctx context.Context, key *ecdh.PrivateKey) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.key, s.ctx = key, ctx
}

// Close stops serving joins, and waits until every Serve has returned, or until ctx ends. The ctx Open got must
// have ended, which ends the connections.
func (s *Service) Close(ctx context.Context) error {
	s.mu.Lock()
	s.key = nil
	s.mu.Unlock()
	served := make(chan struct{})
	go func() {
		s.serving.Wait()
		close(served)
	}()
	select {
	case <-served:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("joins still open: %w", ctx.Err())
	}
}

// Check is a relay.Check of the joins: it refuses one whose first message can't be read or names no live share,
// without an answer, so nobody learns whether a share exists, and one over a limit with an answer that says so.
// One it lets through counts as in progress from then on.
func (s *Service) Check(ctx context.Context, first []byte) (answer []byte, err error) {
	s.mu.Lock()
	key := s.key
	s.mu.Unlock()
	if key == nil {
		return nil, errNotOpen
	}
	r, secret, err := s.read(ctx, key, first)
	if err != nil {
		return nil, err
	}
	if s.expect(string(r.Hello.GetShare())) {
		return nil, nil
	}
	if answer, err = r.Busy(secret); err != nil {
		return nil, err
	}
	return answer, channel.ErrBusy
}

// Serve runs a join over t, until the browser has its answer.
func (s *Service) Serve(t channel.Transport) error {
	defer t.Close()
	s.mu.Lock()
	life, key := s.ctx, s.key
	if key == nil {
		s.mu.Unlock()
		return errNotOpen
	}
	s.serving.Add(1)
	s.mu.Unlock()
	defer s.serving.Done()
	ctx, cancel := context.WithTimeout(life, joinTimeout)
	defer cancel()

	first, err := t.Receive(ctx)
	if err != nil {
		return err
	}
	// Read again, since the share may have stopped since Check.
	r, secret, err := s.read(ctx, key, first)
	if err != nil {
		return err
	}
	share := string(r.Hello.GetShare())
	if !s.enter(share) {
		busy, err := r.Busy(secret)
		if err != nil {
			return err
		}
		return errors.Join(channel.ErrBusy, t.Send(ctx, busy))
	}
	defer s.leave(share)
	session, err := r.Answer(ctx, t, secret)
	if err != nil {
		return err
	}
	// The first message may be a recorded one: only this one shows who joins.
	m, err := session.Receive(ctx)
	if err != nil {
		return err
	}
	var q channelv1.JoinQuestion
	if err := m.UnmarshalTo(&q); err != nil {
		return errors.New("the browser sent something other than its question")
	}
	answer, err := s.reviews.Join(ctx, r.Hello.GetShare(), r.BrowserKey, q.GetName())
	if err != nil {
		return fmt.Errorf("answering a join: %w", err)
	}
	return session.Send(ctx, answer)
}

// read reads a join's first message, and returns it with the secret of the live share it names.
func (s *Service) read(ctx context.Context, key *ecdh.PrivateKey, first []byte) (*channel.JoinRequest, []byte, error) {
	r, err := channel.ReadJoin(key, first)
	if err != nil {
		return nil, nil, err
	}
	secret, err := s.reviews.ShareSecret(ctx, r.Hello.GetShare())
	if err != nil {
		return nil, nil, fmt.Errorf("looking up the share a browser joins: %w", err)
	}
	return r, secret, nil
}

// expect counts a join into share that the relay is about to be dialled back for, until it enters or
// joinTimeout passes, and reports whether there was room.
func (s *Service) expect(share string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if !s.room(now, share) {
		return false
	}
	s.expected[share] = append(s.expected[share], now.Add(joinTimeout))
	return true
}

// enter counts a join into share until leave, in the place of one expected if there is one, and reports whether
// there was room.
func (s *Service) enter(share string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.forgetExpected(now)
	if due := s.expected[share]; len(due) > 0 {
		s.setExpected(share, due[1:])
	} else if !s.room(now, share) {
		return false
	}
	s.open[share]++
	return true
}

func (s *Service) leave(share string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.open[share]--; s.open[share] == 0 {
		delete(s.open, share)
	}
}

// room reports whether one more join into share may be in progress. s.mu is held.
func (s *Service) room(now time.Time, share string) bool {
	s.forgetExpected(now)
	all := 0
	for _, n := range s.open {
		all += n
	}
	for _, due := range s.expected {
		all += len(due)
	}
	return all < maxJoins && s.open[share]+len(s.expected[share]) < maxJoinsPerShare
}

// forgetExpected stops counting the expected joins that didn't open in time. s.mu is held.
func (s *Service) forgetExpected(now time.Time) {
	for share, due := range s.expected {
		for len(due) > 0 && !due[0].After(now) {
			due = due[1:]
		}
		s.setExpected(share, due)
	}
}

// setExpected keeps no entry for a share with none expected. s.mu is held.
func (s *Service) setExpected(share string, due []time.Time) {
	if len(due) == 0 {
		delete(s.expected, share)
		return
	}
	s.expected[share] = due
}
