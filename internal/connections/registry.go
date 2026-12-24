// Package connections accepts channels from the browsers paired with the instance over any transport and
// keeps track of the open ones, so other code can reach a device, or every device subscribed to a review,
// without knowing how it is connected.
package connections

import (
	"bytes"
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
	// ErrNotPaired means the device's static key isn't in the paired list.
	ErrNotPaired = fmt.Errorf("%w: not paired", channel.ErrUntrusted)
)

// Handler handles a message a device sent, and returns what to answer, if anything. A connection's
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

// Registry accepts connections from the paired browsers and keeps the open ones. Its methods are safe
// for concurrent use.
type Registry struct {
	handle           Handler
	guard            Guard
	handshakeTimeout time.Duration
	// sendTimeout is a time.Duration, which tests shorten once a connection is up.
	sendTimeout atomic.Int64

	mu     sync.Mutex
	open   bool
	key    *ecdh.PrivateKey
	st     *store.Store
	ctx    context.Context
	cancel context.CancelFunc
	conns  map[*Conn]struct{}
	// budgets holds the budget the open connections of each paired browser share, by the browser's id.
	budgets map[string]*budget
	// browserQueuedBytes is each budget's limit, which tests lower before connecting.
	browserQueuedBytes int64
	// removals counts removals of browsers, so a connection whose browser was looked up before one looks
	// it up again before registering, rather than register after the removal closed the others.
	removals uint64
	// turns paces the deliveries of each browser with an open connection or that had one, by static key,
	// until the browser is removed.
	turns   map[string]*turns
	serving sync.WaitGroup
}

// New returns a registry that passes devices' messages to handle. With a nil handle it drops them, and
// refuses deliveries, since nothing would persist them.
func New(handle Handler, opts ...Option) *Registry {
	r := &Registry{
		handle:             handle,
		handshakeTimeout:   handshakeTimeout,
		conns:              map[*Conn]struct{}{},
		budgets:            map[string]*budget{},
		browserQueuedBytes: maxBrowserQueuedBytes,
		turns:              map[string]*turns{},
	}
	for _, o := range opts {
		o(r)
	}
	r.sendTimeout.Store(int64(sendTimeout))
	return r
}

