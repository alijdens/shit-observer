package relay

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

// A browser connecting to an id waits for the instance registered under it to dial back, and the relay
// joins the two sockets, copying binary messages as they are without parsing one, so the channel works
// over it as on loopback.

const tokenSize = 32

// spliceBuffer is all a splice holds of a message, in each direction: a message passes through it
// rather than sitting in the relay whole, so a sender that never ends one pins no more than an idle
// socket does.
const spliceBuffer = 32 << 10

func (r *Relay) serveBrowser(kind Kind) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		// It holds its dial-back's socket too, so a dial-back is never refused for the ceiling.
		ip, release, ok := r.admit(w, req, 2)
		if !ok {
			return
		}
		defer release()
		c, err := accept(w, req)
		if err != nil {
			// Accept has written the response.
			return
		}
		// Its socket is gone before it's given back; the splice closes the dial-back's.
		defer c.CloseNow()
		if !r.track() {
			c.CloseNow()
			return
		}
		defer r.wg.Done()
		defer context.AfterFunc(r.ctx, func() { c.CloseNow() })()
		c.SetReadLimit(r.limiter.l.BrowserMessage)
		browser := Conn{Kind: kind, ID: req.PathValue("id"), ClientIP: ip}
		end, ok := r.connected(c, browser)
		if !ok {
			return
		}
		defer end()

		offline := func() { c.Close(status(relayv1.CloseCode_CLOSE_CODE_OFFLINE), "the instance is offline") }
		if _, ok := r.Lookup(browser.ID); !ok {
			offline()
			return
		}
		// The instance sees what the browser sent before it spends a socket on it.
		first, ok := r.firstMessage(c, browser)
		if !ok {
			return
		}
		d, instanceIP := r.dialBack(browser, first)
		switch {
		case d.limited != 0:
			r.observer.Limited(d.limited)
			c.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, d.limited.reason())
			return
		case d.decline != nil:
			r.turnAway(c, browser, d.decline.GetAnswer())
			return
		}
		ic := d.leg
		if ic == nil {
			offline()
			return
		}
		defer context.AfterFunc(r.ctx, func() { ic.CloseNow() })()
		accepted, l := r.limiter.accepted(browser)
		if l != 0 {
			r.observer.Limited(l)
			refuseBoth(c, ic, l)
			return
		}
		defer accepted()
		// The instance then serves the dial-back as a loopback socket, the browser's first message first.
		wctx, cancel := context.WithTimeout(r.ctx, r.tokenLife)
		err = ic.Write(wctx, websocket.MessageBinary, first)
		cancel()
		if err != nil {
			ic.CloseNow()
			offline()
			return
		}
		r.splice(browser, instanceIP, c, ic, len(first))
	}
}

var (
	errTextMessage = errors.New("text message")
	errTooLarge    = errors.New("message too large")
)

// firstMessage reads the browser's first message on c and charges it to the browser's IP alone, or
// closes c with the relay's own code, the instance hearing nothing of it: a message over its limit, none
// within firstMessageTimeout, or a text one.
func (r *Relay) firstMessage(c *leg, browser Conn) ([]byte, bool) {
	// A read the library cuts off for time or size would close with its own code, which the app doesn't
	// take as the relay's.
	late := time.AfterFunc(firstMessageTimeout, func() {
		c.refuse(relayv1.CloseCode_CLOSE_CODE_IDLE, "no message in time")
	})
	msg, err := readFirst(c, min(firstMessageLimit, r.limiter.l.BrowserMessage))
	if !late.Stop() {
		return nil, false
	}
	switch {
	case errors.Is(err, errTextMessage):
		c.refuse(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR, "text message: frames are binary")
		return nil, false
	case errors.Is(err, errTooLarge):
		r.observer.Limited(LimitMessageSize)
		c.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, LimitMessageSize.reason())
		return nil, false
	case err != nil:
		return nil, false
	}
	if l := r.limiter.sent(browser, len(msg)); l != 0 {
		r.observer.Limited(l)
		c.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, l.reason())
		return nil, false
	}
	r.observer.Copied(browser, true, len(msg))
	return msg, true
}

