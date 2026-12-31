package joining

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/pairing"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// These tests run in a bubble, so nothing waits for real time.

// fakeReviews has the shares of secrets, and records what was joined.
type fakeReviews struct {
	mu      sync.Mutex
	secrets map[string][]byte
	joined  []joined
}

type joined struct {
	share, key, name string
}

func (r *fakeReviews) ShareSecret(_ context.Context, linkID []byte) ([]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	secret, ok := r.secrets[string(linkID)]
	if !ok {
		return nil, store.ErrNotFound
	}
	return secret, nil
}

func (r *fakeReviews) Join(ctx context.Context, linkID, key []byte, name string) (*channelv1.JoinAnswer, error) {
	if _, err := r.ShareSecret(ctx, linkID); err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.joined = append(r.joined, joined{string(linkID), string(key), name})
	return &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_WAITING, OwnerName: "Sam", Code: "0427"}, nil
}

type fixture struct {
	svc     *Service
	reviews *fakeReviews
	key     *ecdh.PrivateKey
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{reviews: &fakeReviews{secrets: map[string][]byte{}}, key: channeltest.NewBrowser(t).ECDH}
	f.svc = New(f.reviews)
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	f.svc.Open(ctx, f.key)
	return f
}

func (f *fixture) link(secret byte) channel.PairingLink {
	return channel.PairingLink{InstanceKey: f.key.PublicKey().Bytes(), Secret: bytes.Repeat([]byte{secret}, channel.SecretSize)}
}

// share shares a review with a link that has secret.
func (f *fixture) share(secret byte) channel.PairingLink {
	l := f.link(secret)
	f.reviews.mu.Lock()
	defer f.reviews.mu.Unlock()
	f.reviews.secrets[string(channel.ShareID(l.Secret))] = l.Secret
	return l
}

func (f *fixture) stop(l channel.PairingLink) {
	f.reviews.mu.Lock()
	defer f.reviews.mu.Unlock()
	delete(f.reviews.secrets, string(channel.ShareID(l.Secret)))
}

// dialedBack is the instance's end of a connection through the relay, which hands it the browser's first message
// again.
type dialedBack struct {
	channel.Transport
	first []byte
}

func (d *dialedBack) Receive(ctx context.Context) ([]byte, error) {
	if first := d.first; first != nil {
		d.first = nil
		return first, nil
	}
	return d.Transport.Receive(ctx)
}

// relayed serves the connection a browser opened, whose instance's end is t, as the relay's client does. The channel
// gets why it ended.
func (f *fixture) relayed(t *channeltest.Transport) <-chan error {
	served := make(chan error, 1)
	go func() {
		served <- func() error {
			ctx := context.Background()
			first, err := t.Receive(ctx)
			if err != nil {
				return err
			}
			answer, err := f.svc.Check(ctx, first)
			if err == nil {
				return f.svc.Serve(&dialedBack{t, first})
			}
			defer t.Close()
			if answer != nil {
				return errors.Join(err, t.Send(ctx, answer))
			}
			return err
		}()
	}()
	return served
}

// join joins with link as b does, under name unless it is nil.
func (f *fixture) join(b channeltest.Browser, l channel.PairingLink, name *string) (*channelv1.JoinAnswer, error) {
	browser, instance := channeltest.Pipe()
	served := f.relayed(instance)
	a, err := channel.Join(context.Background(), browser, b.ECDH, l, name)
	if serr := <-served; err == nil {
		err = serr
	}
	return a, err
}

// stall opens a join that never sends its question, and returns the browser's session and what it is served.
func (f *fixture) stall(t *testing.T, l channel.PairingLink) (*channel.Session, <-chan error) {
	t.Helper()
	browser, instance := channeltest.Pipe()
	served := f.relayed(instance)
	s, err := channel.InitiateJoin(context.Background(), browser, channeltest.NewBrowser(t).ECDH, l)
	if err != nil {
		t.Fatal(err)
	}
	return s, served
}

func (f *fixture) wantJoined(t *testing.T, want ...joined) {
	t.Helper()
	f.reviews.mu.Lock()
	defer f.reviews.mu.Unlock()
	if len(f.reviews.joined) != len(want) {
		t.Fatalf("%d browsers joined, want %d", len(f.reviews.joined), len(want))
	}
	for i, j := range f.reviews.joined {
		if j != want[i] {
			t.Errorf("joined %q, want %q", j, want[i])
		}
	}
}

func TestJoinAnswersTheBrowsersQuestion(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		l, b := f.share(1), channeltest.NewBrowser(t)
		want := &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_WAITING, OwnerName: "Sam", Code: "0427"}
		for _, name := range []*string{nil, proto.String("Ana")} {
			// It returns once the instance ended the connection.
			if a, err := f.join(b, l, name); err != nil || !proto.Equal(a, want) {
				t.Errorf("answer = %v, %v; want %v", a, err, want)
			}
		}
		share := string(channel.ShareID(l.Secret))
		f.wantJoined(t, joined{share, string(b.Key()), ""}, joined{share, string(b.Key()), "Ana"})
	})
}

