package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
)

func TestLogRollsAt5MiBKeeping3OlderFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.log")
	logger, file, err := newLogger(&bytes.Buffer{}, path)
	if err != nil {
		t.Fatal(err)
	}
	pad := strings.Repeat("x", 1000)
	// Enough lines for five files of 5 MiB.
	for i := range 5 * 5 << 10 {
		logger.Info("line", "n", i, "pad", pad)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"relay.log", "relay.log.1", "relay.log.2", "relay.log.3"} {
		info, err := os.Stat(filepath.Join(filepath.Dir(path), name))
		if err != nil {
			t.Fatal(err)
		}
		if name != "relay.log" && info.Size() < 5<<20-2000 || info.Size() > 5<<20 {
			t.Errorf("%s is %d bytes, want just under 5 MiB", name, info.Size())
		}
	}
	if _, err := os.Stat(path + ".4"); !os.IsNotExist(err) {
		t.Errorf("relay.log.4: %v, want none", err)
	}
	// The newest backup holds the lines just before the live file's.
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var first int
	fmt.Sscanf(strings.SplitN(string(b), " n=", 2)[1], "%d", &first)
	b, err = os.ReadFile(path + ".1")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if !strings.Contains(lines[len(lines)-1], fmt.Sprintf(" n=%d ", first-1)) {
		t.Errorf("relay.log.1 ends with %q, want line %d", lines[len(lines)-1][:60], first-1)
	}
}

func TestLogFileReopensWhereARestartLeftIt(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.log")
	for _, msg := range []string{"first", "second"} {
		logger, file, err := newLogger(&bytes.Buffer{}, path)
		if err != nil {
			t.Fatal(err)
		}
		logger.Info(msg)
		file.Close()
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "msg=first") || !strings.Contains(string(b), "msg=second") {
		t.Errorf("log = %q, want both runs' lines", b)
	}
}

func TestWarningsAndErrorsAlsoGoToStderr(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.log")
	var stderr bytes.Buffer
	logger, file, err := newLogger(&stderr, path)
	if err != nil {
		t.Fatal(err)
	}
	logger.Info("totals")
	logger.Warn("slow")
	logger.Error("broken", "err", "disk full")
	file.Close()

	if want := "level=WARN msg=slow\nlevel=ERROR msg=broken err=\"disk full\"\n"; stderr.String() != want {
		t.Errorf("stderr = %q, want %q", stderr.String(), want)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"level=INFO msg=totals", "level=WARN msg=slow", "level=ERROR msg=broken"} {
		if !strings.Contains(string(b), want) {
			t.Errorf("the file lacks %q:\n%s", want, b)
		}
	}
}

// logTo makes the default logger write to a buffer, without times, until the test ends.
func logTo(t *testing.T) *bytes.Buffer {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		if a.Key == slog.TimeKey {
			return slog.Attr{}
		}
		return a
	}})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &buf
}

func TestTotalsAreLoggedOnEachTickAndStartAnew(t *testing.T) {
	buf := logTo(t)
	tt := newTotals()
	for _, k := range []relay.Kind{relay.KindControl, relay.KindChannel, relay.KindChannel, relay.KindPairing, relay.KindJoin, relay.KindJoin, relay.KindJoin} {
		tt.Connected(relay.Conn{Kind: k, ID: "q3JxV0d8pR2kM4tY7wNc9A", ClientIP: "192.0.2.1"})
	}
	tt.Copied(relay.Conn{}, true, 10)
	tt.Copied(relay.Conn{}, false, 300)
	tt.Copied(relay.Conn{}, false, 1)
	tt.Limited(relay.LimitPairingsPerIP)
	tt.Limited(relay.LimitPairingsPerIP)
	tt.Limited(relay.LimitJoinsPerIP)
	tt.Limited(relay.LimitBytesPerIP)
	tt.Limited(relay.LimitMaxConnections)
	// Only the first of each gets a line of its own.
	tt.PushRefused()
	tt.PushRefused()
	tt.PushFailed("fcm.googleapis.com", 500, nil)
	tt.PushFailed("fcm.googleapis.com", 500, nil)
	for _, n := range []int64{1, 3, 2} {
		tt.Sockets(n)
	}
	buf.Reset()

	ctx, cancel := context.WithCancel(context.Background())
	tick := make(chan time.Time)
	done := make(chan struct{})
	go func() {
		tt.logEvery(ctx, tick)
		close(done)
	}()
	// An unbuffered send returns once logEvery took the tick, and the second once it logged the first.
	tick <- time.Now()
	tick <- time.Now()
	cancel()
	<-done

	// The 2 sockets still open are the next hour's peak.
	want := `level=INFO msg="relay totals" control_connections=1 channel_connections=2 pairing_connections=1 join_connections=3 bytes_from_browsers=10 bytes_to_browsers=301 peak_sockets=3 ` +
		`limited.connections_per_ip=0 limited.new_connections_per_ip=0 limited.pairings_per_ip=2 limited.browsers_per_instance=0 limited.waiting_per_instance=0 limited.pairings_per_instance=0 limited.pairing_bytes=0 limited.joins_per_ip=1 limited.open_joins_per_ip=0 limited.join_bytes_per_ip=0 limited.joins_per_instance=0 limited.waiting_joins_per_instance=0 limited.join_bytes=0 limited.message_size=0 limited.bytes_per_instance=0 limited.bytes_per_ip=1 limited.pushes_per_instance=0 limited.pushes_per_ip=0 limited.pushes_per_relay=0 limited.pushes_in_flight=0 limited.max_connections=1 pushes.failed.fcm.googleapis.com=2 pushes.refused=2` + "\n" +
		`level=INFO msg="relay totals" control_connections=0 channel_connections=0 pairing_connections=0 join_connections=0 bytes_from_browsers=0 bytes_to_browsers=0 peak_sockets=2 ` +
		`limited.connections_per_ip=0 limited.new_connections_per_ip=0 limited.pairings_per_ip=0 limited.browsers_per_instance=0 limited.waiting_per_instance=0 limited.pairings_per_instance=0 limited.pairing_bytes=0 limited.joins_per_ip=0 limited.open_joins_per_ip=0 limited.join_bytes_per_ip=0 limited.joins_per_instance=0 limited.waiting_joins_per_instance=0 limited.join_bytes=0 limited.message_size=0 limited.bytes_per_instance=0 limited.bytes_per_ip=0 limited.pushes_per_instance=0 limited.pushes_per_ip=0 limited.pushes_per_relay=0 limited.pushes_in_flight=0 limited.max_connections=0` + "\n"
	if buf.String() != want {
		t.Errorf("log = %q, want %q", buf.String(), want)
	}
}

