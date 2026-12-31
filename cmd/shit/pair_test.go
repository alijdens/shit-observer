package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/pairing"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/version"
)

// pairingClock answers handshakes at once, instead of after pairing's delay, and runs the other timers
// (the links' expiry) when the test expires the links.
type pairingClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []func()
}

func (c *pairingClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *pairingClock) AfterFunc(d time.Duration, f func()) func() bool {
	if d == pairing.AnswerDelay {
		go f()
		return func() bool { return false }
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.timers = append(c.timers, f)
	return func() bool { return false }
}

// expire moves the time past every link's lifetime and runs the timers.
func (c *pairingClock) expire() {
	c.mu.Lock()
	c.now = c.now.Add(pairing.OfferLifetime)
	fs := c.timers
	c.timers = nil
	c.mu.Unlock()
	for _, f := range fs {
		f()
	}
}

type pairingDaemon struct {
	url   string
	clock *pairingClock
	st    *store.Store
}

// startPairingDaemon runs, until the test ends, a daemon in the test's process serving pairing and the
// paired browsers as `shit daemon run` does, on the socket the CLI connects to, but on a clock the test
// controls.
func startPairingDaemon(t *testing.T) *pairingDaemon {
	t.Helper()
	env := setSocketEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	st, err := store.Open(ctx, dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.InstanceKey(ctx); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	clock := &pairingClock{now: time.Now()}
	pair := pairing.New("test instance", func(fragment string) string { return srv.URL + "/pair#" + fragment }, pairing.WithClock(clock))
	mux.Handle("/pair/channel", connections.WebSocketFrom(pair.Serve))
	conns := connections.New(appapi.NewRouter().Serve)
	d := daemon.New(socket.Path(), version.Version, daemon.WithPairings(pair), daemon.WithDevices(conns))
	d.Register(daemon.Hook{Name: "connections", Start: func(ctx context.Context) error { return conns.Open(ctx, st) }, Stop: conns.Close})
	d.Register(daemon.Hook{Name: "pairing", Start: func(ctx context.Context) error { return pair.Open(ctx, st) }, Stop: pair.Close})
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
		srv.Close()
		st.Close()
	})
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped before it was ready: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	return &pairingDaemon{url: srv.URL, clock: clock, st: st}
}

type openedLink struct {
	session *channel.Session
	code    string
	key     []byte
}

// open opens link from a new browser that says it is description, and returns once its request is
// pending.
func (d *pairingDaemon) open(t *testing.T, ctx context.Context, link, description string) openedLink {
	t.Helper()
	fragment, ok := strings.CutPrefix(link, d.url+"/pair#")
	if !ok {
		t.Fatalf("link %q isn't a pairing link of %s", link, d.url)
	}
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(d.url, "http")+"/pair/channel", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	b := channeltest.NewBrowser(t)
	s, _, err := channel.InitiatePairing(ctx, connections.WebSocketTransport(ws), b.ECDH, l, description)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	return openedLink{session: s, code: channel.PairingCode(l.InstanceKey, b.Key(), l.Secret), key: b.Key()}
}

// told fails unless the browser is told want next.
func (o openedLink) told(t *testing.T, ctx context.Context, want proto.Message) {
	t.Helper()
	m, err := o.session.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := want.ProtoReflect().New().Interface()
	if err := m.UnmarshalTo(got); err != nil || !proto.Equal(got, want) {
		t.Fatalf("browser told %v, %v; want %v", m, err, want)
	}
}

// command runs the CLI with args until it returns, while the test reads its output.
type running struct {
	out  *bufio.Reader
	done chan error
	seen strings.Builder
}

func startCommand(ctx context.Context, args ...string) *running {
	r, w := io.Pipe()
	c := &running{out: bufio.NewReader(r), done: make(chan error, 1)}
	go func() {
		err := run(ctx, w, args)
		w.Close()
		c.done <- err
	}()
	return c
}

