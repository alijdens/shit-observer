package relay_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

const appOrigin = "https://app.shit.observer"

// pushed is a request the fake push service got.
type pushed struct {
	path   string
	header http.Header
	body   []byte
}

// pushService is a fake of the push services the relay knows: the relay's HTTP client reaches it for
// any of their hosts, and fails the test for any other host.
type pushService struct {
	t   *testing.T
	got chan pushed
	// status is the answer to a path, 201 for any other.
	status map[string]int
	// held holds the answer to a path until its channel is closed.
	held map[string]chan struct{}
	// sent counts the requests the relay made, including those Close cancelled before they got here.
	sent atomic.Int64
}

var knownHosts = map[string]bool{
	"fcm.googleapis.com":                true,
	"updates.push.services.mozilla.com": true,
	"web.push.apple.com":                true,
	"wns2-par02p.notify.windows.com":    true,
}

// client returns an HTTP client that sends requests for the known hosts to srv, and refuses any other.
func (s *pushService) client(srv *httptest.Server) *http.Client {
	target, _ := url.Parse(srv.URL)
	return &http.Client{Transport: roundTripper(func(req *http.Request) (*http.Response, error) {
		s.sent.Add(1)
		if !knownHosts[req.URL.Hostname()] {
			s.t.Errorf("the relay sent a request to %s", req.URL.Host)
			return nil, errors.New("unknown host")
		}
		if strings.HasPrefix(req.URL.Path, "/unreachable") {
			// As Go's resolver says it, naming the host.
			return nil, fmt.Errorf("dial tcp: lookup %s: no such host", req.URL.Hostname())
		}
		req = req.Clone(req.Context())
		req.URL.Scheme, req.URL.Host = target.Scheme, target.Host
		return http.DefaultTransport.RoundTrip(req)
	})}
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (s *pushService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.got <- pushed{r.URL.Path, r.Header.Clone(), body}
	if release, ok := s.held[r.URL.Path]; ok {
		<-release
	}
	if r.URL.Path == "/redirect" {
		http.Redirect(w, r, "https://evil.example/s3cr3t", http.StatusTemporaryRedirect)
		return
	}
	code, ok := s.status[r.URL.Path]
	if !ok {
		code = http.StatusCreated
	}
	w.WriteHeader(code)
}

// next returns the next request the fake push service got.
func (s *pushService) next() pushed {
	s.t.Helper()
	select {
	case p := <-s.got:
		return p
	case <-ctx(s.t).Done():
		s.t.Fatal("no push reached the push service")
		return pushed{}
	}
}

// pushRelay serves a relay with a new sender key and limits l, posting to a fake push service, and
// returns it, its origin and its key. It is behind Cloudflare, so that registerFrom says the IP an
// instance registers from.
func pushRelay(t *testing.T, l relay.Limits, o relay.Observer) (*relay.Relay, string, *ecdsa.PrivateKey, *pushService) {
	t.Helper()
	key, err := relay.NewPushKey()
	if err != nil {
		t.Fatal(err)
	}
	ps := &pushService{t: t, got: make(chan pushed, 16), status: map[string]int{}, held: map[string]chan struct{}{}}
	srv := httptest.NewServer(ps)
	t.Cleanup(srv.Close)
	r := relay.New(relay.Options{Observer: o, Limits: l, BehindCloudflare: true, PushKey: key, AppOrigin: appOrigin, PushClient: ps.client(srv)})
	return r, serve(t, r), key, ps
}

// registerForPush registers key, checking the relay says it takes Push.
func registerForPush(t *testing.T, origin string) instance {
	t.Helper()
	i := dial(t, origin)
	i.sendProof(i.prove(newKey(t), i.challenge()))
	if r := i.receive().GetRegistered(); r == nil || !r.GetPush() {
		t.Fatalf("registered %v, want it to take Push", r)
	}
	return i
}

func (i instance) push(p *relayv1.Push) {
	i.t.Helper()
	i.send(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Push{Push: p}})
}

func pushTo(endpoint string) *relayv1.Push {
	return &relayv1.Push{Endpoint: endpoint, Payload: []byte("ciphertext"), Ttl: 60}
}

