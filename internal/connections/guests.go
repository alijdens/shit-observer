package connections

import (
	"context"
	"errors"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/store"
)

// A guest is a browser that isn't paired and that the owner let into a shared review.

// Guests handles what guests send: Serve and Guard are a Handler and a Guard for their connections. They come
// together, so that neither can be the owner's.
type Guests interface {
	Serve(ctx context.Context, c *GuestConn, m *anypb.Any, delivery string) (reply proto.Message, err error)
	Guard(ctx context.Context, c *GuestConn, m *anypb.Any, handle func(ctx context.Context) error) error
}

// WithGuests accepts guests who are in, and has g handle what they send. Without it a guest is refused as a
// browser that isn't paired.
func WithGuests(g Guests) Option {
	return func(r *Registry) { r.guests = g }
}

// GuestConn is an open connection from a guest. One connection can serve every shared review the guest is in,
// so it says who the guest is only for a review it is asked about. It is no Conn, so it can't be taken for the
// owner's, and gets nothing that is broadcast to the owner's.
type GuestConn struct {
	*link
	st *store.Store
	// reviews are the shared reviews the guest was in when its last message came, which only the goroutine that
	// handles its messages reads.
	reviews []string
}

// In returns the guest that the connection's browser is of the review, or store.ErrNotFound unless it is in
// now, as store.GuestIn: in the transaction ctx carries, if any.
func (c *GuestConn) In(ctx context.Context, review string) (store.Guest, error) {
	return c.st.GuestIn(ctx, []byte(c.peer.key), review)
}

// EndShare ends the review's share, with every guest of it, and reports whether it was shared. Once that
// commits, with the store transaction ctx carries if any, it closes every open connection of those guests: one
// connection can follow several reviews, so each connects again for those it is still in.
// Deleting the review ends its share too, but tells nobody whose connections to close: call this first, in the
// same transaction, or read the keys and give them to CloseGuests.
func (r *Registry) EndShare(ctx context.Context, review string) (bool, error) {
	return r.endGuests(ctx, func(ctx context.Context, st *store.Store) ([][]byte, bool, error) {
		keys, err := st.EndShare(ctx, review)
		if errors.Is(err, store.ErrNotFound) {
			return nil, false, nil
		}
		return keys, err == nil, err
	})
}

// EndGuest ends the guest that the browser with key is of the review, or of every review when review is
// empty, and reports whether there was one. It closes the browser's connections as EndShare does.
func (r *Registry) EndGuest(ctx context.Context, key []byte, review string) (bool, error) {
	return r.endGuests(ctx, func(ctx context.Context, st *store.Store) ([][]byte, bool, error) {
		ended, err := st.EndGuest(ctx, key, review)
		return [][]byte{key}, ended, err
	})
}

// CloseGuests closes the open connections of the guests with keys, once the store ended them.
func (r *Registry) CloseGuests(keys [][]byte) {
	if len(keys) > 0 {
		r.closePeers(guestPeers(keys)...)
	}
}

func guestPeers(keys [][]byte) []peer {
	peers := make([]peer, len(keys))
	for i, k := range keys {
		peers[i] = guestPeer(k)
	}
	return peers
}

// endGuests runs end in a transaction, and once it commits closes the connections of the guests whose keys
// it returns, if it ended any.
func (r *Registry) endGuests(ctx context.Context, end func(context.Context, *store.Store) (keys [][]byte, ended bool, err error)) (bool, error) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return false, ErrNotOpen
	}
	var ended bool
	err := st.Tx(ctx, func(ctx context.Context) error {
		var keys [][]byte
		var err error
		if keys, ended, err = end(ctx, st); err != nil || !ended {
			return err
		}
		// A connection being accepted meanwhile either looked its key up before the commit, and looks it up
		// again to register, or finds the guest gone.
		st.OnCommit(ctx, func() { r.CloseGuests(keys) })
		return nil
	})
	if err != nil {
		return false, err
	}
	return ended, nil
}
