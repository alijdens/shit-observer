package pairing

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

type timer struct {
	d  time.Duration
	at time.Time
	f  func()
}

// fakeClock runs a timer's function, in advance, once the time reaches it.
type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*timer
	// added is closed, and replaced, whenever a timer is added.
	added chan struct{}
}

func newClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC), added: make(chan struct{})}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	tm := &timer{d: d, at: c.now.Add(d), f: f}
	c.timers = append(c.timers, tm)
	close(c.added)
	c.added = make(chan struct{})
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		for i, other := range c.timers {
			if other == tm {
				c.timers = append(c.timers[:i], c.timers[i+1:]...)
				return true
			}
		}
		return false
	}
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var due []*timer
	kept := c.timers[:0]
	for _, tm := range c.timers {
		if tm.at.After(c.now) {
			kept = append(kept, tm)
		} else {
			due = append(due, tm)
		}
	}
	c.timers = kept
	c.mu.Unlock()
	for _, tm := range due {
		tm.f()
	}
}

// set moves the time to at without firing the timers due, as when a timer waits on a lock.
func (c *fakeClock) set(at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = at
}

// waitTimers waits until n timers of d are waiting to fire.
func (c *fakeClock) waitTimers(t *testing.T, d time.Duration, n int) {
	t.Helper()
	deadline := time.After(waitTimeout)
	for {
		c.mu.Lock()
		count := 0
		for _, tm := range c.timers {
			if tm.d == d {
				count++
			}
		}
		added := c.added
		c.mu.Unlock()
		if count >= n {
			return
		}
		select {
		case <-added:
		case <-deadline:
			t.Fatalf("%d timers of %s waiting, want %d", count, d, n)
		}
	}
}

// signal is closed, and replaced, whenever the service's requests change.
type signal struct {
	mu sync.Mutex
	ch chan struct{}
}

func (s *signal) fire() {
	s.mu.Lock()
	defer s.mu.Unlock()
	close(s.ch)
	s.ch = make(chan struct{})
}

func (s *signal) next() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ch
}

type fixture struct {
	svc *Service
	st  *store.Store
	// reg accepts channels from the paired browsers, once registry made it.
	reg      *connections.Registry
	clock    *fakeClock
	changes  *signal
	instance []byte
	// codes are the codes of the browsers browser returned, so that none shares another's by chance.
	codes map[string]bool
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	c := newClock()
	svc := New("laptop", func(fragment string) string { return "http://127.0.0.1:7331/pair#" + fragment }, WithClock(c))
	changes := &signal{ch: make(chan struct{})}
	svc.changed = changes.fire
	if err := svc.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	return &fixture{svc: svc, st: st, clock: c, changes: changes, instance: key.PublicKey().Bytes(), codes: map[string]bool{}}
}

func (f *fixture) offer(t *testing.T) (Offer, channel.PairingLink) {
	t.Helper()
	o, err := f.svc.Create()
	if err != nil {
		t.Fatal(err)
	}
	_, fragment, _ := strings.Cut(o.Link, "#")
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	return o, l
}

// browser returns a browser whose code with l no other browser of the fixture has.
func (f *fixture) browser(t *testing.T, l channel.PairingLink) channeltest.Browser {
	t.Helper()
	for {
		b := channeltest.NewBrowser(t)
		if code := channel.PairingCode(l.InstanceKey, b.Key(), l.Secret); !f.codes[code] {
			f.codes[code] = true
			return b
		}
	}
}

// matching returns a new browser whose code with l is code.
func matching(t *testing.T, l channel.PairingLink, code string) channeltest.Browser {
	t.Helper()
	for {
		b := channeltest.NewBrowser(t)
		if channel.PairingCode(l.InstanceKey, b.Key(), l.Secret) == code {
			return b
		}
	}
}

// conn is a browser's pairing connection.
type conn struct {
	browser channeltest.Browser
	code    string
	done    chan handshake
	// served is closed once the instance's Serve of the connection has returned.
	served  chan struct{}
	session *channel.Session
}

type handshake struct {
	session *channel.Session
	welcome channel.PairingWelcome
	err     error
}

const description = "Firefox on Linux"

// start runs b's pairing handshake with l in the background.
func (f *fixture) start(t *testing.T, b channeltest.Browser, l channel.PairingLink) *conn {
	t.Helper()
	return f.startWith(t, b, l, description)
}

func (f *fixture) startWith(t *testing.T, b channeltest.Browser, l channel.PairingLink, desc string) *conn {
	t.Helper()
	browserT, instanceT := channeltest.Pipe()
	return f.startOver(t, b, l, desc, browserT, instanceT)
}