func TestLimitHitsAreLoggedAtMostEveryMinuteEach(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		buf := logTo(t)
		tt := newTotals()
		for range 3 {
			tt.Limited(relay.LimitNewConnectionsPerIP)
		}
		tt.Limited(relay.LimitMessageSize)
		time.Sleep(repeatLogEvery - time.Second)
		tt.Limited(relay.LimitNewConnectionsPerIP)
		time.Sleep(time.Second)
		tt.Limited(relay.LimitNewConnectionsPerIP)

		want := `level=INFO msg="relay limit hit" limit=new_connections_per_ip hits=1` + "\n" +
			`level=INFO msg="relay limit hit" limit=message_size hits=1` + "\n" +
			`level=INFO msg="relay limit hit" limit=new_connections_per_ip hits=4` + "\n"
		if buf.String() != want {
			t.Errorf("log = %q, want %q", buf.String(), want)
		}
	})
}

// Refused pushes get a line at most every minute, and each push service's failed posts one of their own,
// with the latest failure's status or error.
func TestRefusedAndFailedPushesAreLoggedAtMostEveryMinuteEach(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		buf := logTo(t)
		tt := newTotals()
		tt.PushRefused()
		tt.PushRefused()
		tt.PushFailed("fcm.googleapis.com", 0, errors.New("i/o timeout"))
		tt.PushFailed("fcm.googleapis.com", 500, nil)
		tt.PushFailed("web.push.apple.com", 429, nil)
		tt.Limited(relay.LimitPushesPerInstance)
		time.Sleep(repeatLogEvery)
		tt.PushRefused()
		tt.PushFailed("fcm.googleapis.com", 503, nil)

		want := `level=WARN msg="push refused" refused=1` + "\n" +
			`level=WARN msg="push failed" service=fcm.googleapis.com failures=1 err="i/o timeout"` + "\n" +
			`level=WARN msg="push failed" service=web.push.apple.com failures=1 status=429` + "\n" +
			`level=INFO msg="relay limit hit" limit=pushes_per_instance hits=1` + "\n" +
			`level=WARN msg="push refused" refused=2` + "\n" +
			`level=WARN msg="push failed" service=fcm.googleapis.com failures=2 status=503` + "\n"
		if buf.String() != want {
			t.Errorf("log = %q, want %q", buf.String(), want)
		}
	})
}

// syncLog is a log the relay's goroutines write while the test reads it.
type syncLog struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	wrote chan struct{}
}

func (l *syncLog) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	select {
	case l.wrote <- struct{}{}:
	default:
	}
	return l.buf.Write(b)
}

func (l *syncLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

// An instance chooses an endpoint's host, a known push service's subdomain included, and a failed post's
// error names it: the log names neither.
func TestPushLinesHoldNoHostAnInstanceSent(t *testing.T) {
	log := &syncLog{wrote: make(chan struct{}, 1)}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(log, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	key, err := relay.NewPushKey()
	if err != nil {
		t.Fatal(err)
	}
	// No push service resolves, as the resolver says it.
	unresolved := &http.Client{Transport: &http.Transport{DialContext: func(_ context.Context, _, addr string) (net.Conn, error) {
		host, _, _ := net.SplitHostPort(addr)
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}}}
	r := relay.New(relay.Options{Observer: newTotals(), PushKey: key, AppOrigin: app, PushClient: unresolved})
	srv := httptest.NewServer(r.Handler())
	t.Cleanup(srv.Close)
	run := &relayRun{addr: srv.Listener.Addr().String()}
	instKey, _ := newID(t)
	inst := run.register(t, instKey)

	for _, endpoint := range []string{"https://s3cr3t.example/x", "https://s3cr3t-wns.notify.windows.com/w/?token=x"} {
		b, err := proto.Marshal(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Push{Push: &relayv1.Push{Endpoint: endpoint, Payload: []byte("ciphertext")}}})
		if err != nil {
			t.Fatal(err)
		}
		if err := inst.Write(ctx(t), websocket.MessageBinary, b); err != nil {
			t.Fatal(err)
		}
	}
	const failed = `msg="push failed" service=notify.windows.com failures=1 err="lookup notify.windows.com: no such host"`
	for !strings.Contains(log.String(), failed) {
		select {
		case <-log.wrote:
		case <-ctx(t).Done():
			t.Fatalf("no line %s in the log:\n%s", failed, log)
		}
	}
	r.Close()

	lines := log.String()
	if !strings.Contains(lines, `msg="push refused" refused=1`) {
		t.Errorf("no line counting the refused push in the log:\n%s", lines)
	}
	if strings.Contains(lines, "s3cr3t") {
		t.Errorf("the log names a host the instance sent:\n%s", lines)
	}
}
