// Package connections accepts channels from the browsers paired with the instance, and from the guests of
// its shared reviews, over any transport and keeps track of the open ones, so other code can reach a device,
// or every device subscribed to a review, without knowing how it is connected.
// A paired browser's connection is a Conn and a guest's a
// GuestConn, each with handlers of its own, so that what serves the owner can't be given a guest.
package connections

import (
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/store"
)

// handshakeTimeout bounds how long a transport may stay open before the device proves it is there: the
// handshake, then its first sealed message.
const handshakeTimeout = 10 * time.Second

// sendTimeout bounds each message a connection's writer sends, so a device that stopped reading is cut
// off, and resumes from its revision when it reconnects.
const sendTimeout = 10 * time.Second

// The deliveries of one paired browser are handled at most commandRate a second after a burst of
// commandBurst, across its connections and reconnects. Past that they wait, never refused, so an outbox
// sent after days offline arrives whole, only slower.
const (
	commandRate  = 5
	commandBurst = 30
)

var (
	// ErrNotOpen means the registry isn't accepting connections: it isn't open yet, or was closed.
	ErrNotOpen = errors.New("connections registry not open")
	// ErrNotConnected means the device has no open connection.
	ErrNotConnected = errors.New("device not connected")
	// ErrNotPaired means the device's static key is neither a paired browser's nor that of a guest who is in.
	ErrNotPaired = fmt.Errorf("%w: not paired", channel.ErrUntrusted)
)

// Handler handles a message a paired browser sent, and returns what to answer, if anything. A connection's
// messages are handled one at a time, in the order they were sent: the next one isn't read until
// Handler returns. ctx ends with the registry.
//
// A message sent as it is has delivery empty, and its reply goes back on c. A message the device sent
// as a delivery (Deliver's counterpart) has its id as delivery and is handled once: within a store
// transaction ctx carries, which records it as handled with the reply, and acknowledged once that
// commits, with the reply in the acknowledgement, the same on every resend. Handler returns an error
// only when the message wasn't handled and may be on a resend; the error ends the connection, so no
// later message is handled before it.
type Handler func(ctx context.Context, c *Conn, m *anypb.Any, delivery string) (reply proto.Message, err error)

// Guard runs handle, which handles the delivery from c whose message is m in its store transaction, with
// what m needs held around that transaction, and returns handle's error. It runs for a delivery not
// handled yet, once the device's turn came: a resend is only acknowledged. It calls handle at most once,
// outside any store transaction, with ctx or one derived from it, which reaches the Handler.
type Guard func(ctx context.Context, c *Conn, m *anypb.Any, handle func(ctx context.Context) error) error

// Option configures a Registry.
type Option func(*Registry)

// WithGuard has g run each delivery's handling.
func WithGuard(g Guard) Option {
	return func(r *Registry) { r.guard = g }
}

// Registry accepts connections from the paired browsers and the guests, and keeps the open ones. Its methods are safe
// for concurrent use.
type Registry struct {
	handle           Handler
	guard            Guard
	guests           Guests
	handshakeTimeout time.Duration
	// sendTimeout is a time.Duration, which tests shorten once a connection is up.
	sendTimeout atomic.Int64

	mu     sync.Mutex
	open   bool
	key    *ecdh.PrivateKey
	st     *store.Store
	ctx    context.Context
	cancel context.CancelFunc
	conns  map[*link]struct{}
	// budgets holds the budget the open connections of each peer share.
	budgets map[peer]*budget
	// browserQueuedBytes is each budget's limit, which tests lower before connecting.
	browserQueuedBytes int64
	// removals counts removals of browsers and endings of guests, so a connection whose key was looked up
	// before one looks it up again before registering, rather than register after it closed the others.
	removals uint64
	// turns paces the deliveries of each paired browser with an open connection or that had one, until it is
	// removed.
	turns       map[peer]*turns
	guestLimits *guestLimits
	serving     sync.WaitGroup
	// sharingEnded, when set, is OnSharingEnded's.
	sharingEnded func(context.Context, store.EndedSharing) error
}