func (f *fixture) startOver(t *testing.T, b channeltest.Browser, l channel.PairingLink, desc string, browserT, instanceT channel.Transport) *conn {
	t.Helper()
	return f.startSpeaking(t, b, l, desc, browserT, instanceT, channel.ProtocolVersion)
}

// startSpeaking is startOver with a browser speaking version.
func (f *fixture) startSpeaking(t *testing.T, b channeltest.Browser, l channel.PairingLink, desc string, browserT, instanceT channel.Transport, version uint32) *conn {
	t.Helper()
	c := &conn{browser: b, code: channel.PairingCode(l.InstanceKey, b.Key(), l.Secret), done: make(chan handshake, 1), served: make(chan struct{})}
	go func() {
		f.svc.Serve(instanceT, "127.0.0.1")
		close(c.served)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	go func() {
		defer cancel()
		s, w, err := channel.InitiatePairingSpeaking(ctx, browserT, b.ECDH, l, desc, version)
		c.done <- handshake{s, w, err}
	}()
	t.Cleanup(func() { browserT.Close() })
	return c
}

// handshake waits for the end of c's handshake.
func (c *conn) handshake(t *testing.T) (channel.PairingWelcome, error) {
	t.Helper()
	select {
	case h := <-c.done:
		c.session = h.session
		return h.welcome, h.err
	case <-time.After(waitTimeout):
		t.Fatal("the browser's handshake didn't end")
		return channel.PairingWelcome{}, nil
	}
}

// answered waits for c's handshake, which must succeed, and sends the browser's first sealed message.
func (c *conn) answered(t *testing.T) {
	t.Helper()
	if _, err := c.handshake(t); err != nil {
		t.Fatalf("handshake = %v", err)
	}
	c.send(t)
}

// send sends the browser's first sealed message, once c's handshake succeeded.
func (c *conn) send(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := c.session.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
}

// refusal waits for the instance's message to c, which must be a refusal, and returns its reason.
func (c *conn) refusal(t *testing.T) channelv1.PairingRefused_Reason {
	t.Helper()
	var r channelv1.PairingRefused
	told(t, c.session, &r)
	return r.GetReason()
}

// told waits for the instance's message on s, which must be a message of m's type, into m.
func told(t *testing.T, s *channel.Session, m proto.Message) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := s.Receive(ctx)
	if err != nil {
		t.Fatalf("waiting for the instance's message: %v", err)
	}
	if err := a.UnmarshalTo(m); err != nil {
		t.Fatalf("instance's message %s, want %s: %v", a.GetTypeUrl(), m.ProtoReflect().Descriptor().Name(), err)
	}
}

func (c *conn) waitServed(t *testing.T) {
	t.Helper()
	select {
	case <-c.served:
	case <-time.After(waitTimeout):
		t.Fatal("the connection is still served")
	}
}

