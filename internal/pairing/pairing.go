// Package pairing pairs a browser with this instance through `shit pair`: an offer's link is opened by
// browsers, each of which shows a code the owner confirms where the agent runs, and until then waits as a
// pending request.
package pairing

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

const (
	// OfferLifetime is how long an offer can be used: long enough for the owner's code to travel through an
	// agent's chat, and to open the link and confirm it.
	OfferLifetime = 15 * time.Minute
	// Remembered is how long an ended offer is kept, so callers see how it ended.
	Remembered = 5 * time.Minute
	// AnswerDelay is how long a handshake waits for its answer, which bounds how fast requests are made.
	AnswerDelay = 2 * time.Second
	// MaxRequests is how many requests an offer holds, handshakes in progress included.
	MaxRequests = 3
	// ReconnectGrace is how long a pending request outlives its connection, so that an approval holds
	// while the pair page reconnects: the owner leaves the page to type its code, and on a phone the
	// page's connection drops meanwhile.
	ReconnectGrace = 30 * time.Second
	// maxDescription bounds, in characters, what a browser says it is.
	maxDescription = 100
	// handshakeTimeout bounds the handshake, its delay and the browser's first sealed message.
	handshakeTimeout = 10 * time.Second
)

var (
	// ErrNotFound means there is no offer with the id, or it was forgotten since it ended.
	ErrNotFound = errors.New("no such pairing offer")
	// ErrNoRequest means no pending request has the code or id.
	ErrNoRequest = errors.New("no pending pairing request")
	// ErrAsked means another caller claimed the request to ask the owner about it, and its claim holds.
	ErrAsked   = errors.New("another caller is asking the owner about this pairing request")
	errNotOpen = errors.New("pairing not open")
	errNoOffer = errors.New("the browser named no live pairing offer")
)

// State is how an offer stands.
type State string

const (
	// Open while browsers can make requests with its link.
	Open State = "open"
	// Approved once a request was approved, which ends the offer.
	Approved State = "approved"
	// Expired once its lifetime ran out unapproved.
	Expired State = "expired"
)

// Offer is a new offer.
type Offer struct {
	// ID names the offer to the CLI; it is no secret.
	ID string
	// Link is what the owner opens, the secret in its fragment.
	Link      string
	ExpiresAt time.Time
}

// OfferStatus is how an offer stands, with its pending requests while it is open.
type OfferStatus struct {
	ID        string
	State     State
	ExpiresAt time.Time
	Requests  []Request
	// Paired is the browser the approval paired, once Approved.
	Paired store.PairedBrowser
}

// Request is a browser's pending request, waiting for the owner to confirm its code.
type Request struct {
	// ID names the request to a harness; it is never 4 digits, so it can't be mistaken for a code.
	ID   string
	Code string
	// Description is what the browser says it is, to be shown as plain text.
	Description string
	// Host is where the connection came from, without the port, as its transport reports it.
	Host string
	At   time.Time
}

// Clock tells the time and runs timers.
type Clock interface {
	Now() time.Time
	// AfterFunc calls f once d has passed, unless stop is called first; stop reports whether it was.
	AfterFunc(d time.Duration, f func()) (stop func() bool)
}

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

