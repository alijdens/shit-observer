package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/coder/websocket"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/store"
)

// startLimitedDaemon is startSharingDaemon through a relay with the hosted one's limits, to which every peer comes from
// the address it says.
func startLimitedDaemon(t *testing.T) *sharingDaemon {
	t.Helper()
	return startSharingDaemonWith(t, relay.Options{Limits: relay.DefaultLimits(), BehindCloudflare: true})
}

const (
	ownersIP  = "192.0.2.1"
	anotherIP = "192.0.2.2"
)

// worksForTheOwner has the owner connect, comment on the review and get the events of it, and another browser pair and
// do the same, while watching follows the review from before.
func (d *sharingDaemon) worksForTheOwner(t *testing.T, handle string, watching *peer) {
	t.Helper()
	hear := func(p *peer, thread uint64) {
		t.Helper()
		hears(t, p, "the owner's comment", func(e *appv1.ThreadCreated) bool { return e.GetThread().GetId() == thread })
	}
	owner, err := d.connectFrom(t, d.owner.browser, ownersIP)
	if err != nil {
		t.Fatalf("the owner connecting: %v", err)
	}
	owner.follows(t, handle)
	thread := owner.comments(t, handle, "", "Which version?").GetThread()
	hear(owner, thread)
	hear(watching, thread)

	b := channeltest.NewBrowser(t)
	d.pairsFrom(t, b, "tablet", anotherIP)
	tablet, err := d.connectFrom(t, b, anotherIP)
	if err != nil {
		t.Fatalf("the browser just paired connecting: %v", err)
	}
	tablet.follows(t, handle)
	hear(watching, tablet.comments(t, handle, "", "And why?").GetThread())
}

// strangersKeepTrying has strangers, who know the instance's id alone, connect with keys nobody knows and pair with
// made-up links over and over, and returns once each was refused. They go on until stop, which wants some refused since.
func (d *sharingDaemon) strangersKeepTrying(t *testing.T) (stop func()) {
	t.Helper()
	// The relay lets 8 connections wait for an instance's answer. This many leave the owner a place. More at once can take
	// them all, which is accepted.
	const strangers = 4
	ctx, cancel := context.WithCancel(t.Context())
	var refused atomic.Int64
	var trying, starting sync.WaitGroup
	starting.Add(strangers)
	try := func(b channeltest.Browser, ip string) error {
		ws, err := d.dial(t, "/channel", ip)
		if err != nil {
			return err
		}
		defer ws.CloseNow()
		if _, err := channel.Initiate(ctx, connections.WebSocketTransport(ws), b.ECDH, d.owner.key); !errors.Is(err, channel.ErrNotPaired) {
			return fmt.Errorf("connecting: %v, want it refused", err)
		}
		pairing, err := d.dial(t, "/pair/channel", ip)
		if err != nil {
			return err
		}
		defer pairing.CloseNow()
		made := channel.PairingLink{InstanceKey: d.owner.key.Bytes(), Secret: make([]byte, channel.SecretSize)}
		rand.Read(made.Secret)
		if _, _, err := channel.InitiatePairing(ctx, connections.WebSocketTransport(pairing), b.ECDH, made, "stranger"); err == nil {
			return errors.New("it pairs with a made-up link")
		}
		return nil
	}
	for i := range strangers {
		b := channeltest.NewBrowser(t)
		trying.Go(func() {
			started := sync.OnceFunc(starting.Done)
			defer started()
			for n := 0; ctx.Err() == nil; n++ {
				// The relay lets an address, an IPv6 one's /64, pair 10 times a minute.
				if err := try(b, fmt.Sprintf("2001:db8:%x:%x::1", i, n/10)); err != nil {
					if ctx.Err() == nil {
						t.Errorf("a stranger: %v", err)
					}
					return
				}
				refused.Add(1)
				started()
			}
		})
	}
	end := func() {
		cancel()
		trying.Wait()
	}
	t.Cleanup(end)
	starting.Wait()
	before := refused.Load()
	return func() {
		t.Helper()
		if refused.Load() == before {
			t.Error("no stranger was refused during the owner's work")
		}
		end()
	}
}