// open makes b's request in l's offer pending.
func (f *fixture) open(t *testing.T, b channeltest.Browser, o Offer, l channel.PairingLink) *conn {
	t.Helper()
	c := f.start(t, b, l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	c.answered(t)
	f.waitRequests(t, o, func(rs []Request) bool { return slicesContainCode(rs, c.code) })
	return c
}

func slicesContainCode(rs []Request, code string) bool {
	for _, r := range rs {
		if r.Code == code {
			return true
		}
	}
	return false
}

// waitRequests waits until o's pending requests satisfy ok, and returns them.
func (f *fixture) waitRequests(t *testing.T, o Offer, ok func([]Request) bool) []Request {
	t.Helper()
	deadline := time.After(waitTimeout)
	for {
		changed := f.changes.next()
		st := f.status(t, o)
		if ok(st.Requests) {
			return st.Requests
		}
		select {
		case <-changed:
		case <-deadline:
			t.Fatalf("pending requests = %+v", st.Requests)
		}
	}
}

func (f *fixture) status(t *testing.T, o Offer) OfferStatus {
	t.Helper()
	st, err := f.svc.Status(o.ID)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestCreateMakesAnOfferWithItsLink(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	if !strings.HasPrefix(o.Link, "http://127.0.0.1:7331/pair#") {
		t.Errorf("link = %s, want the pair page's", o.Link)
	}
	if string(l.InstanceKey) != string(f.instance) {
		t.Errorf("link's instance key = %x, want %x", l.InstanceKey, f.instance)
	}
	if o.ID != hex.EncodeToString(channel.PairingOfferID(l.Secret)) {
		t.Errorf("offer id = %s, want the one derived from the link's secret", o.ID)
	}
	want := OfferStatus{ID: o.ID, State: Open, ExpiresAt: f.clock.Now().Add(OfferLifetime)}
	if !o.ExpiresAt.Equal(want.ExpiresAt) {
		t.Errorf("offer expires at %s, want %s", o.ExpiresAt, want.ExpiresAt)
	}
	if st := f.status(t, o); st.State != want.State || !st.ExpiresAt.Equal(want.ExpiresAt) || len(st.Requests) != 0 {
		t.Errorf("status = %+v, want %+v", st, want)
	}
	if all := f.svc.List(); len(all) != 1 || all[0].ID != o.ID {
		t.Errorf("List = %+v, want the offer alone", all)
	}
}

func TestHandshakeAnsweredAfterTheDelay(t *testing.T) {
	f := newFixture(t)
	_, l := f.offer(t)
	c := f.start(t, f.browser(t, l), l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay - time.Nanosecond)
	select {
	case h := <-c.done:
		t.Fatalf("answered before the delay: %+v", h)
	default:
	}
	f.clock.advance(time.Nanosecond)
	w, err := c.handshake(t)
	if err != nil || w.Name != "laptop" {
		t.Fatalf("handshake = %+v, %v; want the instance's name", w, err)
	}
}

func TestRequestPendingOnceTheBrowserSendsItsFirstMessage(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.startWith(t, f.browser(t, l), l, "Firefox\x00 on‮ Linux\n"+strings.Repeat("é", 200))
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	if _, err := c.handshake(t); err != nil {
		t.Fatal(err)
	}
	// The handshake's first message can be replayed by anyone who recorded it, so it alone shows nothing.
	if st := f.status(t, o); len(st.Requests) != 0 {
		t.Fatalf("pending requests after the handshake alone = %+v", st.Requests)
	}
	f.clock.advance(time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := c.session.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	rs := f.waitRequests(t, o, func(rs []Request) bool { return len(rs) > 0 })
	want := Request{
		Code:        c.code,
		Description: "Firefox on Linux" + strings.Repeat("é", 100-len("Firefox on Linux")),
		Host:        "127.0.0.1",
		At:          f.clock.Now(),
	}
	got := rs[0]
	if len(rs) != 1 || got.Code != want.Code || got.Description != want.Description || got.Host != want.Host || !got.At.Equal(want.At) {
		t.Errorf("pending requests = %+v, want %+v", rs, want)
	}
	if got.ID == "" || regexp.MustCompile(`^\d{4}$`).MatchString(got.ID) {
		t.Errorf("request id = %q, want one that isn't 4 digits", got.ID)
	}
}

func TestUnknownOrExpiredOfferGetsNoAnswer(t *testing.T) {
	f := newFixture(t)
	secret := make([]byte, channel.SecretSize)
	rand.Read(secret)
	unknown := channel.PairingLink{InstanceKey: f.instance, Secret: secret}
	if _, err := f.start(t, f.browser(t, unknown), unknown).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("handshake with an unknown offer = %v, want the connection closed", err)
	}
	_, l := f.offer(t)
	f.clock.advance(OfferLifetime)
	if _, err := f.start(t, f.browser(t, l), l).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("handshake with an expired offer = %v, want the connection closed", err)
	}
}

func TestFourthRequestIsBusy(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	var conns []*conn
	// Handshakes still in progress hold their places.
	for i := range MaxRequests + 1 {
		conns = append(conns, f.start(t, f.browser(t, l), l))
		f.clock.waitTimers(t, AnswerDelay, i+1)
	}
	f.clock.advance(AnswerDelay)
	for _, c := range conns {
		c.answered(t)
	}
	if r := conns[MaxRequests].refusal(t); r != channelv1.PairingRefused_REASON_BUSY {
		t.Errorf("4th request's refusal = %v, want busy", r)
	}
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == MaxRequests })
}

// A reload replaces the pending request under its id, so `shit pair` doesn't show it again.
func TestReloadReplacesThePendingRequest(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	first := f.open(t, b, o, l)
	for range MaxRequests - 1 {
		f.open(t, f.browser(t, l), o, l)
	}
	before := f.status(t, o).Requests
	// The offer is full, but a reload takes its pending request's place.
	f.clock.advance(time.Second)
	reload := f.startWith(t, b, l, "reloaded")
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	reload.answered(t)
	first.waitServed(t)
	rs := f.waitRequests(t, o, func(rs []Request) bool {
		return slices.ContainsFunc(rs, func(r Request) bool { return r.Description == "reloaded" })
	})
	if len(rs) != MaxRequests || rs[0].ID != before[0].ID || rs[0].Code != reload.code || !rs[0].At.Equal(before[0].At) || rs[0].Description != "reloaded" {
		t.Errorf("requests after the reload = %+v (before: %+v), want the reload's in place of the first, with its id and time", rs, before)
	}
}