// New returns a registry that passes devices' messages to handle. With a nil handle it drops them, and
// refuses deliveries, since nothing would persist them.
func New(handle Handler, opts ...Option) *Registry {
	r := &Registry{
		handle:             handle,
		handshakeTimeout:   handshakeTimeout,
		conns:              map[*link]struct{}{},
		budgets:            map[peer]*budget{},
		browserQueuedBytes: maxBrowserQueuedBytes,
		turns:              map[peer]*turns{},
		guestLimits:        newGuestLimits(),
	}
	for _, o := range opts {
		o(r)
	}
	r.sendTimeout.Store(int64(sendTimeout))
	return r
}

// Open starts accepting connections to the instance whose key st holds, from the browsers paired in st and
// the guests in its shares.
// ctx bounds every connection's life.
func (r *Registry) Open(ctx context.Context, st *store.Store) error {
	key, err := st.InstanceKey(ctx)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.open {
		return errors.New("connections registry already open")
	}
	r.key, r.st = key, st
	r.ctx, r.cancel = context.WithCancel(ctx)
	r.open = true
	return nil
}

// Close stops accepting connections, closes the open ones, and waits until every Serve has returned, or
// until ctx ends.
func (r *Registry) Close(ctx context.Context) error {
	r.mu.Lock()
	if !r.open {
		r.mu.Unlock()
		return nil
	}
	r.open = false
	r.cancel()
	r.mu.Unlock()
	served := make(chan struct{})
	go func() {
		r.serving.Wait()
		close(served)
	}()
	select {
	case <-served:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("connections still open: %w", ctx.Err())
	}
}

// Serve runs the channel a device opens over t until it ends, and returns why: the handshake, then the
// device's messages, which go to the handler. The connection is registered only once its first message
// decrypts: until then the handshake may be a recorded one, replayed.
func (r *Registry) Serve(transport channel.Transport) error {
	r.mu.Lock()
	if !r.open {
		r.mu.Unlock()
		transport.Close()
		return ErrNotOpen
	}
	r.serving.Add(1)
	ctx, key, st, removals := r.ctx, r.key, r.st, r.removals
	r.mu.Unlock()
	defer r.serving.Done()

	t := &guestTransport{Transport: transport, limits: r.guestLimits, past: r.closeGuests}
	defer t.end(ctx)
	hctx, cancel := context.WithTimeout(ctx, r.handshakeTimeout)
	defer cancel()
	var who caller
	session, _, err := channel.Accept(hctx, t, key, func(ctx context.Context, deviceKey []byte) error {
		var err error
		if who, err = r.caller(ctx, st, deviceKey); err != nil {
			return err
		}
		return t.admit(who)
	})
	if err != nil {
		return err
	}
	defer session.Close()
	m, err := session.Receive(hctx)
	if err != nil {
		return err
	}
	cancel()
	c, who, err := r.register(ctx, st, session, t, who, removals)
	if err != nil {
		return err
	}
	written := make(chan struct{})
	go func() {
		defer close(written)
		c.write(ctx)
	}()
	defer func() {
		// Closed first, so its queue's bytes leave the budget before a new connection of the browser may
		// get another one.
		c.Close()
		r.unregister(c)
		<-written
	}()
	// Nothing is stored for a guest, so it is sent nothing kept for a paired browser that had its key.
	if !c.peer.guest {
		stop := r.serveBrowser(ctx, st, c, who.browser)
		defer stop()
	}
	for {
		if err := r.receive(ctx, st, c, m); err != nil {
			return err
		}
		if m, err = session.Receive(ctx); err != nil {
			return err
		}
	}
}