// Open starts accepting connections to the instance whose key st holds, from the browsers paired in st.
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
func (r *Registry) Serve(t channel.Transport) error {
	r.mu.Lock()
	if !r.open {
		r.mu.Unlock()
		t.Close()
		return ErrNotOpen
	}
	r.serving.Add(1)
	ctx, key, st, removals := r.ctx, r.key, r.st, r.removals
	r.mu.Unlock()
	defer r.serving.Done()

	hctx, cancel := context.WithTimeout(ctx, r.handshakeTimeout)
	defer cancel()
	var browser store.PairedBrowser
	session, _, err := channel.Accept(hctx, t, key, func(ctx context.Context, deviceKey []byte) error {
		var err error
		browser, err = pairedBrowser(ctx, st, deviceKey)
		return err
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
	c := &Conn{r: r, session: session, browser: browser, scopes: map[string]struct{}{}, kick: make(chan struct{}, 1), done: make(chan struct{})}
	if err := r.register(ctx, st, c, removals); err != nil {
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
	if err := st.MarkBrowserSeen(ctx, c.browser.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		slog.Warn("recording when the browser was last seen", "err", err)
	}
	pushCtx, stopPush := context.WithCancel(ctx)
	pushed := make(chan struct{})
	go func() {
		defer close(pushed)
		r.push(pushCtx, st, c)
	}()
	defer func() {
		stopPush()
		<-pushed
	}()
	for {
		if err := r.receive(ctx, st, c, m); err != nil {
			return err
		}
		if m, err = session.Receive(ctx); err != nil {
			return err
		}
	}
}

// Answer is what the instance answers a device's first frame with no connection, as channel.Answer: no
// error for a paired browser, whose handshake goes on over a connection; the handshake's response saying
// "not paired" and ErrNotPaired for a key that isn't; the error alone otherwise.
func (r *Registry) Answer(ctx context.Context, first []byte) ([]byte, error) {
	r.mu.Lock()
	open, key, st := r.open, r.key, r.st
	r.mu.Unlock()
	if !open {
		return nil, ErrNotOpen
	}
	return channel.Answer(ctx, key, first, func(ctx context.Context, deviceKey []byte) error {
		_, err := pairedBrowser(ctx, st, deviceKey)
		return err
	})
}

// pairedBrowser is the browser paired with staticKey, which the instance trusts by it alone,
// or ErrNotPaired.
func pairedBrowser(ctx context.Context, st *store.Store, staticKey []byte) (store.PairedBrowser, error) {
	b, err := st.PairedBrowser(ctx, staticKey)
	if errors.Is(err, store.ErrNotFound) {
		return store.PairedBrowser{}, ErrNotPaired
	}
	return b, err
}

// register gives c its queue, sharing the budget of its browser's other connections, and adds it to the
// open connections, unless its browser was removed since it was looked up, when removals removals had
// been made.
func (r *Registry) register(ctx context.Context, st *store.Store, c *Conn, removals uint64) error {
	for {
		r.mu.Lock()
		if !r.open {
			r.mu.Unlock()
			return ErrNotOpen
		}
		if r.removals == removals {
			b := r.budgets[c.browser.ID]
			if b == nil {
				b = &budget{limit: r.browserQueuedBytes}
				r.budgets[c.browser.ID] = b
			}
			b.conns++
			c.out = newQueue(b)
			r.conns[c] = struct{}{}
			k := string(c.browser.StaticKey)
			if r.turns[k] == nil {
				r.turns[k] = &turns{}
			}
			c.turns = r.turns[k]
			r.mu.Unlock()
			return nil
		}
		removals = r.removals
		r.mu.Unlock()
		b, err := pairedBrowser(ctx, st, c.browser.StaticKey)
		if err != nil {
			return err
		}
		c.browser = b
	}
}

func (r *Registry) unregister(c *Conn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.conns, c)
	b := c.out.budget
	b.conns--
	if b.conns == 0 {
		delete(r.budgets, c.browser.ID)
	}
}

// SendToDevice queues m on every open connection of the browser whose static key is device, as
// Conn.Send does, and fails with ErrNotConnected when there is none.
func (r *Registry) SendToDevice(ctx context.Context, device []byte, m proto.Message) error {
	return sendAll(ctx, r.find(func(c *Conn) bool { return bytes.Equal(c.browser.StaticKey, device) }), m, ErrNotConnected)
}

// Broadcast queues m on every open connection subscribed to scope, once the store transaction ctx
// carries commits, or now if it carries none, so a device never hears of a change that was undone. It
// never waits: a connection whose queue has no room for m is closed, and its device resumes from its
// revision when it connects again.
func (r *Registry) Broadcast(ctx context.Context, scope string, m proto.Message) {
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
		for _, c := range r.find(func(c *Conn) bool {
			_, ok := c.scopes[scope]
			return ok
		}) {
			c.event(o)
		}
	})
}

// RemoveBrowser unpairs the browser with id, drops the deliveries waiting for it and closes its open
// connections, and returns it, or store.ErrNotFound. It is how a browser is removed while the registry
// is open: from then on the browser connects only once paired again.
func (r *Registry) RemoveBrowser(ctx context.Context, id string) (store.PairedBrowser, error) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return store.PairedBrowser{}, ErrNotOpen
	}
	b, err := st.RemovePairedBrowser(ctx, id)
	if err != nil {
		return store.PairedBrowser{}, err
	}
	r.closeBrowsers([]store.PairedBrowser{b})
	return b, nil
}