func TestGuestsAndStrangersAtEveryLimitLeaveTheOwnerAlone(t *testing.T) {
	ctx := t.Context()
	d := startLimitedDaemon(t)
	first, second, third := d.review(t, "spec.md"), d.review(t, "other.md"), d.review(t, "third.md")
	watching, err := d.connectFrom(t, d.owner.browser, ownersIP)
	if err != nil {
		t.Fatal(err)
	}
	watching.follows(t, first)
	inFirst, inSecond, inThird := watching.shares(t, first), watching.shares(t, second), watching.shares(t, third)

	// The shares are full of guests and of who waits, and the review of what guests wrote.
	guests := make([]channeltest.Browser, 5)
	for i := range guests {
		guests[i] = channeltest.Guest(t, d.st, first)
	}
	for i := len(guests); i < 50; i++ {
		channeltest.NewBrowser(t).Ask(t, d.st, first, store.GuestDenied)
	}
	for range 10 {
		channeltest.NewBrowser(t).Ask(t, d.st, second, store.GuestWaiting)
	}
	d.stands(t, "a 51st guest", channeltest.NewBrowser(t), inFirst, nil, channelv1.JoinAnswer_STANDING_FULL)
	d.stands(t, "an 11th waiting", channeltest.NewBrowser(t), inSecond, nil, channelv1.JoinAnswer_STANDING_TOO_MANY_WAITING)
	from := store.GuestRef{ID: d.asked(t, first, guests[0]).ID, Name: "Ana"}
	for range 100 {
		if _, err := d.st.CreateGuestThread(ctx, first, store.SharedDoc, store.Anchor{Version: 1, Start: 12, End: 17, Quote: "Redis"}, from, strings.Repeat("a", 10<<10)); err != nil {
			t.Fatal(err)
		}
	}

	// Strangers hold sockets that say nothing, to connect and to pair.
	idle := func(path, ip string, n int) {
		for range n {
			if _, err := d.dial(t, path, ip); err != nil {
				t.Fatalf("a stranger's socket: %v", err)
			}
		}
	}
	for i := range 3 {
		idle("/channel", fmt.Sprintf("198.51.100.%d", i), 20)
		idle("/pair/channel", fmt.Sprintf("198.51.100.%d", 10+i), 10)
	}

	// Four guests hold all the connections guests have: one uploads a message it never ends, one stalls once its
	// handshake is answered, and one sends far more than its turns.
	type held struct {
		*peer
		what string
	}
	var open []held
	for i, b := range guests[:4] {
		for j, what := range []string{"uploads", "stalls", "floods"} {
			p, err := d.connectFrom(t, b, fmt.Sprintf("203.0.113.%d", i*3+j))
			if err != nil {
				t.Fatalf("guest %d's connection that %s: %v", i, what, err)
			}
			open = append(open, held{p, what})
			switch what {
			case "uploads":
				p.follows(t, first)
				w, err := p.ws.Writer(ctx, websocket.MessageBinary)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := w.Write(make([]byte, 100<<10)); err != nil {
					t.Fatal(err)
				}
			case "floods":
				for range 40 {
					if _, err := p.post(ctx, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: first}); err != nil {
						t.Fatal(err)
					}
					if _, err := p.post(ctx, "CreateThread", onRedis(first, "Ana", "Hi")); err != nil {
						t.Fatal(err)
					}
				}
			}
		}
	}
	if _, err := d.connectFrom(t, guests[4], "203.0.113.100"); err == nil || errors.Is(err, channel.ErrNotPaired) {
		t.Errorf("a 13th connection of guests: %v, want it turned away for the limit", err)
	}
	d.stall(t, inFirst, 3)
	d.stall(t, inSecond, 3)
	d.stall(t, inThird, 2)
	if a, err := d.join(t, channeltest.NewBrowser(t), inThird, nil); !errors.Is(err, channel.ErrBusy) {
		t.Errorf("a 9th join = %v, %v; want ErrBusy", a, err)
	}

	stop := d.strangersKeepTrying(t)
	d.worksForTheOwner(t, first, watching)
	stop()

	for _, p := range open {
		p.mu.Lock()
		// The instance ends one that stalls after a while.
		if p.err != nil && p.what != "stalls" {
			t.Errorf("the connection that %s ended before the owner's work did: %v", p.what, p.err)
		}
		p.mu.Unlock()
	}
	if held, err := d.st.ReviewContent(ctx, first); err != nil || held.GuestThreads != 100 {
		t.Errorf("the review holds %+v, %v; want the 100 threads guests may start", held, err)
	}
}

func TestGuestsPastTheirBytesLeaveTheOwnerAlone(t *testing.T) {
	d := startLimitedDaemon(t)
	const size = 8 << 20
	writeFile(t, filepath.Join(d.work, "shot.png"), "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"+strings.Repeat("\x00", size-16))
	handle := d.reviewOf(t, "spec.md", "# Spec\n\nUse Redis.\n\n![A shot](shot.png)")
	watching, err := d.connectFrom(t, d.owner.browser, ownersIP)
	if err != nil {
		t.Fatal(err)
	}
	watching.follows(t, handle)

	ctx, cancel := context.WithTimeout(t.Context(), 6*waitTimeout)
	defer cancel()
	b, other := channeltest.Guest(t, d.st, handle), channeltest.Guest(t, d.st, handle)
	guest, err := d.connectFrom(t, b, "203.0.113.1")
	if err != nil {
		t.Fatal(err)
	}
	idle, err := d.connectFrom(t, other, "203.0.113.2")
	if err != nil {
		t.Fatal(err)
	}
	idle.follows(t, handle)
	images := 0
	for ; ; images++ {
		id, err := guest.post(ctx, "GetDocImage", &appv1.GetDocImageRequest{Review: handle, Link: "shot.png"})
		if err != nil {
			break
		}
		if _, err := guest.answer(ctx, id); err != nil {
			break
		}
		guest.forget()
	}
	if want := 256<<20/size - 1; ctx.Err() != nil || images != want {
		t.Fatalf("a guest got %d images of 8 MiB (%v), want %d, the most in 256 MiB with what else was sent", images, ctx.Err(), want)
	}
	idle.ended(t, "all guests together went past their bytes")
	for _, b := range []channeltest.Browser{b, other} {
		if _, err := d.connectFrom(t, b, "203.0.113.3"); err == nil || errors.Is(err, channel.ErrNotPaired) {
			t.Errorf("a guest connecting past their bytes: %v, want it turned away for the limit", err)
		}
	}
	d.worksForTheOwner(t, handle, watching)
}