// serveBrowser records that browser, whose connection c is, connected, and sends it its deliveries until
// stop, which returns once nothing more is sent.
func (r *Registry) serveBrowser(ctx context.Context, st *store.Store, c *link, browser store.PairedBrowser) (stop func()) {
	if err := st.MarkBrowserSeen(ctx, browser.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		slog.Warn("recording when the browser was last seen", "err", err)
	}
	pushCtx, stopPush := context.WithCancel(ctx)
	pushed := make(chan struct{})
	go func() {
		defer close(pushed)
		r.push(pushCtx, st, c)
	}()
	return func() {
		stopPush()
		<-pushed
	}
}

// Answer is what the instance answers a device's first frame with no connection, as channel.Answer: no
// error for a paired browser or a guest who is in, whose handshake goes on over a connection; the handshake's
// response saying "not paired" and ErrNotPaired for any other key; the error alone otherwise, as for a guest when
// guests are at a limit. A guest it gives no error counts as connected from then on, for as long as the relay
// waits for its connection.
func (r *Registry) Answer(ctx context.Context, first []byte) ([]byte, error) {
	r.mu.Lock()
	open, key, st := r.open, r.key, r.st
	r.mu.Unlock()
	if !open {
		return nil, ErrNotOpen
	}
	return channel.Answer(ctx, key, first, func(ctx context.Context, deviceKey []byte) error {
		who, err := r.caller(ctx, st, deviceKey)
		if err != nil || !who.guest {
			return err
		}
		return r.guestLimits.expect(who.key)
	})
}

// peer is whom a connection is from. A key that was paired and is now a guest's, or the reverse, is another
// peer, so neither shares anything with the other.
type peer struct {
	guest bool
	// key is the static key.
	key string
	// browser is the paired browser's id, new each time a key is paired; empty for a guest.
	browser string
}

func browserPeer(b store.PairedBrowser) peer {
	return peer{key: string(b.StaticKey), browser: b.ID}
}

func guestPeer(key []byte) peer {
	return peer{guest: true, key: string(key)}
}

// caller is whom a static key belongs to, as the store has it.
type caller struct {
	peer
	// browser is the paired browser, unless the peer is a guest.
	browser store.PairedBrowser
}

// caller is whom the instance trusts staticKey as, by it alone: the
// browser paired with it, else a guest who is in, of some share; or ErrNotPaired.
func (r *Registry) caller(ctx context.Context, st *store.Store, staticKey []byte) (caller, error) {
	h, err := st.KeyHolder(ctx, staticKey)
	switch {
	case err != nil:
		return caller{}, err
	case h.Paired != nil:
		return caller{browserPeer(*h.Paired), *h.Paired}, nil
	case h.Guest && r.guests != nil:
		return caller{peer: guestPeer(staticKey)}, nil
	}
	return caller{}, ErrNotPaired
}

// register returns the connection of who over session, with its queue, sharing the budget of who's other
// connections, once it is among the open ones. When a browser was removed or a guest ended since who was
// looked up, which was at removals, it looks the key up again, has t admit whom it found, and returns them.
func (r *Registry) register(ctx context.Context, st *store.Store, session *channel.Session, t *guestTransport, who caller, removals uint64) (*link, caller, error) {
	for {
		r.mu.Lock()
		if !r.open {
			r.mu.Unlock()
			return nil, who, ErrNotOpen
		}
		if r.removals == removals {
			c := r.newLink(st, session, who)
			r.conns[c] = struct{}{}
			r.mu.Unlock()
			return c, who, nil
		}
		removals = r.removals
		r.mu.Unlock()
		var err error
		if who, err = r.caller(ctx, st, []byte(who.key)); err != nil {
			return nil, who, err
		}
		if err := t.admit(who); err != nil {
			return nil, who, err
		}
	}
}