// verifyVAPID checks the Authorization header is a VAPID token for audience, signed by key, naming the
// app as its subject (RFC 8292).
func verifyVAPID(t *testing.T, authorization, audience string, key *ecdsa.PrivateKey) {
	t.Helper()
	var token, k string
	for part := range strings.SplitSeq(strings.TrimPrefix(authorization, "vapid "), ", ") {
		name, value, _ := strings.Cut(part, "=")
		switch name {
		case "t":
			token = value
		case "k":
			k = value
		}
	}
	if !strings.HasPrefix(authorization, "vapid ") || token == "" {
		t.Fatalf("Authorization %q isn't vapid t=..., k=...", authorization)
	}
	if want := base64.RawURLEncoding.EncodeToString(relay.PushPublicKey(key)); k != want {
		t.Errorf("k = %q, want the sender public key %q", k, want)
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token %q isn't a JWS", token)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		t.Fatalf("signature %q: %v, %d bytes", parts[2], err, len(sig))
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(&key.PublicKey, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Error("the token doesn't verify with the sender public key")
	}
	var header struct{ Alg, Typ string }
	var claims struct {
		Aud, Sub string
		Exp      int64
	}
	for i, v := range []any{&header, &claims} {
		b, err := base64.RawURLEncoding.DecodeString(parts[i])
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, v); err != nil {
			t.Fatal(err)
		}
	}
	if header.Alg != "ES256" {
		t.Errorf("alg %q, want ES256", header.Alg)
	}
	if claims.Aud != audience || claims.Sub != appOrigin {
		t.Errorf("aud %q, sub %q; want %q, %q", claims.Aud, claims.Sub, audience, appOrigin)
	}
	if exp := time.Unix(claims.Exp, 0); !exp.After(time.Now()) || exp.After(time.Now().Add(24*time.Hour)) {
		t.Errorf("exp %v, want within the next 24 hours", exp)
	}
}

func TestRelaySignsAPushForItsEndpointsOriginAndPostsItAsItIs(t *testing.T) {
	_, origin, key, ps := pushRelay(t, relay.Limits{}, nil)
	i := registerForPush(t, origin)

	want := &relayv1.Push{
		Endpoint: "https://fcm.googleapis.com/fcm/send/s3cr3t",
		Payload:  bytes.Repeat([]byte{0xa5}, 4096),
		Topic:    "AbC-_9",
		Ttl:      86400,
		Urgency:  relayv1.Push_URGENCY_NORMAL,
	}
	i.push(want)
	got := ps.next()
	if got.path != "/fcm/send/s3cr3t" || !bytes.Equal(got.body, want.Payload) {
		t.Errorf("posted %d bytes to %s, want the payload as it is to /fcm/send/s3cr3t", len(got.body), got.path)
	}
	for name, value := range map[string]string{
		"Content-Encoding": "aes128gcm",
		"TTL":              "86400",
		"Topic":            "AbC-_9",
		"Urgency":          "normal",
	} {
		if v := got.header.Get(name); v != value {
			t.Errorf("%s = %q, want %q", name, v, value)
		}
	}
	verifyVAPID(t, got.header.Get("Authorization"), "https://fcm.googleapis.com", key)
}