// readFirst reads c's next message, binary and at most limit bytes.
func readFirst(c *leg, limit int64) ([]byte, error) {
	typ, rd, err := c.Reader(context.Background())
	if err != nil {
		return nil, err
	}
	if typ != websocket.MessageBinary {
		return nil, errTextMessage
	}
	// The library lets a byte past its own read limit through, so it doesn't cut this read short.
	buf := make([]byte, limit+1)
	n, err := io.ReadFull(rd, buf)
	switch {
	case err == nil:
		return nil, errTooLarge
	case c.net.failed.Load():
		// The browser went away rather than ended its message.
		return nil, io.ErrUnexpectedEOF
	case errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF):
		return buf[:n:n], nil
	}
	return nil, err
}

// dialed is what a browser waiting for its dial-back gets: the instance's dial-back, or its Decline, or
// the limit that kept the relay from asking the instance.
type dialed struct {
	// leg is the dial-back's socket, or nil if its upgrade failed or none came.
	leg     *leg
	decline *relayv1.Decline
	limited Limit
}

// dialBack asks the instance registered under browser's id to dial back, handing it first, and returns
// what the instance answered and the address it registered from. It returns neither a socket nor a
// Decline if the id has no registration, or the instance answers nothing before the token expires or
// the registration ends.
func (r *Relay) dialBack(browser Conn, first []byte) (dialed, string) {
	inst, ok := r.Lookup(browser.ID)
	if !ok {
		return dialed{}, ""
	}
	return r.dialBackTo(inst, browser, first), inst.ip
}

func (r *Relay) dialBackTo(inst *Instance, browser Conn, first []byte) dialed {
	// It waits from the moment the instance is told until it answers, so a silent browser holds none.
	done, l := r.limiter.waiting(browser)
	if l != 0 {
		return dialed{limited: l}
	}
	defer done()
	b := make([]byte, tokenSize)
	rand.Read(b)
	token := base64.RawURLEncoding.EncodeToString(b)
	answered := make(chan dialed, 1)
	r.mu.Lock()
	r.tokens[token] = answered
	r.mu.Unlock()
	timer := time.NewTimer(r.tokenLife)
	defer timer.Stop()

	kind := relayv1.Incoming_KIND_CHANNEL
	if browser.Kind == KindPairing {
		kind = relayv1.Incoming_KIND_PAIRING
	}
	ctx, cancel := context.WithTimeout(r.ctx, r.tokenLife)
	err := inst.Send(ctx, &relayv1.Incoming{Token: token, Kind: kind, ClientIp: browser.ClientIP, FirstMessage: first})
	cancel()
	if err != nil && r.drop(token, answered) {
		return dialed{}
	}

	select {
	case d := <-answered:
		return d
	case <-timer.C:
	case <-inst.Done():
	case <-r.ctx.Done():
	}
	if r.drop(token, answered) {
		return dialed{}
	}
	// A dial-back or a Decline took the token first, so its answer is on its way.
	return <-answered
}

// drop forgets token, and reports whether it was still waiting for the instance's answer.
func (r *Relay) drop(token string, answered chan dialed) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.tokens[token] != answered {
		return false
	}
	delete(r.tokens, token)
	return true
}

// take claims token for the instance's answer, a dial-back or a Decline, and returns where it goes, or
// nil if the token is unknown or expired, which dropped it.
func (r *Relay) take(token string) chan dialed {
	r.mu.Lock()
	defer r.mu.Unlock()
	answered := r.tokens[token]
	delete(r.tokens, token)
	return answered
}

func (r *Relay) serveAccept(w http.ResponseWriter, req *http.Request) {
	answered := r.take(req.PathValue("token"))
	if answered == nil {
		http.Error(w, "unknown or expired token", http.StatusGone)
		return
	}
	c, err := accept(w, req)
	if err != nil {
		answered <- dialed{}
		return
	}
	c.SetReadLimit(r.limiter.l.InstanceMessage)
	// The browser's connection serves the socket from here on.
	answered <- dialed{leg: c}
}