// A page of another line learns the instance's from its answer and moves to that line's app, which pairs
// with the same link: the refused hello leaves the offer as it found it.
func TestHelloOfAnotherLineLeavesTheOfferOpen(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	browserT, instanceT := channeltest.Pipe()
	other := f.startSpeaking(t, b, l, description, browserT, instanceT, channel.ProtocolVersion+1)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	var verr *channel.VersionError
	if _, err := other.handshake(t); !errors.As(err, &verr) || verr.Peer != channel.ProtocolVersion {
		t.Fatalf("handshake of another line = %v, want a VersionError naming the instance's line", err)
	}
	other.waitServed(t)
	if st := f.status(t, o); st.State != Open || len(st.Requests) != 0 {
		t.Errorf("status after the refused hello = %+v, want open without requests", st)
	}

	c := f.open(t, b, o, l)
	if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); err != nil {
		t.Fatal(err)
	}
	told(t, c.session, &channelv1.PairingApproved{})
}

func TestCodeShownByAnotherKeyIsTaken(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	shown := f.open(t, f.browser(t, l), o, l)
	refusedWith := func(name string, b channeltest.Browser, l channel.PairingLink) {
		t.Helper()
		c := f.start(t, b, l)
		f.clock.waitTimers(t, AnswerDelay, 1)
		f.clock.advance(AnswerDelay)
		c.answered(t)
		if r := c.refusal(t); r != channelv1.PairingRefused_REASON_CODE_TAKEN {
			t.Errorf("%s: refusal = %v, want code taken", name, r)
		}
	}
	refusedWith("same offer", matching(t, l, shown.code), l)
	_, other := f.offer(t)
	refusedWith("another offer", matching(t, other, shown.code), other)

	shown.session.Close()
	shown.waitServed(t)
	refusedWith("while its browser reconnects", matching(t, l, shown.code), l)
	f.clock.advance(ReconnectGrace)
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == 0 })
	refusedWith("after the request ended", matching(t, l, shown.code), l)
}

// Two keys with one code, answered at once: the first to show it holds it.
func TestCodeShownDuringTheDelayIsTaken(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	a := f.start(t, f.browser(t, l), l)
	b := f.start(t, matching(t, l, a.code), l)
	f.clock.waitTimers(t, AnswerDelay, 2)
	f.clock.advance(AnswerDelay)
	a.answered(t)
	b.answered(t)
	// The refused one's connection ends once it is told.
	var refused *conn
	select {
	case <-a.served:
		refused = a
	case <-b.served:
		refused = b
	case <-time.After(waitTimeout):
		t.Fatal("neither request was refused")
	}
	if r := refused.refusal(t); r != channelv1.PairingRefused_REASON_CODE_TAKEN {
		t.Errorf("refusal = %v, want code taken", r)
	}
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == 1 })
}

func TestExpiryRefusesThePendingRequests(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	f.clock.advance(o.ExpiresAt.Sub(f.clock.Now()))
	if r := c.refusal(t); r != channelv1.PairingRefused_REASON_EXPIRED {
		t.Errorf("refusal = %v, want expired", r)
	}
	c.waitServed(t)
	if st := f.status(t, o); st.State != Expired || len(st.Requests) != 0 {
		t.Errorf("status = %+v, want expired without requests", st)
	}
	// Remembered for a while after it ended, so callers see how.
	f.clock.advance(Remembered - time.Nanosecond)
	if all := f.svc.List(); len(all) != 1 || all[0].State != Expired {
		t.Errorf("List = %+v, want the expired offer", all)
	}
	f.clock.advance(time.Nanosecond)
	if _, err := f.svc.Status(o.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Status after it was forgotten = %v, want ErrNotFound", err)
	}
	if all := f.svc.List(); len(all) != 0 {
		t.Errorf("List = %+v, want nothing", all)
	}
}

func TestOfferExpiringDuringTheDelayGetsNoAnswer(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	f.clock.advance(OfferLifetime - time.Second)
	c := f.start(t, f.browser(t, l), l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(time.Second)
	if st := f.status(t, o); st.State != Expired {
		t.Fatalf("status = %+v, want expired", st)
	}
	f.clock.advance(AnswerDelay)
	if _, err := c.handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("handshake = %v, want the connection closed", err)
	}
}