// The relay is no proxy to arbitrary hosts: it posts only to known push services' https endpoints, and
// follows no redirect away from them. The fake push service's
// client fails the test for a request to any other host. The relay tells its observer of the pushes it
// refused, and of the posts that failed by its own name for the push service.
func TestRelayPostsOnlyToKnownPushServices(t *testing.T) {
	o := newRecorder()
	r, origin, _, ps := pushRelay(t, relay.Limits{}, o)
	i := registerForPush(t, origin)

	refused := []string{
		"http://fcm.googleapis.com/s3cr3t",
		"https://evil.example/s3cr3t",
		"https://fcm.googleapis.com.evil.example/s3cr3t",
		"https://evilnotify.windows.com/s3cr3t",
		"https://.notify.windows.com/s3cr3t",
		"https://WNS2.notify.windows.com/s3cr3t",
		"https://wnsü.notify.windows.com/s3cr3t",
		"https://fcm.googleapis.com:8443/s3cr3t",
		"https://user@fcm.googleapis.com/s3cr3t",
		"https://FCM.googleapis.com/s3cr3t",
		"%%/s3cr3t",
	}
	for _, endpoint := range refused {
		i.push(pushTo(endpoint))
	}
	known := []string{
		"https://fcm.googleapis.com/fcm/send/s3cr3t",
		"https://updates.push.services.mozilla.com:443/wpush/v2/s3cr3t",
		"https://web.push.apple.com/s3cr3t",
		"https://wns2-par02p.notify.windows.com/w/?token=s3cr3t",
		"https://fcm.googleapis.com/redirect",
	}
	for _, endpoint := range known {
		i.push(pushTo(endpoint))
	}
	for range known {
		ps.next()
	}
	i.push(pushTo("https://web.push.apple.com/unreachable/s3cr3t"))
	i.push(pushTo("https://wns2-par02p.notify.windows.com/unreachable/s3cr3t"))
	want := []pushFailure{
		{service: "fcm.googleapis.com", status: http.StatusTemporaryRedirect},
		{service: "notify.windows.com", err: "dial tcp: lookup notify.windows.com: no such host"},
		{service: "web.push.apple.com", err: "dial tcp: lookup web.push.apple.com: no such host"},
	}
	var got []pushFailure
	for range want {
		select {
		case f := <-o.failed:
			got = append(got, f)
		case <-ctx(t).Done():
			t.Fatalf("failed pushes %v, want %v", got, want)
		}
	}
	slices.SortFunc(got, func(a, b pushFailure) int { return strings.Compare(a.service, b.service) })
	if !slices.Equal(got, want) {
		t.Errorf("failed pushes %v, want %v", got, want)
	}
	// Close waits for the posts in progress, which would include any to a refused endpoint.
	r.Close()
	if n := ps.sent.Load(); n != int64(len(known)+2) {
		t.Errorf("the relay made %d requests, want one per known endpoint", n)
	}
	if n := o.pushesRefused(); n != len(refused) {
		t.Errorf("the relay refused %d pushes, want %d", n, len(refused))
	}
}

func TestRelayRefusesPushesItCantSendAsTheyAre(t *testing.T) {
	o := newRecorder()
	r, origin, _, ps := pushRelay(t, relay.Limits{}, o)
	i := registerForPush(t, origin)

	const endpoint = "https://fcm.googleapis.com/s3cr3t"
	refused := []*relayv1.Push{
		{Endpoint: endpoint},
		{Endpoint: endpoint, Payload: make([]byte, 4097)},
		{Endpoint: endpoint, Payload: []byte("x"), Topic: strings.Repeat("a", 33)},
		{Endpoint: endpoint, Payload: []byte("x"), Topic: "not/base64url"},
	}
	for _, p := range refused {
		i.push(p)
	}
	i.push(&relayv1.Push{Endpoint: endpoint, Payload: []byte("x"), Topic: strings.Repeat("a", 32)})
	if got := ps.next(); got.header.Get("Topic") != strings.Repeat("a", 32) {
		t.Errorf("the first push sent has topic %q, want the only valid one's", got.header.Get("Topic"))
	}
	r.Close()
	if n := ps.sent.Load(); n != 1 {
		t.Errorf("the relay made %d requests, want only the valid push's", n)
	}
	if n := o.pushesRefused(); n != len(refused) {
		t.Errorf("the relay refused %d pushes, want %d", n, len(refused))
	}
}