// newLink makes who's connection, whose messages go to what serves who's kind and to nothing else. r.mu is
// held.
func (r *Registry) newLink(st *store.Store, session *channel.Session, who caller) *link {
	b := r.budgets[who.peer]
	if b == nil {
		b = &budget{limit: r.browserQueuedBytes}
		r.budgets[who.peer] = b
	}
	b.conns++
	l := &link{
		r: r, session: session, peer: who.peer, scopes: map[string]struct{}{}, kick: make(chan struct{}, 1),
		out: newQueue(b), done: make(chan struct{}),
	}
	if who.guest {
		c := &GuestConn{link: l, st: st}
		l.handle = func(ctx context.Context, m *anypb.Any, delivery string) (proto.Message, error) {
			return r.guests.Serve(ctx, c, m, delivery)
		}
		l.guard = func(ctx context.Context, m *anypb.Any, handle func(context.Context) error) error {
			return r.guests.Guard(ctx, c, m, handle)
		}
		l.deliveryHandled, l.handleDelivery = st.GuestDeliveryHandled, st.HandleGuestDelivery
		l.messageTurn, l.commandTurn = c.messageTurn, c.commandTurn
		return l
	}
	c := &Conn{link: l, browser: who.browser}
	if r.handle != nil {
		l.handle = func(ctx context.Context, m *anypb.Any, delivery string) (proto.Message, error) {
			return r.handle(ctx, c, m, delivery)
		}
	}
	if r.guard != nil {
		l.guard = func(ctx context.Context, m *anypb.Any, handle func(context.Context) error) error {
			return r.guard(ctx, c, m, handle)
		}
	}
	l.deliveryHandled, l.handleDelivery = st.DeliveryHandled, st.HandleDelivery
	if r.turns[who.peer] == nil {
		r.turns[who.peer] = &turns{}
	}
	l.turns, l.commandTurn = r.turns[who.peer], l.browserTurn
	return l
}

func (r *Registry) unregister(c *link) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.conns, c)
	b := c.out.budget
	b.conns--
	if b.conns == 0 {
		delete(r.budgets, c.peer)
	}
}

// SendToDevice queues m on every open connection of the browser whose static key is device, as
// Conn.Send does, and fails with ErrNotConnected when there is none.
func (r *Registry) SendToDevice(ctx context.Context, device []byte, m proto.Message) error {
	return sendAll(ctx, r.browserConns(device), m, ErrNotConnected)
}

// Broadcast queues m on every open connection of a paired browser subscribed to scope, once the store
// transaction ctx carries commits, or now if it carries none, so a device never hears of a change that was
// undone. It never waits: a connection whose queue has no room for m is closed, and its device resumes from
// its revision when it connects again.
func (r *Registry) Broadcast(ctx context.Context, scope string, m proto.Message) {
	r.broadcast(ctx, false, scope, m)
}

// BroadcastToGuests is Broadcast for the guests' connections subscribed to scope. The two never meet, whatever
// the scopes are named, so that nothing made for the owner reaches a guest.
func (r *Registry) BroadcastToGuests(ctx context.Context, scope string, m proto.Message) {
	r.broadcast(ctx, true, scope, m)
}

func (r *Registry) broadcast(ctx context.Context, guests bool, scope string, m proto.Message) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return
	}
	a, err := anypb.New(m)
	if err != nil {
		slog.Error("broadcasting", "scope", scope, "err", err)
		return
	}
	o := outbound{a, proto.Size(a)}
	// Queued within the commit hook, which runs those of transactions in the order they committed, so
	// every connection gets the events in that order.
	st.OnCommit(ctx, func() {
		for _, c := range r.find(func(c *link) bool {
			_, ok := c.scopes[scope]
			return ok && c.peer.guest == guests
		}) {
			c.event(o)
		}
	})
}

// Removed is what removing paired browsers did.
type Removed struct {
	Browsers []store.PairedBrowser
	// Sharing is what ended with them.
	Sharing store.EndedSharing
}

// RemoveBrowser unpairs the browser with id, drops the deliveries waiting for it and closes its open
// connections, or returns store.ErrNotFound. It is how a browser is removed while the registry
// is open: from then on the browser connects only once paired again. With it, in one transaction, every review
// stops being shared and nobody is always let in any more, since whoever held the browser could have read the
// links and let someone in.
func (r *Registry) RemoveBrowser(ctx context.Context, id string) (Removed, error) {
	return r.remove(ctx, func(ctx context.Context, st *store.Store) ([]store.PairedBrowser, error) {
		b, err := st.RemovePairedBrowser(ctx, id)
		return []store.PairedBrowser{b}, err
	})
}