// The refusal arrives once the first message is sent, but the test can't tell it from one sent before:
// until that message the service does nothing the test could wait on.
func TestOfferExpiringBeforeTheFirstMessageStillRefuses(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.start(t, f.browser(t, l), l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	if _, err := c.handshake(t); err != nil {
		t.Fatal(err)
	}
	f.clock.advance(o.ExpiresAt.Sub(f.clock.Now()))
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := c.session.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatalf("browser's first message after the expiry: %v", err)
	}
	if r := c.refusal(t); r != channelv1.PairingRefused_REASON_EXPIRED {
		t.Errorf("refusal = %v, want expired", r)
	}
}

func TestRequestEndsWhenItsBrowserIsntBackInTime(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	c.session.Close()
	c.waitServed(t)
	f.clock.advance(ReconnectGrace - time.Nanosecond)
	if st := f.status(t, o); len(st.Requests) != 1 {
		t.Fatalf("requests before the grace ran out = %+v, want the dropped one", st.Requests)
	}
	f.clock.advance(time.Nanosecond)
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == 0 })
	if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); !errors.Is(err, ErrNoRequest) {
		t.Errorf("Approve once the grace ran out = %v, want ErrNoRequest", err)
	}
}

// A handshake isn't a request yet, so it holds no place once its connection ends.
func TestHandshakeEndsWithItsConnection(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.start(t, f.browser(t, l), l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	if _, err := c.handshake(t); err != nil {
		t.Fatal(err)
	}
	c.session.Close()
	c.waitServed(t)
	for range MaxRequests {
		f.open(t, f.browser(t, l), o, l)
	}
}

// channelHandshake runs b's channel handshake with the instance, which accepts only paired browsers.
func (f *fixture) channelHandshake(t *testing.T, b channeltest.Browser) error {
	t.Helper()
	browserT, instanceT := channeltest.Pipe()
	go f.registry(t).Serve(instanceT)
	instance, err := ecdh.P256().NewPublicKey(f.instance)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, browserT, b.ECDH, instance)
	if err == nil {
		s.Close()
	}
	return err
}

// registry returns a connections registry for f's instance.
func (f *fixture) registry(t *testing.T) *connections.Registry {
	t.Helper()
	if f.reg != nil {
		return f.reg
	}
	f.reg = connections.New(nil)
	if err := f.reg.Open(context.Background(), f.st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		if err := f.reg.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return f.reg
}

// dropping is the instance's end of a connection that drops the next time the instance sends, once drop
// is set.
type dropping struct {
	channel.Transport
	drop atomic.Bool
}

func (d *dropping) Send(ctx context.Context, frame []byte) error {
	if d.drop.Load() {
		d.Close()
		return channeltest.ErrClosed
	}
	return d.Transport.Send(ctx, frame)
}

func TestApproveByCodePairsTheBrowserAndEndsTheOffer(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	approved := f.open(t, f.browser(t, l), o, l)
	others := []*conn{f.open(t, f.browser(t, l), o, l), f.open(t, f.browser(t, l), o, l)}

	b, err := f.svc.Approve(context.Background(), ByCode(approved.code))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b.StaticKey, approved.browser.Key()) || b.Description != description {
		t.Errorf("paired browser = %+v, want the approved request's key and description", b)
	}
	told(t, approved.session, &channelv1.PairingApproved{})
	for _, c := range others {
		if r := c.refusal(t); r != channelv1.PairingRefused_REASON_USED {
			t.Errorf("other request's refusal = %v, want used", r)
		}
	}
	stored, err := f.st.PairedBrowser(context.Background(), approved.browser.Key())
	if err != nil || stored.ID != b.ID || stored.Description != description {
		t.Errorf("stored browser = %+v, %v; want %+v", stored, err, b)
	}
	if st := f.status(t, o); st.State != Approved || len(st.Requests) != 0 || st.Paired.ID != b.ID {
		t.Errorf("status = %+v, want approved without requests, with the paired browser", st)
	}
	if _, err := f.start(t, f.browser(t, l), l).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("handshake with the approved offer = %v, want the connection closed", err)
	}
}

