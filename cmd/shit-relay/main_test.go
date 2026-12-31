package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"image"
	_ "image/png"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/version"
	"github.com/alijdens/shit-observer/internal/webserver"
	"github.com/alijdens/shit-observer/web"
)

const (
	app     = "https://app.shit.observer"
	appHost = "app.shit.observer"
)

// relayRun is a relay that run serves on a free loopback port, at app.
type relayRun struct {
	addr    string
	logFile string
	stop    func()
}

// start runs the relay with flags besides those start sets.
func start(t *testing.T, flags ...string) *relayRun {
	t.Helper()
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	logFile := filepath.Join(t.TempDir(), "relay.log")
	ctx, cancel := context.WithCancel(context.Background())
	bound := make(chan net.Addr, 1)
	done := make(chan error, 1)
	args := append([]string{"--listen", "127.0.0.1:0", "--app-origin", app, "--log-file", logFile}, flags...)
	go func() { done <- run(ctx, args, io.Discard, func(a net.Addr) { bound <- a }) }()
	var addr net.Addr
	select {
	case addr = <-bound:
	case err := <-done:
		t.Fatalf("run: %v", err)
	}
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		if err := <-done; err != nil {
			t.Errorf("run: %v", err)
		}
	}
	t.Cleanup(stop)
	return &relayRun{addr: addr.String(), logFile: logFile, stop: stop}
}

// ctx bounds each step, so a missing message or close fails the test instead of hanging it.
func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return c
}

func (r *relayRun) get(t *testing.T, host, path string) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx(t), http.MethodGet, "http://"+r.addr+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = host
	// A redirect is answered as it is.
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := noRedirect.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// dial upgrades path on the app host, with origin in Origin unless it's empty, as programs send none.
func (r *relayRun) dial(t *testing.T, path, origin string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	return r.dialWith(t, path, origin, http.Header{})
}

func (r *relayRun) dialWith(t *testing.T, path, origin string, h http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	if origin != "" {
		h.Set("Origin", origin)
	}
	c, resp, err := websocket.Dial(ctx(t), "ws://"+r.addr+path, &websocket.DialOptions{Host: appHost, HTTPHeader: h})
	if err == nil {
		t.Cleanup(func() { c.CloseNow() })
	}
	return c, resp, err
}

func (r *relayRun) mustDial(t *testing.T, path, origin string) *websocket.Conn {
	t.Helper()
	c, _, err := r.dial(t, path, origin)
	if err != nil {
		t.Fatalf("dial %s: %v", path, err)
	}
	return c
}

func closeCode(t *testing.T, c *websocket.Conn) relayv1.CloseCode {
	t.Helper()
	for {
		if _, _, err := c.Read(ctx(t)); err != nil {
			return relayv1.CloseCode(websocket.CloseStatus(err))
		}
	}
}

func receive(t *testing.T, c *websocket.Conn) *relayv1.RelayMessage {
	t.Helper()
	_, b, err := c.Read(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	var m relayv1.RelayMessage
	if err := proto.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return &m
}

func newID(t *testing.T) (*ecdh.PrivateKey, string) {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k, channel.InstanceID(k.PublicKey().Bytes())
}

// register registers key over a control connection, as an instance does: without an Origin.
func (r *relayRun) register(t *testing.T, key *ecdh.PrivateKey) *websocket.Conn {
	t.Helper()
	c := r.mustDial(t, "/relay/register", "")
	p, err := relay.Prove(key, receive(t, c).GetChallenge())
	if err != nil {
		t.Fatal(err)
	}
	b, err := proto.Marshal(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Proof{Proof: p}})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx(t), websocket.MessageBinary, b); err != nil {
		t.Fatal(err)
	}
	if receive(t, c).GetRegistered() == nil {
		t.Fatal("not registered")
	}
	return c
}

