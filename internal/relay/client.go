package relay

import (
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/url"
	"sync"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

// The instance's side of the relay: it keeps a control connection registered under its id, and dials
// back for each browser connection, so the daemon serves the browser's socket exactly as a loopback one.

const (
	// minBackoff and maxBackoff bound the wait before reconnecting after a drop, which doubles after
	// each failed attempt.
	minBackoff = time.Second
	maxBackoff = time.Minute
)

// Serve serves a browser's connection, of kind KindChannel, KindPairing or KindJoin, on the instance's
// dial-back c, from the browser at clientIP as the relay reports it. It owns c.
type Serve func(kind Kind, c *websocket.Conn, clientIP string)

// Check answers first, a browser's first message on a channel or join connection, as channel.Answer does:
// with no error, the instance dials back for the browser; otherwise it refuses it, handing it answer when
// there is one.
type Check func(ctx context.Context, first []byte) (answer []byte, err error)

// ClientState is what the client knows of its relay.
type ClientState struct {
	// Connected is whether the instance is registered with the relay right now.
	Connected bool
	// Joins is whether the relay said, when the instance last registered, that it carries joins.
	Joins bool
	// Refusal is why the relay last refused or replaced the registration, for the owner, or empty when
	// it hasn't since the last registration.
	Refusal string
}

// Client keeps an instance registered with a relay while it runs.
type Client struct {
	origin string
	// checks are the kinds the instance asks about before it dials back.
	checks map[Kind]Check
	serve  Serve

	pingInterval time.Duration
	idleTimeout  time.Duration
	minBackoff   time.Duration
	maxBackoff   time.Duration
	version      uint32
	// changed, when set, is called with each state the client records.
	changed func(ClientState)
	// waited, when set, is called with each wait before reconnecting.
	waited func(time.Duration)
	// pushGone, when set, is called with each endpoint the relay says is gone.
	pushGone func(endpoint string)

	cancel context.CancelFunc
	// wg counts the control loop and the checks, declines and dial-backs in progress, not the sockets
	// serve serves, which their servers close.
	wg sync.WaitGroup

	mu    sync.Mutex
	state ClientState
	// pushTo is the control connection while the instance is registered with a relay that takes Push.
	pushTo *websocket.Conn
}

// ErrNoPush is Push failing because the relay takes no notification now: the instance isn't registered,
// or the relay has no sender key.
var ErrNoPush = errors.New("the relay takes no notifications now")

// ErrPushTooLarge is Push refusing a notification whose message is over the control connection's size
// limit, which the relay would close the connection on.
var ErrPushTooLarge = errors.New("the notification is too large for the relay")

// NewClient returns a client of the relay at origin, such as https://app.shit.observer, that serves
// the channel connections check accepts, the joins checkJoin accepts and the pairing connections with
// serve.
func NewClient(origin string, check, checkJoin Check, serve Serve) *Client {
	return &Client{
		origin:       origin,
		checks:       map[Kind]Check{KindChannel: check, KindJoin: checkJoin},
		serve:        serve,
		pingInterval: pingInterval,
		idleTimeout:  idleTimeout,
		minBackoff:   minBackoff,
		maxBackoff:   maxBackoff,
		version:      ControlVersion,
		cancel:       func() {},
	}
}

// Start registers the instance whose key is key, in the background, until ctx ends or Stop: an
// unreachable relay is no error, only a reason to try again.
func (c *Client) Start(ctx context.Context, key *ecdh.PrivateKey) {
	ctx, c.cancel = context.WithCancel(ctx)
	c.wg.Go(func() { c.run(ctx, key) })
}

// Stop ends the registration, and waits for the dial-backs in progress within ctx.
func (c *Client) Stop(ctx context.Context) error {
	c.cancel()
	stopped := make(chan struct{})
	go func() {
		c.wg.Wait()
		close(stopped)
	}()
	select {
	case <-stopped:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("relay client still running: %w", ctx.Err())
	}
}

// OnPushGone calls f with the endpoint of each subscription the relay says its push service no longer
// has, from the client's goroutine. It is called before Start.
func (c *Client) OnPushGone(f func(endpoint string)) {
	c.pushGone = f
}

// Push hands the relay a notification p, already encrypted to its subscription, to sign and send. The
// relay may still drop it (over its limit, an endpoint it won't post to, a push service that fails),
// and says only when the subscription is gone. It takes no context: one ending mid-write would close
// the control connection. A relay that stops reading is dropped by the client's liveness check, which
// ends the write.
func (c *Client) Push(p *relayv1.Push) error {
	c.mu.Lock()
	conn := c.pushTo
	c.mu.Unlock()
	if conn == nil {
		return ErrNoPush
	}
	b, err := proto.Marshal(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Push{Push: p}})
	if err != nil {
		return err
	}
	if len(b) > controlReadLimit {
		return ErrPushTooLarge
	}
	return conn.Write(context.Background(), websocket.MessageBinary, b)
}