func TestApprovingAPairedKeyByIDUpdatesItsDescription(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	before := b.Pair(t, f.st)
	c := f.open(t, b, o, l)

	after, err := f.svc.Approve(context.Background(), ByID(f.status(t, o).Requests[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	if after.ID != before.ID || !after.PairedAt.Equal(before.PairedAt) || after.Description != description {
		t.Errorf("paired browser = %+v (before: %+v), want it with the new description", after, before)
	}
	told(t, c.session, &channelv1.PairingApproved{})
	if bs, err := f.st.PairedBrowsers(context.Background()); err != nil || len(bs) != 1 || bs[0].Description != description {
		t.Errorf("paired browsers = %+v, %v; want the one, with the new description", bs, err)
	}
}

func TestDenyEndsThatRequestOnly(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	byCode := f.open(t, f.browser(t, l), o, l)
	byID := f.open(t, f.browser(t, l), o, l)

	r, err := f.svc.Deny(ByCode(byCode.code))
	if err != nil {
		t.Fatal(err)
	}
	if r.Code != byCode.code || r.Description != description {
		t.Errorf("Deny = %+v, want the request with code %s", r, byCode.code)
	}
	told(t, byCode.session, &channelv1.PairingDenied{})
	st := f.status(t, o)
	if st.State != Open || len(st.Requests) != 1 || st.Requests[0].Code != byID.code {
		t.Fatalf("status = %+v, want open with the other request", st)
	}

	if _, err := f.svc.Deny(ByID(st.Requests[0].ID)); err != nil {
		t.Fatal(err)
	}
	told(t, byID.session, &channelv1.PairingDenied{})
	if st := f.status(t, o); st.State != Open || len(st.Requests) != 0 {
		t.Errorf("status = %+v, want open without requests", st)
	}
	if bs, err := f.st.PairedBrowsers(context.Background()); err != nil || len(bs) != 0 {
		t.Errorf("paired browsers = %+v, %v; want none", bs, err)
	}
}

// A pending request is claimed for asking the owner by one caller at a time, until the claim ends; the
// claim stops neither an approval nor a denial.
func TestAskClaimsARequestUntilTheClaimEnds(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	id := f.status(t, o).Requests[0].ID

	r, until, err := f.svc.Ask(id, time.Minute)
	if err != nil || r.ID != id || r.Code != c.code || !until.Equal(f.clock.Now().Add(time.Minute)) {
		t.Fatalf("Ask = %+v, %v, %v; want the request, claimed for a minute", r, until, err)
	}
	f.clock.advance(time.Minute - time.Nanosecond)
	if _, _, err := f.svc.Ask(id, time.Minute); !errors.Is(err, ErrAsked) {
		t.Errorf("Ask while claimed = %v, want ErrAsked", err)
	}
	f.clock.advance(time.Nanosecond)
	if _, _, err := f.svc.Ask(id, time.Minute); err != nil {
		t.Errorf("Ask once the claim ended = %v, want it claimed again", err)
	}

	if _, err := f.svc.Deny(ByID(id)); err != nil {
		t.Fatalf("Deny of a claimed request = %v", err)
	}
	if _, _, err := f.svc.Ask(id, time.Minute); !errors.Is(err, ErrNoRequest) {
		t.Errorf("Ask of a denied request = %v, want ErrNoRequest", err)
	}
	if _, _, err := f.svc.Ask("0123456789abcdef", time.Minute); !errors.Is(err, ErrNoRequest) {
		t.Errorf("Ask of an unknown id = %v, want ErrNoRequest", err)
	}
}

func TestNoPendingRequestIsAnError(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	denied := f.open(t, f.browser(t, l), o, l)
	if _, err := f.svc.Deny(ByCode(denied.code)); err != nil {
		t.Fatal(err)
	}
	// Answered, but pending only once the browser sends its first message.
	unsent := f.start(t, f.browser(t, l), l)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	if _, err := unsent.handshake(t); err != nil {
		t.Fatal(err)
	}
	used, ul := f.offer(t)
	refused := f.open(t, f.browser(t, ul), used, ul)
	approved := f.open(t, f.browser(t, ul), used, ul)
	if _, err := f.svc.Approve(context.Background(), ByCode(approved.code)); err != nil {
		t.Fatal(err)
	}

	unshown := channel.PairingCode(l.InstanceKey, f.browser(t, l).Key(), l.Secret)

	for name, ref := range map[string]Ref{
		"unknown id":                 ByID("0123456789abcdef"),
		"code no browser showed":     ByCode(unshown),
		"denied request":             ByCode(denied.code),
		"before its first message":   ByCode(unsent.code),
		"used offer's other request": ByCode(refused.code),
		"approved request":           ByCode(approved.code),
		"no code nor id":             {},
	} {
		if _, err := f.svc.Approve(context.Background(), ref); !errors.Is(err, ErrNoRequest) {
			t.Errorf("%s: Approve = %v, want ErrNoRequest", name, err)
		}
		if _, err := f.svc.Deny(ref); !errors.Is(err, ErrNoRequest) {
			t.Errorf("%s: Deny = %v, want ErrNoRequest", name, err)
		}
	}
	_, err := f.svc.Deny(ByCode(denied.code))
	if want := `no pending pairing request with code "` + denied.code + `"`; err == nil || err.Error() != want {
		t.Errorf("error = %v, want %s", err, want)
	}
	_, err = f.svc.Approve(context.Background(), ByCode(unshown))
	if want := `no pending pairing request with code "` + unshown + `"`; err == nil || err.Error() != want {
		t.Errorf("error = %v, want %s", err, want)
	}
}

func TestExpiredOffersRequestIsNotPending(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	check := func(when string) {
		t.Helper()
		if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); !errors.Is(err, ErrNoRequest) {
			t.Errorf("%s: Approve = %v, want ErrNoRequest", when, err)
		}
		if _, err := f.svc.Deny(ByCode(c.code)); !errors.Is(err, ErrNoRequest) {
			t.Errorf("%s: Deny = %v, want ErrNoRequest", when, err)
		}
	}
	// Expired, but its expiry hasn't ended it yet.
	f.clock.set(o.ExpiresAt)
	check("at the expiry")
	f.clock.advance(0)
	check("once the expiry ended it")
}

func TestFailedApprovalLeavesTheOfferOpen(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := f.svc.Approve(cancelled, ByCode(c.code)); err == nil || errors.Is(err, ErrNoRequest) {
		t.Fatalf("Approve with the store failing = %v, want the store's error", err)
	}
	if st := f.status(t, o); st.State != Open || len(st.Requests) != 1 {
		t.Fatalf("status = %+v, want open with the request pending", st)
	}
	if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); err != nil {
		t.Fatal(err)
	}
	// The first message the browser gets: it was told nothing when the approval failed.
	told(t, c.session, &channelv1.PairingApproved{})
}

// What follows from a browser being paired is stored with the pairing, or neither is.
func TestApprovalPairsInOneTransactionWithWhatFollows(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	o, l := f.offer(t)
	c := f.open(t, f.browser(t, l), o, l)
	undone := errors.New("undone")
	f.svc.OnPaired(func(context.Context, store.PairedBrowser) error { return undone })
	if _, err := f.svc.Approve(ctx, ByCode(c.code)); !errors.Is(err, undone) {
		t.Fatalf("Approve = %v, want the error of what follows", err)
	}
	if bs, err := f.st.PairedBrowsers(ctx); err != nil || len(bs) != 0 {
		t.Errorf("paired browsers = %+v, %v; want none", bs, err)
	}

	var told store.PairedBrowser
	f.svc.OnPaired(func(ctx context.Context, b store.PairedBrowser) error {
		told = b
		// In the pairing's transaction, so it reads what isn't committed yet.
		_, err := f.st.PairedBrowser(ctx, b.StaticKey)
		return err
	})
	if b, err := f.svc.Approve(ctx, ByCode(c.code)); err != nil || told.ID != b.ID {
		t.Errorf("Approve = %+v, %v, telling of %+v; want the browser paired", b, err, told)
	}
}

func TestPairingStandsWhenTheConnectionDrops(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	browserT, instanceT := channeltest.Pipe()
	drops := &dropping{Transport: instanceT}
	c := f.startOver(t, b, l, description, browserT, drops)
	f.clock.waitTimers(t, AnswerDelay, 1)
	f.clock.advance(AnswerDelay)
	c.answered(t)
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == 1 })

	drops.drop.Store(true)
	if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); err != nil {
		t.Fatal(err)
	}
	c.waitServed(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if m, err := c.session.Receive(ctx); err == nil {
		t.Fatalf("the browser was told %s, want the connection dropped first", m.GetTypeUrl())
	}
	if err := f.channelHandshake(t, b); err != nil {
		t.Errorf("channel handshake from the approved key = %v, want it accepted", err)
	}
}