// RemoveBrowsers is RemoveBrowser for every browser.
func (r *Registry) RemoveBrowsers(ctx context.Context) (Removed, error) {
	return r.remove(ctx, func(ctx context.Context, st *store.Store) ([]store.PairedBrowser, error) {
		return st.RemovePairedBrowsers(ctx)
	})
}

// remove is RemoveBrowser for the browsers unpair removes.
func (r *Registry) remove(ctx context.Context, unpair func(context.Context, *store.Store) ([]store.PairedBrowser, error)) (Removed, error) {
	r.mu.Lock()
	open, st, ended := r.open, r.st, r.sharingEnded
	r.mu.Unlock()
	if !open {
		return Removed{}, ErrNotOpen
	}
	var out Removed
	err := st.Tx(ctx, func(ctx context.Context) error {
		var err error
		if out.Browsers, err = unpair(ctx, st); err != nil {
			return err
		}
		if out.Sharing, err = st.EndSharing(ctx); err != nil {
			return err
		}
		peers := guestPeers(out.Sharing.Guests)
		for _, b := range out.Browsers {
			peers = append(peers, browserPeer(b))
		}
		st.OnCommit(ctx, func() { r.closePeers(peers...) })
		if ended == nil {
			return nil
		}
		return ended(ctx, out.Sharing)
	})
	if err != nil {
		return Removed{}, err
	}
	return out, nil
}

// OnSharingEnded has f called with the sharing that removing browsers ended, in the transaction that removes
// them, which f's error undoes. It is called before Open.
func (r *Registry) OnSharingEnded(f func(ctx context.Context, ended store.EndedSharing) error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sharingEnded = f
}

// closePeers closes the open connections of peers just removed, and forgets their turns.
func (r *Registry) closePeers(peers ...peer) {
	removed := map[peer]bool{}
	r.mu.Lock()
	for _, p := range peers {
		removed[p] = true
		delete(r.turns, p)
	}
	r.removals++
	r.mu.Unlock()
	for _, c := range r.find(func(c *link) bool { return removed[c.peer] }) {
		c.Close()
	}
}

// closeGuests closes every guest's connection.
func (r *Registry) closeGuests() {
	for _, c := range r.find(func(c *link) bool { return c.peer.guest }) {
		c.Close()
	}
}

// PairedBrowsers lists the paired browsers in the order they were first paired.
func (r *Registry) PairedBrowsers(ctx context.Context) ([]store.PairedBrowser, error) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return nil, ErrNotOpen
	}
	return st.PairedBrowsers(ctx)
}

// find returns the open connections match accepts. match runs with r.mu held.
func (r *Registry) find(match func(*link) bool) []*link {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []*link
	for c := range r.conns {
		if match(c) {
			out = append(out, c)
		}
	}
	return out
}

// browserConns are the open connections of the browser paired with key, and never a guest's.
func (r *Registry) browserConns(key []byte) []*link {
	return r.find(func(c *link) bool { return !c.peer.guest && c.peer.key == string(key) })
}

// sendAll sends m on conns concurrently, so a full queue doesn't hold up the others, and returns none
// when conns is empty.
func sendAll(ctx context.Context, conns []*link, m proto.Message, none error) error {
	if len(conns) == 0 {
		return none
	}
	errs := make([]error, len(conns))
	var wg sync.WaitGroup
	for i, c := range conns {
		wg.Go(func() { errs[i] = c.Send(ctx, m) })
	}
	wg.Wait()
	return errors.Join(errs...)
}