func TestServesTheAppWithTheDaemonsHeaders(t *testing.T) {
	r := start(t)
	line := webserver.LinePath(webserver.Line)
	assets, err := fs.ReadDir(web.Dist(), line[1:]+"/assets")
	if err != nil || len(assets) == 0 {
		t.Fatalf("the bundle's assets: %v", err)
	}
	for _, tc := range []struct {
		path, header, wantPrefix string
	}{
		{line + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG", "Content-Security-Policy", "default-src 'none'"},
		{line + "/frame.html", "Content-Security-Policy", "sandbox allow-scripts"},
		{line + "/assets/" + assets[0].Name(), "Access-Control-Allow-Origin", "*"},
		{"/manifest.webmanifest", "Content-Security-Policy", "default-src 'none'"},
	} {
		resp := r.get(t, appHost, tc.path)
		if resp.StatusCode != http.StatusOK {
			t.Errorf("GET %s = %d, want 200", tc.path, resp.StatusCode)
		}
		if got := resp.Header.Get(tc.header); !strings.HasPrefix(got, tc.wantPrefix) {
			t.Errorf("GET %s: %s = %q, want %q...", tc.path, tc.header, got, tc.wantPrefix)
		}
	}
}

// The relay knows no review, so its page at a review's address is the same for any, and doesn't tell whether the instance
// is there.
func TestAReviewsAddressTellsNothing(t *testing.T) {
	r := start(t)
	key, id := newID(t)
	r.register(t, key)
	_, offline := newID(t)
	page := func(id, review string) (http.Header, string) {
		resp := r.get(t, appHost, webserver.ReviewURL("", id, review))
		body, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("a review's address = %s, %v", resp.Status, err)
		}
		resp.Header.Del("Date")
		return resp.Header, string(body)
	}
	header, body := page(id, "PUBQAFNG")
	for what, of := range map[string][2]string{"another review": {id, "NOSUCH"}, "an instance that isn't there": {offline, "PUBQAFNG"}} {
		if h, b := page(of[0], of[1]); b != body || !maps.EqualFunc(h, header, slices.Equal) {
			t.Errorf("the address of %s answers %v %q, want %v %q", what, h, b, header, body)
		}
	}
}

// A page without a line leads to the latest, but a line the relay doesn't have leads to the relay's page
// saying which side to update, with the headers of the app's pages: a page moving to its instance's line
// would otherwise go round in a loop.
func TestServesOnlyTheLinesItHas(t *testing.T) {
	r := start(t)
	line := webserver.LinePath(webserver.Line)
	if resp := r.get(t, appHost, "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG"); resp.StatusCode != http.StatusTemporaryRedirect ||
		resp.Header.Get("Location") != line+"/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG" {
		t.Errorf("GET a review without a line = %d to %q, want 307 to its line", resp.StatusCode, resp.Header.Get("Location"))
	}
	app := r.get(t, appHost, line+"/").Header
	for other, says := range map[uint32]string{webserver.Line - 1: "Update shit", webserver.Line + 1: "The relay hasn't been updated yet"} {
		for _, path := range []string{webserver.LinePath(other) + "/", webserver.LinePath(other) + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG", webserver.LinePath(other) + "/pair"} {
			resp := r.get(t, appHost, path)
			body, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != http.StatusNotFound || !strings.Contains(string(body), "<h1>"+says+"</h1>") {
				t.Errorf("GET %s = %d %q, want 404 saying %q", path, resp.StatusCode, body, says)
			}
			for _, h := range []string{"Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy"} {
				if got := resp.Header.Get(h); got != app.Get(h) {
					t.Errorf("GET %s: %s = %q, want the app's %q", path, h, got, app.Get(h))
				}
			}
		}
	}
}