func (systemClock) AfterFunc(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

type offer struct {
	id      string
	secret  []byte
	expires time.Time
	state   State
	endedAt time.Time
	// requests are the handshakes in progress, until their connections end, and the pending requests,
	// until ReconnectGrace after their connections end.
	requests map[*request]struct{}
	// codes are the codes requests have shown, by the browser key that showed each, until the offer ends.
	codes map[string][]byte
	// paired is the browser the approval paired.
	paired store.PairedBrowser
	// denied are the keys of the browsers denied, which a reconnection is told.
	denied map[string]struct{}
}

type request struct {
	offer       *offer
	key         []byte
	code        string
	description string
	host        string
	// Set once pending.
	id      string
	at      time.Time
	pending bool
	// ended is closed once the request is ended from outside its connection, which then tells the
	// browser outcome, or nothing if nil.
	ended   chan struct{}
	outcome proto.Message
}

// end ends r, which tells the browser outcome. Called with the service's lock held.
func (r *request) end(outcome proto.Message) {
	select {
	case <-r.ended:
	default:
		r.outcome = outcome
		close(r.ended)
	}
	delete(r.offer.requests, r)
}

func refused(reason channelv1.PairingRefused_Reason) *channelv1.PairingRefused {
	return &channelv1.PairingRefused{Reason: reason}
}

// Service holds the offers and their requests, in memory: an offer outlives its use by minutes, and a
// restarted daemon's CLI asks for a new one. Its methods are safe for concurrent use.
type Service struct {
	name  string
	link  func(fragment string) string
	clock Clock

	mu     sync.Mutex
	key    *ecdh.PrivateKey
	st     *store.Store
	ctx    context.Context
	offers map[string]*offer
	// asked holds when each claim to ask the owner about a request ends, by the request's id, which a
	// reconnected request keeps.
	asked   map[string]time.Time
	serving sync.WaitGroup
	// paired, when set, is OnPaired's.
	paired func(context.Context, store.PairedBrowser) error
	// changed, when set, is called with mu held whenever a request becomes pending or ends, so tests
	// wait on it.
	changed func()
}

// Option configures New.
type Option func(*Service)

// WithClock makes the service read the time and run its timers on c instead of the system clock.
func WithClock(c Clock) Option {
	return func(s *Service) { s.clock = c }
}

// New returns a service that browsers know the instance by as name, and whose links are link of the
// fragment they carry.
func New(name string, link func(fragment string) string, opts ...Option) *Service {
	s := &Service{name: name, link: link, clock: systemClock{}, offers: map[string]*offer{}, asked: map[string]time.Time{}}
	for _, o := range opts {
		o(s)
	}
	return s
}

// OnPaired has f called with each browser an approval pairs, in the transaction that pairs it, which f's error
// undoes. f must not call the service. It is called before Open.
func (s *Service) OnPaired(f func(ctx context.Context, b store.PairedBrowser) error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paired = f
}

// Open starts serving pairings for the instance whose key st holds; ctx bounds every connection.
func (s *Service) Open(ctx context.Context, st *store.Store) error {
	key, err := st.InstanceKey(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.key, s.st, s.ctx = key, st, ctx
	return nil
}

// Close stops serving pairings, and waits until every Serve has returned, or until ctx ends. The ctx
// Open got must have ended, which ends the connections.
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
		return fmt.Errorf("pairings still open: %w", ctx.Err())
	}
}

// Create makes a new offer. Its link carries the instance's key and the secret, in the fragment, which
// browsers don't send to the server.
func (s *Service) Create() (Offer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.key == nil {
		return Offer{}, errNotOpen
	}
	s.forget()
	secret := make([]byte, channel.SecretSize)
	rand.Read(secret)
	o := &offer{
		id:       hex.EncodeToString(channel.PairingOfferID(secret)),
		secret:   secret,
		expires:  s.clock.Now().Add(OfferLifetime),
		state:    Open,
		requests: map[*request]struct{}{},
		codes:    map[string][]byte{},
		denied:   map[string]struct{}{},
	}
	s.offers[o.id] = o
	s.clock.AfterFunc(OfferLifetime, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.endOffer(o, Expired, refused(channelv1.PairingRefused_REASON_EXPIRED))
	})
	link := channel.PairingLink{InstanceKey: s.key.PublicKey().Bytes(), Secret: secret}
	return Offer{ID: o.id, Link: s.link(link.Fragment()), ExpiresAt: o.expires}, nil
}

// List returns every offer the service remembers, oldest first, with the pending requests of the open
// ones.
func (s *Service) List() []OfferStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.forget()
	offers := make([]OfferStatus, 0, len(s.offers))
	for _, o := range s.offers {
		offers = append(offers, o.status())
	}
	slices.SortFunc(offers, func(a, b OfferStatus) int { return a.ExpiresAt.Compare(b.ExpiresAt) })
	return offers
}

// Status returns how the offer with id stands.
func (s *Service) Status(id string) (OfferStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.forget()
	o, ok := s.offers[id]
	if !ok {
		return OfferStatus{}, ErrNotFound
	}
	return o.status(), nil
}