// recording keeps what the instance sends through it.
type recording struct {
	channel.Transport
	sent [][]byte
}

func (r *recording) Send(ctx context.Context, frame []byte) error {
	r.sent = append(r.sent, frame)
	return r.Transport.Send(ctx, frame)
}

// What names no live share is turned away in silence, before the instance dials back and after. A pairing's
// message and its link are among it, and a join's at the pairing endpoint.
func TestWhatNamesNoShareGetsNoAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		ctx := t.Context()
		st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		if f.key, err = st.InstanceKey(ctx); err != nil {
			t.Fatal(err)
		}
		f.svc.Open(ctx, f.key)
		pair := pairing.New("laptop", func(fragment string) string { return fragment })
		if err := pair.Open(ctx, st); err != nil {
			t.Fatal(err)
		}
		o, err := pair.Create()
		if err != nil {
			t.Fatal(err)
		}
		offer, err := channel.ParsePairingFragment(o.Link)
		if err != nil {
			t.Fatal(err)
		}
		share := f.share(1)

		b := channeltest.NewBrowser(t)
		// first is the first message of a handshake that initiate starts.
		first := func(initiate func(channel.Transport)) []byte {
			browser, instance := channeltest.Pipe()
			go initiate(browser)
			m, err := instance.Receive(ctx)
			if err != nil {
				t.Fatal(err)
			}
			instance.Close()
			return m
		}
		join := func(l channel.PairingLink) []byte {
			return first(func(tr channel.Transport) { channel.InitiateJoin(ctx, tr, b.ECDH, l) })
		}
		pairs := func(l channel.PairingLink) []byte {
			return first(func(tr channel.Transport) { channel.InitiatePairing(ctx, tr, b.ECDH, l, "Firefox") })
		}
		for name, tc := range map[string]struct {
			first []byte
			serve func(channel.Transport) error
		}{
			"join: garbage":                            {[]byte("garbage"), f.svc.Serve},
			"join: a share that never was":             {join(f.link(9)), f.svc.Serve},
			"join: a pairing link's secret":            {join(offer), f.svc.Serve},
			"join: a pairing's message":                {pairs(offer), f.svc.Serve},
			"join: a pairing's message for the share":  {pairs(share), f.svc.Serve},
			"pairing: a share link's secret":           {pairs(share), func(t channel.Transport) error { return pair.Serve(t, "") }},
			"pairing: a join's message":                {join(share), func(t channel.Transport) error { return pair.Serve(t, "") }},
			"pairing: a join's message for the offer":  {join(offer), func(t channel.Transport) error { return pair.Serve(t, "") }},
			"join: a message cut short, for the share": {join(share)[:100], f.svc.Serve},
		} {
			if strings.HasPrefix(name, "join") {
				if answer, err := f.svc.Check(ctx, tc.first); err == nil || answer != nil {
					t.Errorf("%s: Check = %q, %v; want an error and no answer", name, answer, err)
				}
			}
			browser, instance := channeltest.Pipe()
			r := &recording{Transport: instance}
			if err := tc.serve(&dialedBack{r, tc.first}); err == nil || len(r.sent) != 0 {
				t.Errorf("%s: Serve = %v after sending %q, want an error and nothing sent", name, err, r.sent)
			}
			if !browser.Closed() {
				t.Errorf("%s: the connection is still open", name)
			}
		}
		f.wantJoined(t)
		if got, err := pair.Status(o.ID); err != nil || len(got.Requests) != 0 {
			t.Errorf("the offer has %v, %v; want no request", got.Requests, err)
		}
	})
}

// A share that stops once the browser has its handshake answers no question.
func TestShareStoppedDuringAJoinAnswersNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		l := f.share(1)
		s, served := f.stall(t, l)
		f.stop(l)
		if err := s.Send(t.Context(), &channelv1.JoinQuestion{Name: proto.String("Ana")}); err != nil {
			t.Fatal(err)
		}
		if m, err := s.Receive(t.Context()); err == nil {
			t.Errorf("the browser got %v, want nothing", m)
		}
		if err := <-served; !errors.Is(err, store.ErrNotFound) {
			t.Errorf("Serve = %v, want ErrNotFound", err)
		}
		f.wantJoined(t)
	})
}

// Whoever replays a recorded first message gets an answer they can't read, and can send no question.
func TestReplayedJoinAsksNothing(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		l := f.share(1)
		browser, instance := channeltest.Pipe()
		go channel.InitiateJoin(t.Context(), browser, channeltest.NewBrowser(t).ECDH, l)
		first, err := instance.Receive(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		instance.Close()

		replayer, instance := channeltest.Pipe()
		served := f.relayed(instance)
		if err := replayer.Send(t.Context(), first); err != nil {
			t.Fatal(err)
		}
		if _, err := replayer.Receive(t.Context()); err != nil {
			t.Fatalf("no answer to the replayed message: %v", err)
		}
		made, err := proto.Marshal(&channelv1.Frame{Kind: &channelv1.Frame_Sealed{Sealed: &channelv1.Sealed{Ciphertext: make([]byte, 64)}}})
		if err != nil {
			t.Fatal(err)
		}
		if err := replayer.Send(t.Context(), made); err != nil {
			t.Fatal(err)
		}
		if err := <-served; !errors.Is(err, channel.ErrRejected) {
			t.Errorf("Serve = %v, want ErrRejected", err)
		}
		f.wantJoined(t)
	})
}