// One relay serves the app on its host and the landing site, as `make site` builds it, on the site's, with
// the headers its _headers file lists: the frame's sandbox as the daemon sends it. Each host serves only
// its own (internal/webserver tests the rest).
func TestServesTheSiteAndTheAppEachOnItsHost(t *testing.T) {
	r := start(t, "--site-origin", "https://shit.observer")
	line := webserver.LinePath(webserver.Line)
	appFrame := r.get(t, appHost, line+"/frame.html").Header.Get("Content-Security-Policy")
	resp := r.get(t, "shit.observer", "/frame.html")
	if got := resp.Header.Values("Content-Security-Policy"); resp.StatusCode != http.StatusOK || len(got) != 1 || got[0] != appFrame {
		t.Errorf("GET /frame.html on the site host = %d with CSP %q, want 200 with %q", resp.StatusCode, got, appFrame)
	}
	// The install script, read as text, revalidated, and downloading from the public repo's releases, as the relay
	// redirects to.
	resp = r.get(t, "shit.observer", "/install.sh")
	script, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "text/plain; charset=utf-8" ||
		resp.Header.Get("Cache-Control") != "no-cache" || !strings.Contains(string(script), "\nreleases='"+strings.TrimSuffix(releases, "/download")+"'\n") {
		t.Errorf("GET /install.sh on the site host = %d, %v, with %q, want the script filled with the public repo's releases, as text and revalidated",
			resp.StatusCode, err, resp.Header)
	}
	// The link preview card: the page's og:image names a 1200×630 PNG the site serves.
	page, err := io.ReadAll(r.get(t, "shit.observer", "/").Body)
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`<meta property="og:image" content="([^"]*)"`).FindSubmatch(page)
	if m == nil {
		t.Fatal("GET / on the site host has no og:image")
	}
	imageURL, err := url.Parse(string(m[1]))
	if err != nil || !imageURL.IsAbs() {
		t.Fatalf("og:image = %q (%v), want an absolute URL", m[1], err)
	}
	resp = r.get(t, "shit.observer", imageURL.Path)
	cfg, format, err := image.DecodeConfig(resp.Body)
	if resp.StatusCode != http.StatusOK || err != nil || format != "png" || cfg.Width != 1200 || cfg.Height != 630 {
		t.Errorf("GET %s on the site host = %d, a %s of %dx%d (%v), want a 1200x630 png", imageURL.Path, resp.StatusCode, format, cfg.Width, cfg.Height, err)
	}
	if code := r.get(t, "shit.observer", "/health").StatusCode; code != http.StatusNotFound {
		t.Errorf("GET /health on the site host = %d, want 404", code)
	}
	// The app's router takes any page it has no file for.
	appIndex, err := fs.ReadFile(web.Dist(), line[1:]+"/index.html")
	if err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(r.get(t, appHost, line+"/demo.html").Body); err != nil || string(b) != string(appIndex) {
		t.Errorf("GET %s/demo.html on the app host = %q, %v, want the app's index.html", line, b, err)
	}
}