func (o *offer) status() OfferStatus {
	st := OfferStatus{ID: o.id, State: o.state, ExpiresAt: o.expires, Paired: o.paired}
	for r := range o.requests {
		if r.pending {
			st.Requests = append(st.Requests, r.public())
		}
	}
	slices.SortFunc(st.Requests, func(a, b Request) int { return a.At.Compare(b.At) })
	return st
}

func (r *request) public() Request {
	return Request{ID: r.id, Code: r.code, Description: r.description, Host: r.host, At: r.at}
}

// forget drops the offers that ended long enough ago.
func (s *Service) forget() {
	now := s.clock.Now()
	for id, o := range s.offers {
		if o.state != Open && now.Sub(o.endedAt) >= Remembered {
			delete(s.offers, id)
		}
	}
}

// endOffer ends o as state, which tells its requests outcome and frees the codes they showed.
func (s *Service) endOffer(o *offer, state State, outcome proto.Message) {
	if o.state != Open {
		return
	}
	o.state, o.endedAt = state, s.clock.Now()
	for r := range o.requests {
		r.end(outcome)
	}
	o.codes = nil
	s.notify()
}

// Ref names a pending request: by the code its browser shows, or by its id.
type Ref struct {
	code, id string
}

// ByCode names the pending request whose browser shows code.
func ByCode(code string) Ref { return Ref{code: code} }

// ByID names the pending request with id.
func ByID(id string) Ref { return Ref{id: id} }

func (ref Ref) String() string {
	if ref.id != "" {
		return fmt.Sprintf("id %q", ref.id)
	}
	return fmt.Sprintf("code %q", ref.code)
}

// Approve pairs the browser of the pending request ref names, storing its key and description (a key
// already paired gets the new description), tells it so and ends its offer, whose other requests are
// told the offer was used. It returns the paired browser, or an error wrapping ErrNoRequest.
func (s *Service) Approve(ctx context.Context, ref Ref) (store.PairedBrowser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.pending(ref)
	if err != nil {
		return store.PairedBrowser{}, err
	}
	// Stored before the browser is told, so the pairing stands even if telling it fails; the lock, held
	// meanwhile, keeps another approval from pairing a second browser with the offer.
	var b store.PairedBrowser
	err = s.st.Tx(ctx, func(ctx context.Context) error {
		var err error
		if b, err = s.st.PairBrowser(ctx, r.key, r.description); err != nil || s.paired == nil {
			return err
		}
		return s.paired(ctx, b)
	})
	if err != nil {
		return store.PairedBrowser{}, err
	}
	// A reconnection of the browser, still in its handshake, is told too.
	for other := range r.offer.requests {
		if bytes.Equal(other.key, r.key) {
			other.end(&channelv1.PairingApproved{})
		}
	}
	r.offer.paired = b
	s.endOffer(r.offer, Approved, refused(channelv1.PairingRefused_REASON_USED))
	return b, nil
}

// approved reports whether o paired the browser with key, and it is paired still.
func (s *Service) approved(ctx context.Context, o *offer, key []byte) bool {
	if o.state != Approved || !bytes.Equal(o.paired.StaticKey, key) {
		return false
	}
	_, err := s.st.PairedBrowser(ctx, key)
	return err == nil
}

// Deny tells the browser of the pending request ref names that the owner denied it, as well as its
// connections through the offer from then on, ends that request alone, and returns it. It returns an
// error wrapping ErrNoRequest if there is none.
func (s *Service) Deny(ref Ref) (Request, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.pending(ref)
	if err != nil {
		return Request{}, err
	}
	for other := range r.offer.requests {
		if bytes.Equal(other.key, r.key) {
			other.end(&channelv1.PairingDenied{})
		}
	}
	r.offer.denied[string(r.key)] = struct{}{}
	s.notify()
	return r.public(), nil
}