func TestPairedKeyIsToldOnlyWhileTheOfferIsRemembered(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	c := f.open(t, b, o, l)
	if _, err := f.svc.Approve(context.Background(), ByCode(c.code)); err != nil {
		t.Fatal(err)
	}
	told(t, c.session, &channelv1.PairingApproved{})
	f.clock.advance(Remembered)
	if _, err := f.start(t, b, l).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("paired key's handshake once the offer was forgotten = %v, want the connection closed", err)
	}
}

func TestRevokedKeyIsNotToldItIsPaired(t *testing.T) {
	f := newFixture(t)
	o, l := f.offer(t)
	b := f.browser(t, l)
	c := f.open(t, b, o, l)
	paired, err := f.svc.Approve(context.Background(), ByCode(c.code))
	if err != nil {
		t.Fatal(err)
	}
	told(t, c.session, &channelv1.PairingApproved{})
	if _, err := f.st.RemovePairedBrowser(context.Background(), paired.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.start(t, b, l).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
		t.Errorf("revoked key's handshake = %v, want the connection closed", err)
	}
}

func TestDenialHoldsAcrossAReconnection(t *testing.T) {
	for _, tc := range []struct {
		name string
		next int
	}{
		{"not back yet", notStarted},
		{"back in the delay", inTheDelay},
		{"back answered", answeredUnsent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			o, l := f.offer(t)
			b := f.browser(t, l)
			first := f.open(t, b, o, l)
			first.session.Close()
			first.waitServed(t)
			var next *conn
			if tc.next != notStarted {
				next = f.start(t, b, l)
				f.clock.waitTimers(t, AnswerDelay, 1)
			}
			if tc.next == answeredUnsent {
				f.clock.advance(AnswerDelay)
				if _, err := next.handshake(t); err != nil {
					t.Fatal(err)
				}
			}

			if _, err := f.svc.Deny(ByCode(first.code)); err != nil {
				t.Fatalf("Deny = %v", err)
			}
			if tc.next == notStarted {
				next = f.start(t, b, l)
				f.clock.waitTimers(t, AnswerDelay, 1)
			}
			if tc.next <= inTheDelay {
				f.clock.advance(AnswerDelay)
				if _, err := next.handshake(t); err != nil {
					t.Fatal(err)
				}
			}
			next.send(t)
			told(t, next.session, &channelv1.PairingDenied{})
			if st := f.status(t, o); len(st.Requests) != 0 {
				t.Errorf("requests after the denial = %+v, want none", st.Requests)
			}
		})
	}
}