// decline hands an instance's Decline to the browser waiting on its token, and ignores one for a token
// nobody waits on. Tokens are unguessable and short-lived, so it doesn't check which registration the
// token was handed to.
func (r *Relay) decline(m *relayv1.Decline) {
	if answered := r.take(m.GetToken()); answered != nil {
		answered <- dialed{decline: m}
	}
}

// turnAway closes browser's connection c, which its instance declined: after its answer, written as one
// message, with a normal close, or as a protocol error without an answer or with one over answerLimit.
// Either way c is dropped refusalLinger after its close.
func (r *Relay) turnAway(c *leg, browser Conn, answer []byte) {
	if len(answer) == 0 || len(answer) > answerLimit {
		c.refuse(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR, "the instance declined the connection")
		return
	}
	r.observer.Copied(browser, false, len(answer))
	ctx, cancel := context.WithTimeout(r.ctx, refusalLinger)
	err := c.Write(ctx, websocket.MessageBinary, answer)
	cancel()
	if err != nil {
		return
	}
	c.closeAndDrop(websocket.StatusNormalClosure, "")
}

// refuseBoth closes a browser's socket b and its dial-back i for going over l, at once, and drops each
// refusalLinger after its close.
func refuseBoth(b, i *leg, l Limit) {
	var wg sync.WaitGroup
	wg.Go(func() { b.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, l.reason()) })
	wg.Go(func() { i.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, l.reason()) })
	wg.Wait()
}

// splice copies binary messages between a browser's socket b and its dial-back i until either closes,
// the browser's first message of firstSize bytes already passed.
func (r *Relay) splice(browser Conn, instanceIP string, b, i *leg, firstSize int) {
	s := &splicing{r: r, browser: browser, instanceIP: instanceIP, b: b, i: i}
	s.carried.Store(int64(firstSize))
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	bl, il := newLiveness(), newLiveness()
	idle := func() {
		s.end(func() { closeBoth(b.Conn, i.Conn, relayv1.CloseCode_CLOSE_CODE_IDLE, "silent too long") })
	}
	go r.keepAlive(ctx, b.Conn, bl, idle)
	go r.keepAlive(ctx, i.Conn, il, idle)

	var wg sync.WaitGroup
	wg.Go(func() { s.copy(ctx, b, i, true, bl) })
	wg.Go(func() { s.copy(ctx, i, b, false, il) })
	wg.Wait()
	// A leg the relay stopped reading, after a message over its limit, still needs closing.
	b.CloseNow()
	i.CloseNow()
}

type splicing struct {
	r          *Relay
	browser    Conn
	instanceIP string
	b, i       *leg
	once       sync.Once
	// carried counts the bytes the splice carried both ways, the browser's first message included.
	carried atomic.Int64
}

// end closes the legs with close, unless an earlier end did.
func (s *splicing) end(close func()) {
	s.once.Do(close)
}

// limited closes both legs for going over l.
func (s *splicing) limited(l Limit) {
	s.r.observer.Limited(l)
	s.end(func() { closeBoth(s.b.Conn, s.i.Conn, relayv1.CloseCode_CLOSE_CODE_LIMITED, l.reason()) })
}

// copy pipes binary messages from one leg to the other until the splice ends. ctx lasts the splice: a
// message may take any time, as long as its sender keeps the leg alive.
func (s *splicing) copy(ctx context.Context, from, to *leg, fromBrowser bool, alive *liveness) {
	limit := s.r.limiter.l.InstanceMessage
	if fromBrowser {
		limit = s.r.limiter.l.BrowserMessage
	}
	buf := make([]byte, spliceBuffer)
	for s.message(ctx, from, to, fromBrowser, limit, buf, alive) {
	}
}