// Ask claims the pending request with id for d, for a caller about to ask the owner about it, so that
// callers asking the owner (MCP servers' forms) ask each request one at a time. It returns the request and
// when the claim ends, an error wrapping ErrNoRequest, or ErrAsked while another claim holds. Approving
// and denying need no claim.
func (s *Service) Ask(id string, d time.Duration) (Request, time.Time, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, err := s.pending(ByID(id))
	if err != nil {
		return Request{}, time.Time{}, err
	}
	now := s.clock.Now()
	for asked, until := range s.asked {
		if !now.Before(until) {
			delete(s.asked, asked)
		}
	}
	if _, ok := s.asked[id]; ok {
		return Request{}, time.Time{}, ErrAsked
	}
	until := now.Add(d)
	s.asked[id] = until
	return r.public(), until, nil
}

// pending returns the pending request ref names, in a live offer. Codes are reserved across live offers,
// so a code names one request at most.
func (s *Service) pending(ref Ref) (*request, error) {
	if s.key == nil {
		return nil, errNotOpen
	}
	now := s.clock.Now()
	for _, o := range s.offers {
		if o.state != Open || !now.Before(o.expires) {
			continue
		}
		for r := range o.requests {
			if r.pending && ref.names(r) {
				return r, nil
			}
		}
	}
	return nil, fmt.Errorf("%w with %s", ErrNoRequest, ref)
}

func (ref Ref) names(r *request) bool {
	if ref.id != "" {
		return r.id == ref.id
	}
	return ref.code != "" && r.code == ref.code
}

// Serve runs a pairing request a browser makes over t, from host, until its connection ends: the
// handshake, answered after a delay, then the request, pending until the browser is told how it ended.
// A browser whose request was approved while it reconnected is told so on its next connection.
func (s *Service) Serve(t channel.Transport, host string) error {
	s.mu.Lock()
	life, key := s.ctx, s.key
	if key == nil {
		s.mu.Unlock()
		t.Close()
		return errNotOpen
	}
	s.serving.Add(1)
	s.mu.Unlock()
	defer s.serving.Done()
	ctx, cancel := context.WithTimeout(life, handshakeTimeout)
	defer cancel()
	pr, err := channel.ReadPairing(ctx, t, key)
	if err != nil {
		return err
	}
	s.mu.Lock()
	o, r, answer := s.admit(ctx, pr, host)
	s.mu.Unlock()
	if o == nil {
		// Nobody learns from the answer whether an offer exists.
		pr.Close()
		return errNoOffer
	}
	if r != nil {
		defer s.leave(r)
	}
	if err := s.wait(ctx, AnswerDelay); err != nil {
		pr.Close()
		return err
	}
	s.mu.Lock()
	live := true
	switch {
	case o.state == Open:
		if answer == nil {
			answer = s.show(r)
		}
	case s.approved(ctx, o, pr.BrowserKey):
		answer = &channelv1.PairingApproved{}
	default:
		live = false
	}
	s.mu.Unlock()
	if !live {
		// Ended during the delay, so answered as if it had ended before.
		pr.Close()
		return errNoOffer
	}
	session, err := pr.Answer(ctx, o.secret, channel.PairingWelcome{Name: s.name})
	if err != nil {
		return err
	}
	defer session.Close()
	received := make(chan error, 2)
	go func() {
		_, err := session.Receive(life)
		received <- err
		// The browser sends nothing more: reading tells when the connection ends.
		for err == nil {
			if _, err = session.Receive(life); err != nil {
				received <- err
			}
		}
	}()
	var ended <-chan struct{}
	if r != nil {
		ended = r.ended
	}
	// A recorded first handshake message can be replayed, so the browser shows it holds the secret
	// before its request is pending. Telling it how the
	// request ended waits for it too, so the browser's message isn't left unread when the connection
	// closes.
	select {
	case err := <-received:
		if err != nil {
			return err
		}
	case <-ctx.Done():
		return ctx.Err()
	}
	if answer != nil {
		return s.tell(life, session, answer)
	}
	s.mu.Lock()
	s.pend(r)
	s.mu.Unlock()
	select {
	case err := <-received:
		return err
	case <-ended:
		return s.tell(life, session, r.outcome)
	}
}