// How far the browser's next connection got when the approval came.
const (
	notStarted = iota
	inTheDelay
	// answeredUnsent is answered, without the browser's first message yet.
	answeredUnsent
	pending
)

// The owner leaves the pair page to type its code where the agent runs, and on a phone the page's
// connection drops meanwhile and comes back with the same key, so the same code: the approval holds at
// every step of that.
func TestApprovalHoldsAcrossAReconnection(t *testing.T) {
	for _, tc := range []struct {
		name string
		// dropped is whether the instance saw the first connection end before the approval.
		dropped bool
		next    int
	}{
		{"dropped, not back yet", true, notStarted},
		{"dropped, back in the delay", true, inTheDelay},
		{"dropped, back answered", true, answeredUnsent},
		{"dropped, back pending", true, pending},
		{"both known, the new one in the delay", false, inTheDelay},
		{"both known, the new one answered", false, answeredUnsent},
		{"both known, the new one pending", false, pending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			o, l := f.offer(t)
			b := f.browser(t, l)
			first := f.open(t, b, o, l)
			if tc.dropped {
				first.session.Close()
				first.waitServed(t)
			}
			const back = "Chrome on Android"
			var next *conn
			if tc.next >= inTheDelay {
				next = f.startWith(t, b, l, back)
				f.clock.waitTimers(t, AnswerDelay, 1)
			}
			if tc.next >= answeredUnsent {
				f.clock.advance(AnswerDelay)
				if _, err := next.handshake(t); err != nil {
					t.Fatal(err)
				}
			}
			if tc.next == pending {
				next.send(t)
				f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == 1 && rs[0].Description == back })
			}

			paired, err := f.svc.Approve(context.Background(), ByCode(first.code))
			if err != nil {
				t.Fatalf("Approve = %v", err)
			}
			if !bytes.Equal(paired.StaticKey, b.Key()) {
				t.Errorf("paired browser = %+v, want the reconnecting browser's key", paired)
			}
			if !tc.dropped && tc.next != pending {
				told(t, first.session, &channelv1.PairingApproved{})
			}
			if tc.next == notStarted {
				next = f.startWith(t, b, l, back)
				f.clock.waitTimers(t, AnswerDelay, 1)
			}
			if tc.next <= inTheDelay {
				f.clock.advance(AnswerDelay)
				if _, err := next.handshake(t); err != nil {
					t.Fatal(err)
				}
			}
			if tc.next <= answeredUnsent {
				next.send(t)
			}
			told(t, next.session, &channelv1.PairingApproved{})
			if _, err := f.start(t, f.browser(t, l), l).handshake(t); !errors.Is(err, channeltest.ErrClosed) {
				t.Errorf("another browser's handshake after the approval = %v, want the connection closed", err)
			}
		})
	}
}