func TestJoinThatAsksSomethingElseIsDropped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		s, served := f.stall(t, f.share(1))
		if err := s.Send(t.Context(), &emptypb.Empty{}); err != nil {
			t.Fatal(err)
		}
		if err := <-served; err == nil {
			t.Error("Serve returned no error")
		}
		f.wantJoined(t)
	})
}

// Whoever holds one link takes at most its share's joins, for as long as a handshake may take.
func TestJoinsInProgressAreBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		busy := func(l channel.PairingLink) bool {
			t.Helper()
			_, err := f.join(channeltest.NewBrowser(t), l, nil)
			if err != nil && !errors.Is(err, channel.ErrBusy) {
				t.Fatal(err)
			}
			return err != nil
		}
		first, second, third := f.share(1), f.share(2), f.share(3)
		start := time.Now()
		var stalled []<-chan error
		stall := func(l channel.PairingLink, n int) {
			t.Helper()
			for range n {
				_, served := f.stall(t, l)
				stalled = append(stalled, served)
			}
		}
		stall(first, maxJoinsPerShare)
		if !busy(first) {
			t.Error("a share with 3 joins in progress takes a 4th")
		}
		if busy(second) {
			t.Error("the joins of one share stop another's")
		}
		stall(second, maxJoinsPerShare)
		stall(third, maxJoins-2*maxJoinsPerShare)
		if !busy(third) || !busy(f.share(4)) {
			t.Error("an instance with 8 joins in progress takes a 9th")
		}
		for _, served := range stalled {
			if err := <-served; !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("Serve = %v, want a deadline exceeded", err)
			}
		}
		if d := time.Since(start); d != joinTimeout {
			t.Errorf("the stalled joins ended after %v, want %v", d, joinTimeout)
		}
		if busy(first) || busy(third) {
			t.Error("joins that ended still count")
		}
	})
}

// A join counts from the check, since the relay holds the browser until the instance dials back, but no longer than
// the relay does.
func TestCheckedJoinsCountUntilTheyOpen(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFixture(t)
		l := f.share(1)
		check := func() (first []byte, err error) {
			t.Helper()
			browser, instance := channeltest.Pipe()
			go channel.InitiateJoin(t.Context(), browser, channeltest.NewBrowser(t).ECDH, l)
			if first, err = instance.Receive(t.Context()); err != nil {
				t.Fatal(err)
			}
			instance.Close()
			answer, err := f.svc.Check(t.Context(), first)
			if (err != nil) != (answer != nil) {
				t.Errorf("Check = %q, %v; want an answer with the error alone", answer, err)
			}
			return first, err
		}
		var last []byte
		for range maxJoinsPerShare {
			var err error
			if last, err = check(); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := check(); !errors.Is(err, channel.ErrBusy) {
			t.Errorf("Check = %v, want ErrBusy while 3 are on their way", err)
		}
		time.Sleep(joinTimeout)
		for range maxJoinsPerShare {
			if _, err := check(); err != nil {
				t.Errorf("Check = %v once those before never came, want no error", err)
			}
		}
		// One that opens after its place was given away is told so on its connection.
		time.Sleep(joinTimeout)
		for range maxJoinsPerShare {
			f.stall(t, l)
		}
		_, instance := channeltest.Pipe()
		r := &recording{Transport: instance}
		if err := f.svc.Serve(&dialedBack{r, last}); !errors.Is(err, channel.ErrBusy) || len(r.sent) != 1 {
			t.Errorf("Serve = %v after sending %d frames, want ErrBusy and its answer", err, len(r.sent))
		}
		time.Sleep(joinTimeout)
	})
}

func TestClosedServiceTakesNoJoin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := &fixture{reviews: &fakeReviews{secrets: map[string][]byte{}}, key: channeltest.NewBrowser(t).ECDH}
		f.svc = New(f.reviews)
		ctx, cancel := context.WithCancel(t.Context())
		f.svc.Open(ctx, f.key)
		l := f.share(1)
		_, served := f.stall(t, l)
		cancel()
		if err := f.svc.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
		if len(f.svc.open) != 0 {
			t.Error("Close returned with a join still served")
		}
		if err := <-served; !errors.Is(err, context.Canceled) {
			t.Errorf("Serve = %v, want canceled", err)
		}
		if _, err := f.join(channeltest.NewBrowser(t), l, nil); err == nil {
			t.Error("a closed service took a join")
		}
	})
}