// admit looks up the offer a request names and decides whether it may take a place in it, limits being
// what keeps guessing and matching a code seen out.
// It returns a nil offer if the request gets no answer at all, else either the request, which
// holds its place until its connection ends, or the answer the browser gets. Whether its code is taken
// is decided once it is answered (show), since another request may show the code during the delay.
func (s *Service) admit(ctx context.Context, pr *channel.PairingRequest, host string) (*offer, *request, proto.Message) {
	s.forget()
	o, ok := s.offers[hex.EncodeToString(pr.Hello.GetOffer())]
	if ok && s.approved(ctx, o, pr.BrowserKey) {
		return o, nil, &channelv1.PairingApproved{}
	}
	if !ok || o.state != Open || !s.clock.Now().Before(o.expires) {
		return nil, nil, nil
	}
	if _, ok := o.denied[string(pr.BrowserKey)]; ok {
		return o, nil, &channelv1.PairingDenied{}
	}
	r := &request{
		offer:       o,
		key:         pr.BrowserKey,
		code:        pr.Code(o.secret),
		description: describe(pr.Hello.GetDescription()),
		host:        host,
		ended:       make(chan struct{}),
	}
	held := 0
	for other := range o.requests {
		// A reload replaces the browser's pending request rather than taking another place.
		if !other.pending || !bytes.Equal(other.key, r.key) {
			held++
		}
	}
	if held >= MaxRequests {
		return o, nil, refused(channelv1.PairingRefused_REASON_BUSY)
	}
	o.requests[r] = struct{}{}
	return o, r, nil
}

// taken reports whether another key showed r's code, in any open offer.
func (s *Service) taken(r *request) bool {
	for _, o := range s.offers {
		if k, ok := o.codes[r.code]; ok && !bytes.Equal(k, r.key) {
			return true
		}
	}
	return false
}

// show reserves r's code once the browser is about to show it, or returns the refusal if another key
// showed it meanwhile. Called while r's offer is open.
func (s *Service) show(r *request) proto.Message {
	if s.taken(r) {
		delete(r.offer.requests, r)
		return refused(channelv1.PairingRefused_REASON_CODE_TAKEN)
	}
	r.offer.codes[r.code] = r.key
	return nil
}

// pend makes r pending, replacing the pending request the same browser made before, whose id and time it
// takes: it is the same request, reconnected, so callers don't show it again.
func (s *Service) pend(r *request) {
	select {
	case <-r.ended:
		return
	default:
	}
	r.id, r.at, r.pending = newID(), s.clock.Now(), true
	for other := range r.offer.requests {
		if other != r && other.pending && bytes.Equal(other.key, r.key) {
			r.id, r.at = other.id, other.at
			other.end(nil)
		}
	}
	s.notify()
}

// leave ends r once its connection has, unless it is pending: then it waits ReconnectGrace for the
// browser to come back, which replaces it (pend), and can be approved meanwhile.
func (s *Service) leave(r *request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := r.offer.requests[r]; !ok {
		return
	}
	if !r.pending {
		delete(r.offer.requests, r)
		s.notify()
		return
	}
	s.clock.AfterFunc(ReconnectGrace, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if _, ok := r.offer.requests[r]; ok {
			r.end(nil)
			s.notify()
		}
	})
}

func (s *Service) notify() {
	if s.changed != nil {
		s.changed()
	}
}

// tell sends the browser outcome, if any.
func (s *Service) tell(life context.Context, session *channel.Session, outcome proto.Message) error {
	if outcome == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(life, handshakeTimeout)
	defer cancel()
	return session.Send(ctx, outcome)
}

func (s *Service) wait(ctx context.Context, d time.Duration) error {
	fired := make(chan struct{})
	stop := s.clock.AfterFunc(d, func() { close(fired) })
	defer stop()
	select {
	case <-fired:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// describe makes what a browser says it is safe to show as plain text: control and format characters
// (which include the bidirectional overrides) removed, and its length bounded.
func describe(d string) string {
	d = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, d)
	if r := []rune(d); len(r) > maxDescription {
		d = string(r[:maxDescription])
	}
	return d
}

// newID returns a request id: 16 hex digits, so never 4 digits.
func newID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}