// Whatever the Host, for a health check on loopback.
func TestHealthAnswersTheVersions(t *testing.T) {
	v, c := version.Version, version.Commit
	version.Version, version.Commit = "0.8.0", "0123456789ab"
	t.Cleanup(func() { version.Version, version.Commit = v, c })
	r := start(t)
	for _, host := range []string{appHost, r.addr, "evil.example"} {
		resp := r.get(t, host, "/health")
		var got struct {
			Version         string `json:"version"`
			Commit          string `json:"commit"`
			ProtocolVersion uint32 `json:"protocol_version"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /health with Host %s = %d: %v", host, resp.StatusCode, err)
		}
		if got.Version != "0.8.0" || got.Commit != "0123456789ab" || got.ProtocolVersion != channel.ProtocolVersion {
			t.Errorf("GET /health with Host %s = %+v, want version 0.8.0, commit 0123456789ab, protocol %d", host, got, channel.ProtocolVersion)
		}
	}
}

func TestGuardRefusesOtherHosts(t *testing.T) {
	r := start(t)
	for _, host := range []string{"shit.observer", "evil.example", r.addr} {
		for _, path := range []string{"/", "/push/key"} {
			if code := r.get(t, host, path).StatusCode; code != http.StatusMisdirectedRequest {
				t.Errorf("GET %s with Host %s = %d, want 421", path, host, code)
			}
		}
	}
}

func TestGuardRefusesBrowserUpgradesFromAnotherOrigin(t *testing.T) {
	r := start(t)
	_, id := newID(t)
	for _, path := range []string{"/i/" + id + "/channel", "/i/" + id + "/pair/channel", "/i/" + id + "/join/channel"} {
		for _, origin := range []string{"", "https://evil.example", "http://app.shit.observer", "https://shit.observer"} {
			_, resp, err := r.dial(t, path, origin)
			if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Errorf("upgrade %s from %q: want 403, got %v", path, origin, err)
			}
		}
		// From the app, the upgrade reaches the relay, which says the instance is offline.
		if code := closeCode(t, r.mustDial(t, path, app)); code != relayv1.CloseCode_CLOSE_CODE_OFFLINE {
			t.Errorf("upgrade %s from the app: closed with %v, want offline", path, code)
		}
	}
}

func TestInstanceEndpointsNeedNoOrigin(t *testing.T) {
	r := start(t)
	key, _ := newID(t)
	r.register(t, key)
	// An unknown token is refused by the relay, not by the guard.
	if _, resp, err := r.dial(t, "/relay/accept/t0k3n", ""); err == nil || resp == nil || resp.StatusCode != http.StatusGone {
		t.Errorf("dial-back without Origin: want 410, got %v", err)
	}
}

// The log is for operating the relay: it never names the instances or the clients it serves.
func TestLogHoldsTotalsButNoInstanceIDsOrClientIPs(t *testing.T) {
	r := start(t)
	key, id := newID(t)
	inst := r.register(t, key)

	browser := r.mustDial(t, "/i/"+id+"/channel", app)
	if err := browser.Write(ctx(t), websocket.MessageBinary, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	in := receive(t, inst).GetIncoming()
	back := r.mustDial(t, "/relay/accept/"+in.GetToken(), "")
	if _, b, err := back.Read(ctx(t)); err != nil || string(b) != "hello" {
		t.Fatalf("dial-back read %q, %v", b, err)
	}
	if err := back.Write(ctx(t), websocket.MessageBinary, []byte("hi")); err != nil {
		t.Fatal(err)
	}
	if _, b, err := browser.Read(ctx(t)); err != nil || string(b) != "hi" {
		t.Fatalf("browser read %q, %v", b, err)
	}
	_, offline := newID(t)
	if code := closeCode(t, r.mustDial(t, "/i/"+offline+"/pair/channel", app)); code != relayv1.CloseCode_CLOSE_CODE_OFFLINE {
		t.Fatalf("pairing with an offline instance closed with %v", code)
	}
	r.stop()

	b, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	log := string(b)
	if !strings.Contains(log, `msg="relay listening" addr=`+r.addr+" ") {
		t.Errorf("no startup line with the bound address %s in the log:\n%s", r.addr, log)
	}
	want := "control_connections=1 channel_connections=1 pairing_connections=1 join_connections=0 bytes_from_browsers=5 bytes_to_browsers=2"
	if !strings.Contains(log, `msg="relay totals" `+want) {
		t.Errorf("no totals line with %s in the log:\n%s", want, log)
	}
	for line := range strings.Lines(log) {
		// The listen address, which clients share here, is the startup line's.
		if strings.Contains(line, `msg="relay listening"`) {
			continue
		}
		if strings.Contains(line, id) || strings.Contains(line, offline) || strings.Contains(line, "127.0.0.1") {
			t.Errorf("the log names an instance or a client: %s", line)
		}
	}
}

// The limits' flags reach the relay, and its log says which limit was hit without naming the client.
func TestFlagsSetTheLimitsAndWhereClientIPsComeFrom(t *testing.T) {
	r := start(t, "--behind-cloudflare", "--pairings-per-ip", "1")
	_, id := newID(t)
	pair := func(ip string) relayv1.CloseCode {
		h := http.Header{}
		h.Set("CF-Connecting-IP", ip)
		c, _, err := r.dialWith(t, "/i/"+id+"/pair/channel", app, h)
		if err != nil {
			t.Fatal(err)
		}
		return closeCode(t, c)
	}
	for _, step := range []struct {
		ip   string
		want relayv1.CloseCode
	}{
		{"192.0.2.1", relayv1.CloseCode_CLOSE_CODE_OFFLINE},
		{"192.0.2.1", relayv1.CloseCode_CLOSE_CODE_LIMITED},
		{"192.0.2.2", relayv1.CloseCode_CLOSE_CODE_OFFLINE},
	} {
		if got := pair(step.ip); got != step.want {
			t.Errorf("pairing from %s closed with %v, want %v", step.ip, got, step.want)
		}
	}
	r.stop()

	b, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	log := string(b)
	if want := `msg="relay limit hit" limit=pairings_per_ip hits=1`; !strings.Contains(log, want) {
		t.Errorf("no line with %s in the log:\n%s", want, log)
	}
	if strings.Contains(log, "192.0.2.") || strings.Contains(log, id) {
		t.Errorf("the log names a client or an instance:\n%s", log)
	}
}

// Each limit of joins has a flag, which reaches that limit alone.
func TestFlagsSetTheJoinLimits(t *testing.T) {
	f, err := parseFlags([]string{
		"--joins-per-ip", "1", "--open-joins-per-ip", "2", "--join-bytes-per-ip", "3",
		"--joins-per-instance", "4", "--waiting-joins-per-instance", "5", "--join-bytes", "6",
	}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	want := relay.DefaultLimits()
	want.JoinsPerIP, want.OpenJoinsPerIP, want.JoinBytesPerIP = 1, 2, 3
	want.JoinsPerInstance, want.WaitingJoinsPerInstance, want.JoinBytes = 4, 5, 6
	if f.limits != want {
		t.Errorf("limits %+v, want %+v", f.limits, want)
	}
}

// The pairing budget's flags reach the relay, and its log names each of its limits.
func TestFlagsSetThePairingBudget(t *testing.T) {
	r := start(t, "--pairings-per-instance", "1", "--pairing-bytes", "10")
	key, id := newID(t)
	inst := r.register(t, key)
	pair := func() (b, back *websocket.Conn) {
		b = r.mustDial(t, "/i/"+id+"/pair/channel", app)
		if err := b.Write(ctx(t), websocket.MessageBinary, []byte("hello")); err != nil {
			t.Fatal(err)
		}
		return b, r.mustDial(t, "/relay/accept/"+receive(t, inst).GetIncoming().GetToken(), "")
	}
	b, back := pair()
	if _, msg, err := back.Read(ctx(t)); err != nil || string(msg) != "hello" {
		t.Fatalf("dial-back read %q, %v", msg, err)
	}
	nb, nback := pair()
	for _, c := range []*websocket.Conn{nb, nback} {
		if code := closeCode(t, c); code != relayv1.CloseCode_CLOSE_CODE_LIMITED {
			t.Errorf("the second pairing closed with %v, want limited", code)
		}
	}
	// With its first message, 6 more bytes go over 10.
	if err := back.Write(ctx(t), websocket.MessageBinary, []byte("123456")); err != nil {
		t.Fatal(err)
	}
	for _, c := range []*websocket.Conn{b, back} {
		if code := closeCode(t, c); code != relayv1.CloseCode_CLOSE_CODE_LIMITED {
			t.Errorf("the pairing over its bytes closed with %v, want limited", code)
		}
	}
	r.stop()

	b2, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`limit=pairings_per_instance hits=1`, `limit=pairing_bytes hits=1`} {
		if !strings.Contains(string(b2), `msg="relay limit hit" `+want) {
			t.Errorf("no line with %s in the log:\n%s", want, b2)
		}
	}
}

// A full relay still serves its health check and the app's pages, and logs the 503s and its peak.
func TestFullRelayStillServesHealthAndPages(t *testing.T) {
	r := start(t, "--max-connections", "1")
	key, id := newID(t)
	r.register(t, key)
	for _, tc := range []struct{ path, origin string }{{"/relay/register", ""}, {"/i/" + id + "/channel", app}} {
		if _, resp, err := r.dial(t, tc.path, tc.origin); err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("upgrade %s on a full relay: want 503, got %v", tc.path, err)
		}
	}
	for _, path := range []string{"/health", webserver.LinePath(webserver.Line) + "/i/" + id + "/r/PUBQAFNG"} {
		if code := r.get(t, appHost, path).StatusCode; code != http.StatusOK {
			t.Errorf("GET %s on a full relay = %d, want 200", path, code)
		}
	}
	r.stop()

	b, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	log := string(b)
	for _, want := range []string{`msg="relay limit hit" limit=max_connections hits=1`, " peak_sockets=1 ", " limited.max_connections=2"} {
		if !strings.Contains(log, want) {
			t.Errorf("no %s in the log:\n%s", want, log)
		}
	}
}

// pushKey makes a sender key with `shit-relay new-push-key` and returns its file and the public key it
// printed.
func pushKey(t *testing.T) (file, pub string) {
	t.Helper()
	file = filepath.Join(t.TempDir(), "push-key.pem")
	var out strings.Builder
	if err := newPushKey([]string{file}, &out); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(file); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("key file %v, %v; want readable by its owner alone", fi, err)
	}
	if err := newPushKey([]string{file}, io.Discard); err == nil {
		t.Error("new-push-key overwrote an existing key")
	}
	return file, strings.TrimSpace(out.String())
}

func pushKeyServed(t *testing.T, r *relayRun) *string {
	t.Helper()
	resp := r.get(t, appHost, "/push/key")
	var got struct{ Key *string }
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("GET /push/key = %d: %v", resp.StatusCode, err)
	}
	return got.Key
}

func TestServesTheSenderPublicKeyItSignsWith(t *testing.T) {
	file, pub := pushKey(t)
	r := start(t, "--push-key", file)
	if got := pushKeyServed(t, r); got == nil || *got != pub {
		t.Errorf("GET /push/key = %v, want the key new-push-key printed, %q", got, pub)
	}
	key, _ := newID(t)
	c := r.mustDial(t, "/relay/register", "")
	p, err := relay.Prove(key, receive(t, c).GetChallenge())
	if err != nil {
		t.Fatal(err)
	}
	b, err := proto.Marshal(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Proof{Proof: p}})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx(t), websocket.MessageBinary, b); err != nil {
		t.Fatal(err)
	}
	if !receive(t, c).GetRegistered().GetPush() {
		t.Error("the relay doesn't tell the instance it takes Push")
	}
	r.stop()
	if log, err := os.ReadFile(r.logFile); err != nil || !strings.Contains(string(log), "notifications=true") {
		t.Errorf("no startup line saying notifications are on in the log: %v\n%s", err, log)
	}
}

func TestWithoutASenderKeyThereAreNoNotifications(t *testing.T) {
	r := start(t)
	if got := pushKeyServed(t, r); got != nil {
		t.Errorf("GET /push/key = %q, want no key", *got)
	}
}

func TestRefusesToStartWithABadSenderKey(t *testing.T) {
	file := filepath.Join(t.TempDir(), "push-key.pem")
	if err := os.WriteFile(file, []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := run(context.Background(), []string{"--listen", "127.0.0.1:0", "--push-key", file}, io.Discard, nil)
	if err == nil || !strings.Contains(err.Error(), "--push-key") {
		t.Errorf("run = %v, want an error about --push-key", err)
	}
}