// Going over the limit drops the push, not the control connection, which the instance's browsers reach
// it through.
func TestPushesOverTheLimitAreDroppedAndTheInstanceStaysConnected(t *testing.T) {
	o := newRecorder()
	r, origin, _, ps := pushRelay(t, relay.Limits{PushesPerInstance: 2}, o)
	key := newKey(t)
	i := dial(t, origin)
	i.sendProof(i.prove(key, i.challenge()))
	i.receive()

	for range 3 {
		i.push(pushTo("https://fcm.googleapis.com/s3cr3t"))
	}
	select {
	case l := <-o.limitedCh:
		if l != relay.LimitPushesPerInstance {
			t.Errorf("limit hit %v, want %v", l, relay.LimitPushesPerInstance)
		}
	case <-ctx(t).Done():
		t.Fatal("no limit hit")
	}
	inst, ok := r.Lookup(instanceID(key))
	if !ok {
		t.Fatal("the instance isn't registered any more")
	}
	want := &relayv1.Incoming{Token: "tok", Kind: relayv1.Incoming_KIND_CHANNEL}
	if err := inst.Send(ctx(t), want); err != nil {
		t.Fatal(err)
	}
	if got := i.receive().GetIncoming(); !proto.Equal(got, want) {
		t.Errorf("got %v after the limit, want %v", got, want)
	}
	r.Close()
	if n := ps.sent.Load(); n != 2 {
		t.Errorf("the relay made %d requests, want 2", n)
	}
}

// dropped returns the limit the relay reports the next push dropped for.
func dropped(t *testing.T, o *recorder) relay.Limit {
	t.Helper()
	select {
	case l := <-o.limitedCh:
		return l
	case <-ctx(t).Done():
		t.Fatal("no push dropped")
		return 0
	}
}

// Ids cost nothing to make, so their instances' address and the relay as a whole bound their pushes too:
// many ids from one address stop at the
// address's allowance, and ids across addresses at the relay's. A dropped push spends none of them.
func TestPushesStopAtEachAllowanceAndADroppedPushSpendsNone(t *testing.T) {
	o := newRecorder()
	r, origin, _, ps := pushRelay(t, relay.Limits{PushesPerInstance: 1, PushesPerIP: 2, PushesPerRelay: 3}, o)
	instances := map[string]instance{}
	keys := map[string]*ecdh.PrivateKey{}
	register := func(name, ip string) {
		keys[name] = newKey(t)
		instances[name] = registerFrom(t, origin, keys[name], ip)
	}
	register("a", "192.0.2.1")
	register("b", "192.0.2.1")
	register("c", "192.0.2.1")
	register("d", "192.0.2.2")
	register("e", "192.0.2.3")

	// A push the relay refuses to send is dropped too.
	instances["a"].push(pushTo("https://evil.example/s3cr3t"))
	for _, step := range []struct {
		name, ip string
		// over is the limit the push goes over, or 0 when it is sent.
		over relay.Limit
	}{
		{"a", "192.0.2.1", 0},
		{"a", "192.0.2.1", relay.LimitPushesPerInstance},
		{"b", "192.0.2.1", 0},
		{"c", "192.0.2.1", relay.LimitPushesPerIP},
		{"d", "192.0.2.2", 0},
		{"e", "192.0.2.3", relay.LimitPushesPerRelay},
	} {
		id := instanceID(keys[step.name])
		before := relay.Pushes(r, id, step.ip)
		instances[step.name].push(pushTo("https://fcm.googleapis.com/" + step.name))
		if step.over == 0 {
			ps.next()
			continue
		}
		if l := dropped(t, o); l != step.over {
			t.Errorf("%s's push hit %v, want %v", step.name, l, step.over)
		}
		if after := relay.Pushes(r, id, step.ip); after != before {
			t.Errorf("%s's dropped push changed the counts of its instance, address and relay from %v to %v", step.name, before, after)
		}
	}
	r.Close()
	if n := ps.sent.Load(); n != 3 {
		t.Errorf("the relay made %d requests, want 3", n)
	}
}