// link is an open connection, whoever it is from: what a Conn and a GuestConn share.
type link struct {
	r       *Registry
	session *channel.Session
	peer    peer
	// handle and guard are the Handler and the Guard of the peer's kind; nil when the registry has none.
	handle func(ctx context.Context, m *anypb.Any, delivery string) (proto.Message, error)
	guard  func(ctx context.Context, m *anypb.Any, handle func(context.Context) error) error
	// deliveryHandled and handleDelivery are the store's for the peer's kind.
	deliveryHandled func(ctx context.Context, sender []byte, id string) (bool, error)
	handleDelivery  func(ctx context.Context, sender []byte, id string, handle func(context.Context) ([]byte, error)) ([]byte, bool, error)
	// scopes are what the connection subscribed to; guarded by r.mu.
	scopes map[string]struct{}
	// kick wakes the connection's push when a delivery for its device was added.
	kick chan struct{}
	// messageTurn waits for the peer's turn to have any message handled, and commandTurn a delivery not handled
	// yet. A paired browser has no messageTurn.
	messageTurn, commandTurn func(ctx context.Context) error
	// turns paces the deliveries of a paired browser; nil for a guest.
	turns *turns
	// out holds what the instance sends on the connection, which write sends.
	out *queue
	// done is closed by Close.
	done      chan struct{}
	closeOnce sync.Once
}

// Done is closed once the connection was closed, from either end, possibly while its handler still runs.
func (c *link) Done() <-chan struct{} {
	return c.done
}

// Conn is an open connection from a paired browser.
type Conn struct {
	*link
	browser store.PairedBrowser
}

// Browser is the paired browser the connection is from, as it was when the connection opened.
func (c *Conn) Browser() store.PairedBrowser {
	return c.browser
}

// Send queues m for the device, after what was queued before, waiting for room while the queue is
// full: that holds back only a connection whose device isn't reading. It fails once the connection
// closes or ctx ends. A message that would take the browser's connections past the bytes they queue
// together closes the connection, with ErrOverBudget. A write that fails later closes the connection.
func (c *link) Send(ctx context.Context, m proto.Message) error {
	a, err := anypb.New(m)
	if err != nil {
		return err
	}
	select {
	case <-c.done:
		return ErrClosed
	default:
	}
	err = c.out.push(ctx, c.done, outbound{a, proto.Size(a)})
	if errors.Is(err, ErrOverBudget) {
		slog.Debug("closing a connection past its peer's queued bytes", "browser", c.peer.browser, "guest", c.peer.guest)
		c.Close()
	}
	return err
}

// event queues o without waiting, and closes the connection when o doesn't fit, in its queue or in its
// browser's budget.
func (c *link) event(o outbound) {
	select {
	case <-c.done:
		return
	default:
	}
	if !c.out.tryPush(o) {
		slog.Debug("closing a connection that fell behind on events", "browser", c.peer.browser, "guest", c.peer.guest)
		c.Close()
	}
}

// write sends the queued messages in order until the connection closes or ctx ends. One that fails, or
// takes longer than the send timeout, closes the connection.
func (c *link) write(ctx context.Context) {
	for {
		o, ok := c.out.next(c.done)
		if !ok {
			return
		}
		sctx, cancel := context.WithTimeout(ctx, time.Duration(c.r.sendTimeout.Load()))
		err := c.session.SendAny(sctx, o.m)
		cancel()
		if err != nil {
			c.Close()
			return
		}
		c.out.sent()
	}
}

// Close ends the connection, and drops what its queue holds.
func (c *link) Close() {
	c.closeOnce.Do(func() {
		close(c.done)
		c.out.close()
	})
	c.session.Close()
}

// Subscribe makes Broadcast to scope reach the connection, or BroadcastToGuests when it is a guest's. A scope
// is any string, such as a review's.
func (c *link) Subscribe(scope string) {
	c.r.mu.Lock()
	defer c.r.mu.Unlock()
	c.scopes[scope] = struct{}{}
}

// Unsubscribe undoes Subscribe.
func (c *link) Unsubscribe(scope string) {
	c.r.mu.Lock()
	defer c.r.mu.Unlock()
	delete(c.scopes, scope)
}