// State returns what the client knows of its relay now.
func (c *Client) State() ClientState {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

func (c *Client) run(ctx context.Context, key *ecdh.PrivateKey) {
	b := backoff{next: c.minBackoff, min: c.minBackoff, max: c.maxBackoff}
	var lastErr string
	for {
		since, err := c.session(ctx, key)
		if ctx.Err() != nil {
			return
		}
		registered := !since.IsZero()
		var refused *refusedError
		if errors.As(err, &refused) {
			slog.Warn("relay refused the instance", "relay", c.origin, "message", refused.message)
			c.setRefusal(refused.message)
		} else if registered {
			slog.Warn("relay connection lost", "relay", c.origin, "err", err)
			lastErr = ""
		} else if s := err.Error(); s != lastErr {
			// A relay that stays out of reach would log the same failure at every attempt.
			slog.Warn("relay connection failed", "relay", c.origin, "err", err)
			lastErr = s
		}
		// A relay that drops the instance right after registering it is retried with a growing wait too.
		lasted := registered && time.Since(since) >= c.pingInterval
		d := jitter(b.after(lasted, refused != nil))
		if c.waited != nil {
			c.waited(d)
		}
		t := time.NewTimer(d)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
	}
}

// backoff is the wait before reconnecting, which doubles from min to max while attempts fail.
type backoff struct{ next, min, max time.Duration }

// after returns the wait after a session that stayed registered for a while or not, and that the relay
// refused or replaced or not.
func (b *backoff) after(lasted, refused bool) time.Duration {
	if lasted {
		b.next = b.min
	}
	if refused {
		// Retrying sooner wouldn't change the relay's mind: another instance holds the key, or one side
		// needs updating.
		return b.max
	}
	d := b.next
	b.next = min(2*d, b.max)
	return d
}

// jitter spreads d over [d/2, d], so the instances a relay restart dropped don't all come back at once.
func jitter(d time.Duration) time.Duration {
	return d/2 + rand.N(d/2+1)
}

// refusedError is the relay refusing or replacing the registration, with what to tell the owner.
type refusedError struct{ message string }

func (e *refusedError) Error() string { return e.message }

// session registers key over a new control connection and serves the relay's Incoming on it until the
// connection ends, and returns why, and when it registered, zero when it didn't.
func (c *Client) session(ctx context.Context, key *ecdh.PrivateKey) (since time.Time, err error) {
	conn, registered, err := c.register(ctx, key)
	if err != nil {
		return time.Time{}, err
	}
	since = time.Now()
	defer conn.CloseNow()
	c.setConnected(conn, registered)
	defer c.setDisconnected()
	slog.Info("relay connected", "relay", c.origin)

	alive := newLiveness()
	live, cancel := context.WithCancel(ctx)
	defer cancel()
	go keepAlive(live, conn, alive, c.pingInterval, c.idleTimeout, func() { conn.CloseNow() })
	for {
		var m relayv1.RelayMessage
		if err := read(ctx, conn, &m); err != nil {
			if relayv1.CloseCode(websocket.CloseStatus(err)) == relayv1.CloseCode_CLOSE_CODE_REPLACED {
				return since, &refusedError{"Another instance with this instance's key registered with the relay."}
			}
			return since, err
		}
		alive.touch()
		switch {
		case m.GetIncoming() != nil:
			c.dialBack(ctx, conn, m.GetIncoming())
		case m.GetPushGone() != nil:
			if c.pushGone != nil {
				c.pushGone(m.GetPushGone().GetEndpoint())
			}
		case m.GetMessage() == nil:
			// A newer relay of the same control version may send messages added since.
			slog.Debug("skipped a relay message this instance doesn't know")
		default:
			return since, errors.New("the relay sent something other than an incoming connection or a gone subscription")
		}
	}
}

// register dials the relay and answers its challenge, and returns the control connection once the relay
// routes the instance's id to it, and what the relay said it does.
func (c *Client) register(ctx context.Context, key *ecdh.PrivateKey) (*websocket.Conn, *relayv1.Registered, error) {
	dctx, cancel := context.WithTimeout(ctx, registerTimeout)
	conn, _, err := websocket.Dial(dctx, c.origin+"/relay/register", nil)
	cancel()
	if err != nil {
		return nil, nil, err
	}
	// A read whose context ends closes the connection, so the registration's own bound is a timer.
	timer := time.AfterFunc(registerTimeout, func() { conn.CloseNow() })
	defer timer.Stop()
	conn.SetReadLimit(controlReadLimit)
	r, err := c.prove(ctx, conn, key)
	if err != nil {
		conn.CloseNow()
		return nil, nil, err
	}
	if !timer.Stop() {
		conn.CloseNow()
		return nil, nil, errors.New("the relay didn't answer in time")
	}
	return conn, r, nil
}

func (c *Client) prove(ctx context.Context, conn *websocket.Conn, key *ecdh.PrivateKey) (*relayv1.Registered, error) {
	var m relayv1.RelayMessage
	if err := read(ctx, conn, &m); err != nil {
		return nil, err
	}
	ch := m.GetChallenge()
	if ch == nil {
		return nil, errors.New("the relay's first message isn't a challenge")
	}
	p, err := Prove(key, ch)
	if err != nil {
		return nil, err
	}
	p.ControlVersion = c.version
	if err := write(ctx, conn, &relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Proof{Proof: p}}); err != nil {
		return nil, err
	}
	if err := read(ctx, conn, &m); err != nil {
		return nil, err
	}
	if r := m.GetRefused(); r != nil {
		return nil, &refusedError{r.GetMessage()}
	}
	if id := channel.InstanceID(key.PublicKey().Bytes()); m.GetRegistered().GetId() != id {
		return nil, fmt.Errorf("the relay registered %q, not this instance's id %q", m.GetRegistered().GetId(), id)
	}
	return m.GetRegistered(), nil
}