// expect reads the output until it has printed want since the last expect, and returns what it printed
// up to the end of want.
func (c *running) expect(t *testing.T, want string) string {
	t.Helper()
	for !strings.Contains(c.seen.String(), want) {
		b, err := c.out.ReadByte()
		if err != nil {
			t.Fatalf("output ended without %q: %q, %v", want, c.seen.String(), <-c.done)
		}
		c.seen.WriteByte(b)
	}
	s := c.seen.String()
	c.seen.Reset()
	return s
}

// line reads the next line of output.
func (c *running) line(t *testing.T) string {
	t.Helper()
	return strings.TrimSuffix(c.expect(t, "\n"), "\n")
}

// wait returns the command's error once it returned, with the output left unread.
func (c *running) wait(t *testing.T) (string, error) {
	t.Helper()
	rest, _ := io.ReadAll(c.out)
	select {
	case err := <-c.done:
		return c.seen.String() + string(rest), err
	case <-time.After(waitTimeout):
		t.Fatal("command didn't return")
		return "", nil
	}
}

// fakeTerminal makes the owner's input the lines written to the returned writer, from a terminal or not.
func fakeTerminal(t *testing.T, isTerminal bool) io.Writer {
	t.Helper()
	r, w := io.Pipe()
	prev := terminal
	terminal = func() (io.Reader, bool) { return r, isTerminal }
	t.Cleanup(func() {
		terminal = prev
		w.Close()
	})
	return w
}

func runOutput(t *testing.T, ctx context.Context, args ...string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	err := run(ctx, &out, args)
	return out.String(), err
}

// The owner types into `shit pair` the code their browser shows; a wrong one, or one a browser on
// another link shows, is said so and asked again.
func TestPairOnATerminal(t *testing.T) {
	d := startPairingDaemon(t)
	owner := fakeTerminal(t, true)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()

	pair := startCommand(ctx, "pair", "--no-browser")
	link := strings.TrimPrefix(pair.line(t), "Open: ")
	if got := pair.line(t); got != "Waiting for a browser…" {
		t.Fatalf("pair printed %q, want that it waits", got)
	}
	browser := d.open(t, ctx, link, "Firefox on Linux")
	if got, want := pair.line(t), "Firefox on Linux (127.0.0.1) asks to pair, code "+browser.code+"."; got != want {
		t.Fatalf("pair printed %q, want %q", got, want)
	}
	pair.expect(t, "Type the code your browser shows: ")

	wrong := "0000"
	if browser.code == wrong {
		wrong = "1111"
	}
	io.WriteString(owner, wrong+"\n")
	if got, want := pair.line(t), "No browser asking to pair through this link shows "+wrong+": check the code your browser shows."; got != want {
		t.Fatalf("pair printed %q, want %q", got, want)
	}
	pair.expect(t, "Type the code your browser shows: ")

	// The code of a browser on another link pairs nothing here, so this link stays the one approved.
	c, err := connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	created, err := c.CreatePairingOfferWithResponse(ctx)
	if err != nil || created.JSON201 == nil {
		t.Fatalf("creating another link = %v, %v", created, err)
	}
	elsewhere := d.open(t, ctx, created.JSON201.Link, "Chrome on Windows")
	io.WriteString(owner, elsewhere.code+"\n")
	if got, want := pair.line(t), "No browser asking to pair through this link shows "+elsewhere.code+": check the code your browser shows."; got != want {
		t.Fatalf("pair printed %q, want %q", got, want)
	}
	pair.expect(t, "Type the code your browser shows: ")

	io.WriteString(owner, browser.code+"\n")
	if got := pair.line(t); !strings.HasPrefix(got, "✔ Paired: Firefox on Linux (") {
		t.Errorf("pair printed %q, want the paired browser", got)
	}
	if out, err := pair.wait(t); err != nil || out != "" {
		t.Fatalf("pair = %v, and printed %q after pairing; want it done", err, out)
	}
	browser.told(t, ctx, &channelv1.PairingApproved{})
	if b, err := d.st.PairedBrowser(ctx, browser.key); err != nil || b.Description != "Firefox on Linux" {
		t.Errorf("paired browser = %+v, %v; want the browser whose code was typed", b, err)
	}
	if _, err := d.st.PairedBrowser(ctx, elsewhere.key); err == nil {
		t.Errorf("the browser on the other link is paired; want only the one on this link")
	}
}