// A push service that answers slowly holds no more posts than the bound, however many pushes come.
func TestPostsInFlightStayWithinTheBound(t *testing.T) {
	o := newRecorder()
	r, origin, _, ps := pushRelay(t, relay.Limits{PushesInFlight: 2}, o)
	ps.status["/slow"] = http.StatusGone
	held := make(chan struct{})
	ps.held["/slow"] = held
	release := sync.OnceFunc(func() { close(held) })
	// Runs before the relay's Close, which waits for the posts in progress.
	t.Cleanup(release)
	const ip = "192.0.2.1"
	key := newKey(t)
	i := registerFrom(t, origin, key, ip)

	const slow = "https://fcm.googleapis.com/slow"
	i.push(pushTo(slow))
	i.push(pushTo(slow))
	ps.next()
	ps.next()
	before := relay.Pushes(r, instanceID(key), ip)
	i.push(pushTo("https://fcm.googleapis.com/dropped"))
	if l := dropped(t, o); l != relay.LimitPushesInFlight {
		t.Errorf("limit hit %v, want %v", l, relay.LimitPushesInFlight)
	}
	if after := relay.Pushes(r, instanceID(key), ip); after != before {
		t.Errorf("the dropped push changed the counts of its instance, address and relay from %v to %v", before, after)
	}

	// The relay tells of a gone subscription once its post ended.
	release()
	i.receive()
	i.receive()
	i.push(pushTo("https://fcm.googleapis.com/after"))
	if got := ps.next(); got.path != "/after" {
		t.Errorf("the push service got %s, want the push sent once the posts ended", got.path)
	}
	r.Close()
	if n := ps.sent.Load(); n != 3 {
		t.Errorf("the relay made %d requests, want 3", n)
	}
}

func TestGoneSubscriptionsAreReportedToTheInstance(t *testing.T) {
	_, origin, _, ps := pushRelay(t, relay.Limits{}, nil)
	ps.status["/failing"] = http.StatusInternalServerError
	ps.status["/gone"] = http.StatusGone
	ps.status["/missing"] = http.StatusNotFound
	i := registerForPush(t, origin)

	for _, path := range []string{"/failing", "/gone", "/missing"} {
		i.push(pushTo("https://fcm.googleapis.com" + path))
	}
	got := map[string]bool{}
	for range 2 {
		g := i.receive().GetPushGone()
		if g == nil {
			t.Fatal("the relay sent something other than PushGone")
		}
		got[g.GetEndpoint()] = true
	}
	if !got["https://fcm.googleapis.com/gone"] || !got["https://fcm.googleapis.com/missing"] {
		t.Errorf("PushGone for %v, want the gone and the missing endpoints", got)
	}
}

func TestGoneSubscriptionsAreReportedToTheInstancesNewerRegistration(t *testing.T) {
	_, origin, _, ps := pushRelay(t, relay.Limits{}, nil)
	ps.status["/gone"] = http.StatusGone
	held := make(chan struct{})
	ps.held["/gone"] = held
	release := sync.OnceFunc(func() { close(held) })
	// Runs before the relay's Close, which waits for the post in progress.
	t.Cleanup(release)
	key := newKey(t)
	older := dial(t, origin)
	older.sendProof(older.prove(key, older.challenge()))
	older.receive()

	const endpoint = "https://fcm.googleapis.com/gone"
	older.push(pushTo(endpoint))
	ps.next()
	newer := dial(t, origin)
	newer.sendProof(newer.prove(key, newer.challenge()))
	newer.receive()
	release()
	if g := newer.receive().GetPushGone(); g.GetEndpoint() != endpoint {
		t.Errorf("the newer registration got PushGone %v, want one for %s", g, endpoint)
	}
}

func TestClientPushesAFullPayloadAndHearsItsSubscriptionIsGone(t *testing.T) {
	r, origin, _, ps := pushRelay(t, relay.Limits{}, nil)
	// Longer than any push service's endpoint.
	endpoint := "https://wns2-par02p.notify.windows.com/w/?token=" + strings.Repeat("x", 2048)
	ps.status["/w/"] = http.StatusGone
	rc := newClient(t, origin)
	gone := make(chan string, 1)
	rc.OnPushGone(func(e string) { gone <- e })
	rc.Start(t.Context(), newKey(t))
	rc.waitFor(t, "a connection", connected)

	payload := bytes.Repeat([]byte{1}, 4096)
	if err := rc.Push(&relayv1.Push{Endpoint: endpoint, Payload: payload}); err != nil {
		t.Fatal(err)
	}
	if got := ps.next(); !bytes.Equal(got.body, payload) {
		t.Errorf("the push service got %d bytes, want the full payload", len(got.body))
	}
	select {
	case got := <-gone:
		if got != endpoint {
			t.Errorf("gone %q, want %q", got, endpoint)
		}
	case <-ctx(t).Done():
		t.Fatal("the client never heard the subscription is gone")
	}

	r.Close()
	rc.waitFor(t, "a disconnection", disconnected)
	if err := rc.Push(&relayv1.Push{Endpoint: endpoint, Payload: payload}); !errors.Is(err, relay.ErrNoPush) {
		t.Errorf("Push once disconnected = %v, want ErrNoPush", err)
	}
}