// message pipes from's next message to to through buf, and reports whether the splice goes on. It ends
// the message on to only once from ended it: every other way out leaves it open, so that closing the
// legs makes the receiver drop what it got rather than act on half a message.
func (s *splicing) message(ctx context.Context, from, to *leg, fromBrowser bool, limit int64, buf []byte, alive *liveness) bool {
	typ, r, err := from.Reader(ctx)
	if err != nil {
		s.passClose(err, to)
		return false
	}
	alive.touch()
	if typ != websocket.MessageBinary {
		s.end(func() {
			closeBoth(s.b.Conn, s.i.Conn, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR, "text message: frames are binary")
		})
		return false
	}
	w, err := to.Writer(ctx, websocket.MessageBinary)
	if err != nil {
		s.drop()
		return false
	}
	var sent int64
	for {
		n, err := r.Read(buf)
		if n > 0 {
			alive.touch()
			// The relay's count fires before the library's read limit, which lets one byte past it
			// through, so the legs close with the relay's code.
			if sent += int64(n); sent > limit {
				s.limited(LimitMessageSize)
				return false
			}
			// A whole pairing is under 1 KiB, so a pairing splice is no pipe.
			if s.browser.Kind == KindPairing && over(s.carried.Add(int64(n)), s.r.limiter.l.PairingBytes) {
				s.limited(LimitPairingBytes)
				return false
			}
			if l := s.r.limiter.copied(s.browser, s.instanceIP, n); l != 0 {
				s.limited(l)
				return false
			}
			s.r.observer.Copied(s.browser, fromBrowser, n)
			if _, err := w.Write(buf[:n]); err != nil {
				s.drop()
				return false
			}
		}
		if errors.Is(err, io.EOF) && from.net.failed.Load() {
			// The sender went away rather than ended its message.
			s.end(func() { to.CloseNow() })
			return false
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			s.passClose(err, to)
			return false
		}
	}
	if err := w.Close(); err != nil {
		s.drop()
		return false
	}
	return true
}

// passClose passes the close err ended a leg's read with on to the other leg: the peer's code and reason
// as they are, or a drop without a close frame.
func (s *splicing) passClose(err error, to *leg) {
	var ce websocket.CloseError
	if errors.As(err, &ce) {
		s.end(func() { to.Close(ce.Code, ce.Reason) })
	} else {
		s.end(func() { to.CloseNow() })
	}
}

// drop closes both legs without a close frame, once one can't be written to.
func (s *splicing) drop() {
	s.end(func() {
		s.b.CloseNow()
		s.i.CloseNow()
	})
}

// closeBoth closes both legs with code, at once, since each close waits for its peer's answer.
func closeBoth(b, i *websocket.Conn, code relayv1.CloseCode, reason string) {
	var wg sync.WaitGroup
	wg.Go(func() { b.Close(status(code), reason) })
	wg.Go(func() { i.Close(status(code), reason) })
	wg.Wait()
}

func closeIdle(c *websocket.Conn) {
	c.Close(status(relayv1.CloseCode_CLOSE_CODE_IDLE), "silent too long")
}

// liveness is when a socket's peer last showed it's there: a message read, or a pong.
type liveness struct{ last atomic.Int64 }

func newLiveness() *liveness {
	l := &liveness{}
	l.touch()
	return l
}

func (l *liveness) touch() { l.last.Store(time.Now().UnixNano()) }

func (l *liveness) since() time.Duration { return time.Since(time.Unix(0, l.last.Load())) }

func (r *Relay) keepAlive(ctx context.Context, c *websocket.Conn, l *liveness, idle func()) {
	keepAlive(ctx, c, l, r.pingInterval, r.idleTimeout, idle)
}

// keepAlive pings c every pingInterval, and calls idle once its peer showed nothing for idleTimeout,
// until ctx ends. A pong arrives only while something reads c, so a browser waiting for its dial-back,
// which nothing reads, isn't kept alive: it waits less than a ping interval.
func keepAlive(ctx context.Context, c *websocket.Conn, l *liveness, pingInterval, idleTimeout time.Duration, idle func()) {
	ping := time.NewTicker(pingInterval)
	defer ping.Stop()
	check := time.NewTimer(idleTimeout)
	defer check.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			go func() {
				ctx, cancel := context.WithTimeout(ctx, pingInterval)
				defer cancel()
				if c.Ping(ctx) == nil {
					l.touch()
				}
			}()
		case <-check.C:
			if left := idleTimeout - l.since(); left > 0 {
				check.Reset(left)
				continue
			}
			idle()
			return
		}
	}
}