// Run by an agent, `shit pair` prints each request and waits; a harness watches the requests as JSON,
// and the owner denies one by its code and approves another by its id.
func TestPairWithoutATerminal(t *testing.T) {
	d := startPairingDaemon(t)
	fakeTerminal(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()

	watchCtx, stopWatching := context.WithCancel(ctx)
	defer stopWatching()
	watch := startCommand(watchCtx, "pair", "--requests", "--json")
	pair := startCommand(ctx, "pair", "--no-browser")
	link := strings.TrimPrefix(pair.line(t), "Open: ")
	pair.line(t)

	intruder := d.open(t, ctx, link, "Chrome on Windows")
	if got, want := pair.line(t), "Chrome on Windows (127.0.0.1) asks to pair, code "+intruder.code+": ask the owner for the code their browser shows, and approve with `shit approve <code>`"; got != want {
		t.Fatalf("pair printed %q, want %q", got, want)
	}
	event := func() requestEvent {
		t.Helper()
		var e requestEvent
		if err := json.Unmarshal([]byte(watch.line(t)), &e); err != nil {
			t.Fatal(err)
		}
		return e
	}
	if e := event(); e.Event != "pending" || e.Code != intruder.code || e.Description != "Chrome on Windows" || e.Address != "127.0.0.1" || e.Id == "" || e.Offer == "" {
		t.Fatalf("watch printed %+v, want the intruder's pending request", e)
	}

	out, err := runOutput(t, ctx, "deny", intruder.code)
	if want := "Denied: Chrome on Windows (127.0.0.1), code " + intruder.code + "\n"; err != nil || out != want {
		t.Fatalf("deny = %q, %v; want %q", out, err, want)
	}
	intruder.told(t, ctx, &channelv1.PairingDenied{})
	if e := event(); e.Event != "ended" || e.Code != intruder.code {
		t.Fatalf("watch printed %+v, want the intruder's request ended", e)
	}
	if _, err := runOutput(t, ctx, "approve", intruder.code); err == nil || !strings.Contains(err.Error(), "no pending pairing request with code") {
		t.Fatalf("approve of a denied code = %v, want that no request has it", err)
	}

	owner := d.open(t, ctx, link, "Firefox on Linux")
	pair.line(t)
	pending := event()
	if pending.Code != owner.code {
		t.Fatalf("watch printed %+v, want the owner's request", pending)
	}
	out, err = runOutput(t, ctx, "approve", "--id", pending.Id)
	if err != nil || !strings.HasPrefix(out, "✔ Paired: Firefox on Linux (") {
		t.Fatalf("approve --id = %q, %v; want the owner's browser paired", out, err)
	}
	owner.told(t, ctx, &channelv1.PairingApproved{})
	if got := pair.line(t); !strings.HasPrefix(got, "✔ Paired: Firefox on Linux (") {
		t.Errorf("pair printed %q, want the paired browser", got)
	}
	if _, err := pair.wait(t); err != nil {
		t.Errorf("pair = %v, want it done once a browser is paired", err)
	}
	if e := event(); e.Event != "ended" || e.Id != pending.Id {
		t.Fatalf("watch printed %+v, want the owner's request ended", e)
	}
	stopWatching()
	if out, err := watch.wait(t); err != nil || out != "" {
		t.Errorf("watch = %v, printing %q; want it to end quietly once interrupted", err, out)
	}
}

func TestPairFailsOnceTheLinkExpires(t *testing.T) {
	d := startPairingDaemon(t)
	fakeTerminal(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	pair := startCommand(ctx, "pair", "--no-browser")
	pair.line(t)
	pair.line(t)
	d.clock.expire()
	if _, err := pair.wait(t); err == nil || !strings.Contains(err.Error(), "the link expired") {
		t.Errorf("pair = %v, want that the link expired", err)
	}
}

func TestPairFailsWhenTheDaemonForgotTheLink(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(srv.Close)
	c, err := api.NewClientWithResponses(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := watchOffer(ctx, &pairOutput{w: io.Discard}, c, "id", nil); err == nil || !strings.Contains(err.Error(), "daemon restarted") {
		t.Errorf("pair = %v, want that the daemon restarted", err)
	}
}

func TestDevices(t *testing.T) {
	d := startPairingDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if out, err := runOutput(t, ctx, "devices"); err != nil || !strings.Contains(out, "No browser is paired") {
		t.Fatalf("devices = %q, %v; want none paired", out, err)
	}
	firefox, err := d.st.PairBrowser(ctx, channeltest.NewBrowser(t).Key(), "Firefox on Linux")
	if err != nil {
		t.Fatal(err)
	}
	phone, err := d.st.PairBrowser(ctx, channeltest.NewBrowser(t).Key(), "Safari on iPhone")
	if err != nil {
		t.Fatal(err)
	}

	out, err := runOutput(t, ctx, "devices")
	if err != nil {
		t.Fatal(err)
	}
	rows := strings.Split(strings.TrimSpace(out), "\n")
	if len(rows) != 3 || !strings.HasPrefix(rows[1], firefox.ID+" ") || !strings.Contains(rows[1], "Firefox on Linux") || !strings.HasSuffix(rows[1], "never") || !strings.Contains(rows[2], "Safari on iPhone") {
		t.Fatalf("devices = %q, want both browsers, never seen", out)
	}

	if out, err := runOutput(t, ctx, "devices", "revoke", firefox.ID); err != nil || out != "Revoked: Firefox on Linux ("+firefox.ID+")\n" {
		t.Fatalf("devices revoke = %q, %v", out, err)
	}
	if _, err := runOutput(t, ctx, "devices", "revoke", firefox.ID); err == nil || !strings.Contains(err.Error(), "no paired browser") {
		t.Fatalf("devices revoke of a revoked browser = %v, want that none has the id", err)
	}
	// What was shared, even by a browser gone since.
	for range 2 {
		channeltest.Guest(t, d.st, channeltest.Review(t, d.st))
	}
	if _, err := d.st.LetInAlways(ctx, channeltest.NewBrowser(t).Key(), "Ana"); err != nil {
		t.Fatal(err)
	}
	if out, err := runOutput(t, ctx, "devices", "revoke", "--all"); err != nil || out != "Revoked: Safari on iPhone ("+phone.ID+")\nStopped sharing: 2 reviews\nNo longer always let in: 1 guest\n" {
		t.Fatalf("devices revoke --all = %q, %v", out, err)
	}
	if bs, err := d.st.PairedBrowsers(ctx); err != nil || len(bs) != 0 {
		t.Errorf("paired browsers after revoking all = %+v, %v; want none", bs, err)
	}
}

func TestPairingUsageErrors(t *testing.T) {
	// A usage error that regressed reaches this daemon, and not the owner's.
	setSocketEnv(t)
	for _, args := range [][]string{
		{"pair", "--requests"},
		{"pair", "--json"},
		{"pair", "--requests", "--json", "--no-browser"},
		{"approve"},
		{"approve", "--id"},
		{"approve", "--id", "x", "1234"},
		{"deny", "1234", "5678"},
		{"devices", "revoke"},
		{"devices", "revoke", "--all", "x"},
		{"devices", "forget", "x"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			var u usageError
			if _, err := runOutput(t, context.Background(), args...); !errors.As(err, &u) {
				t.Errorf("run(%q) = %v, want a usage error", args, err)
			}
		})
	}
}