// RemoveBrowsers unpairs every browser, drops the deliveries waiting for them and closes their open
// connections, and returns them.
func (r *Registry) RemoveBrowsers(ctx context.Context) ([]store.PairedBrowser, error) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return nil, ErrNotOpen
	}
	bs, err := st.RemovePairedBrowsers(ctx)
	if err != nil {
		return nil, err
	}
	r.closeBrowsers(bs)
	return bs, nil
}

// closeBrowsers closes the open connections of the browsers just removed, and forgets their turns.
func (r *Registry) closeBrowsers(bs []store.PairedBrowser) {
	ids := map[string]bool{}
	r.mu.Lock()
	for _, b := range bs {
		ids[b.ID] = true
		delete(r.turns, string(b.StaticKey))
	}
	r.removals++
	var removed []*Conn
	for c := range r.conns {
		if ids[c.browser.ID] {
			removed = append(removed, c)
		}
	}
	r.mu.Unlock()
	for _, c := range removed {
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
func (r *Registry) find(match func(*Conn) bool) []*Conn {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []*Conn
	for c := range r.conns {
		if match(c) {
			out = append(out, c)
		}
	}
	return out
}

// sendAll sends m on conns concurrently, so a full queue doesn't hold up the others, and returns none
// when conns is empty.
func sendAll(ctx context.Context, conns []*Conn, m proto.Message, none error) error {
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

// Conn is an open connection from a paired browser.
type Conn struct {
	r       *Registry
	session *channel.Session
	browser store.PairedBrowser
	// scopes are what the connection subscribed to; guarded by r.mu.
	scopes map[string]struct{}
	// kick wakes the connection's push when a delivery for its device was added.
	kick chan struct{}
	// turns paces the deliveries of the connection's browser; set by register.
	turns *turns
	// out holds what the instance sends on the connection, which write sends.
	out *queue
	// done is closed by Close.
	done      chan struct{}
	closeOnce sync.Once
}

// Done is closed once the connection was closed, from either end, possibly while its handler still runs.
func (c *Conn) Done() <-chan struct{} {
	return c.done
}

// Browser is the paired browser the connection is from, as it was when the connection opened.
func (c *Conn) Browser() store.PairedBrowser {
	return c.browser
}

// Send queues m for the device, after what was queued before, waiting for room while the queue is
// full: that holds back only a connection whose device isn't reading. It fails once the connection
// closes or ctx ends. A message that would take the browser's connections past the bytes they queue
// together closes the connection, with ErrOverBudget. A write that fails later closes the connection.
func (c *Conn) Send(ctx context.Context, m proto.Message) error {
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
		slog.Debug("closing a connection past its browser's queued bytes", "browser", c.browser.ID)
		c.Close()
	}
	return err
}

// event queues o without waiting, and closes the connection when o doesn't fit, in its queue or in its
// browser's budget.
func (c *Conn) event(o outbound) {
	select {
	case <-c.done:
		return
	default:
	}
	if !c.out.tryPush(o) {
		slog.Debug("closing a connection that fell behind on events", "browser", c.browser.ID)
		c.Close()
	}
}

// write sends the queued messages in order until the connection closes or ctx ends. One that fails, or
// takes longer than the send timeout, closes the connection.
func (c *Conn) write(ctx context.Context) {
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
func (c *Conn) Close() {
	c.closeOnce.Do(func() {
		close(c.done)
		c.out.close()
	})
	c.session.Close()
}

// Subscribe makes Broadcast to scope reach the connection. A scope is any string, such as a review's.
func (c *Conn) Subscribe(scope string) {
	c.r.mu.Lock()
	defer c.r.mu.Unlock()
	c.scopes[scope] = struct{}{}
}

// Unsubscribe undoes Subscribe.
func (c *Conn) Unsubscribe(scope string) {
	c.r.mu.Lock()
	defer c.r.mu.Unlock()
	delete(c.scopes, scope)
}