// The relay would close the control connection on a message over its size limit, cutting the instance
// off from its browsers, so the client refuses such a push instead of sending it.
func TestClientRefusesAPushTooLargeForTheRelayAndStaysConnected(t *testing.T) {
	_, origin, _, ps := pushRelay(t, relay.Limits{}, nil)
	rc := newClient(t, origin)
	rc.Start(t.Context(), newKey(t))
	rc.waitFor(t, "a connection", connected)

	tooLong := "https://fcm.googleapis.com/" + strings.Repeat("x", 5000)
	if err := rc.Push(&relayv1.Push{Endpoint: tooLong, Payload: bytes.Repeat([]byte{1}, 4096)}); !errors.Is(err, relay.ErrPushTooLarge) {
		t.Fatalf("Push over the size limit = %v, want ErrPushTooLarge", err)
	}
	if err := rc.Push(pushTo("https://fcm.googleapis.com/after")); err != nil {
		t.Fatal(err)
	}
	if got := ps.next(); got.path != "/after" {
		t.Errorf("the push service got %s, want the push sent after the refused one", got.path)
	}
}

func TestClientDoesntPushThroughARelayWithoutASenderKey(t *testing.T) {
	r := relaytest.Start(t)
	rc := newClient(t, r.URL)
	if err := rc.Push(pushTo("https://fcm.googleapis.com/s3cr3t")); !errors.Is(err, relay.ErrNoPush) {
		t.Errorf("Push before connecting = %v, want ErrNoPush", err)
	}
	rc.Start(t.Context(), newKey(t))
	rc.waitFor(t, "a connection", connected)
	if err := rc.Push(pushTo("https://fcm.googleapis.com/s3cr3t")); !errors.Is(err, relay.ErrNoPush) {
		t.Errorf("Push through a relay without a sender key = %v, want ErrNoPush", err)
	}
}

func TestPushKeyRoundTrips(t *testing.T) {
	key, err := relay.NewPushKey()
	if err != nil {
		t.Fatal(err)
	}
	b, err := relay.MarshalPushKey(key)
	if err != nil {
		t.Fatal(err)
	}
	got, err := relay.ParsePushKey(b)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Equal(key) {
		t.Error("the parsed key isn't the one written")
	}
	if pub := relay.PushPublicKey(key); len(pub) != 65 || pub[0] != 4 {
		t.Errorf("public key of %d bytes starting %#x, want 65 uncompressed", len(pub), pub[0])
	}
	if _, err := relay.ParsePushKey([]byte("not a key")); err == nil {
		t.Error("ParsePushKey took something that isn't a key")
	}
}

// The relay must also read a sender key that openssl made, the one in the file SHIT_RELAY_TEST_PUSH_KEY_FILE.
func TestParsePushKeyMadeByOpenssl(t *testing.T) {
	path := os.Getenv("SHIT_RELAY_TEST_PUSH_KEY_FILE")
	if path == "" {
		t.Skip("runs only on a key openssl made, in SHIT_RELAY_TEST_PUSH_KEY_FILE")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	key, err := relay.ParsePushKey(b)
	if err != nil {
		t.Fatalf("the relay can't read openssl's key: %v", err)
	}
	if pub := relay.PushPublicKey(key); len(pub) != 65 || pub[0] != 4 {
		t.Errorf("public key of %d bytes starting %#x, want 65 uncompressed", len(pub), pub[0])
	}
}