// dialBack dials the relay back for in, and serves the browser's socket it joins it to, unless in is of a
// kind with a check that refuses it, which it declines on the control connection instead: a browser the
// instance hasn't accepted costs it no socket.
func (c *Client) dialBack(ctx context.Context, control *websocket.Conn, in *relayv1.Incoming) {
	var kind Kind
	switch in.GetKind() {
	case relayv1.Incoming_KIND_CHANNEL:
		kind = KindChannel
	case relayv1.Incoming_KIND_PAIRING:
		kind = KindPairing
	case relayv1.Incoming_KIND_JOIN:
		kind = KindJoin
	default:
		slog.Debug("relay sent an incoming connection of an unknown kind", "kind", in.GetKind())
		return
	}
	c.wg.Add(1)
	go func() {
		dctx, cancel := context.WithTimeout(ctx, tokenLife)
		// The dialled-back socket runs the whole handshake on the same first message again, which catches
		// a browser removed in between.
		if check := c.checks[kind]; check != nil {
			if answer, err := check(dctx, in.GetFirstMessage()); err != nil {
				cancel()
				slog.Debug("declining a browser", "kind", in.GetKind(), "err", err)
				c.decline(control, in.GetToken(), answer)
				c.wg.Done()
				return
			}
		}
		conn, _, err := websocket.Dial(dctx, c.origin+"/relay/accept/"+url.PathEscape(in.GetToken()), nil)
		cancel()
		c.wg.Done()
		if err != nil {
			slog.Debug("relay dial-back failed", "err", err)
			return
		}
		// What a browser sends, as on loopback.
		conn.SetReadLimit(browserReadLimit)
		c.serve(kind, conn, in.GetClientIp())
	}()
}

// decline has the relay close the browser waiting under token, after handing it answer when there is one.
// As Push, it takes no context: one ending mid-write would close the control connection.
func (c *Client) decline(control *websocket.Conn, token string, answer []byte) {
	err := write(context.Background(), control, &relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Decline{Decline: &relayv1.Decline{Token: token, Answer: answer}}})
	if err != nil {
		slog.Debug("relay decline failed", "err", err)
	}
}

func (c *Client) setConnected(conn *websocket.Conn, registered *relayv1.Registered) {
	c.mu.Lock()
	if registered.GetPush() {
		c.pushTo = conn
	}
	c.mu.Unlock()
	c.update(func(s *ClientState) { *s = ClientState{Connected: true, Joins: registered.GetJoins()} })
}

func (c *Client) setDisconnected() {
	c.mu.Lock()
	c.pushTo = nil
	c.mu.Unlock()
	c.update(func(s *ClientState) { s.Connected = false })
}

func (c *Client) setRefusal(message string) {
	c.update(func(s *ClientState) { s.Refusal = message })
}

func (c *Client) update(f func(*ClientState)) {
	c.mu.Lock()
	f(&c.state)
	s := c.state
	c.mu.Unlock()
	if c.changed != nil {
		c.changed(s)
	}
}
