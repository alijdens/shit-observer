package main

import (
	"bytes"
	"context"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/alijdens/shit-observer/internal/keptapps"
	"github.com/alijdens/shit-observer/internal/webserver"
)

// The kept line in these tests, the one before the relay's.
var keptLine = webserver.LinePath(webserver.Line - 1)

// keepMade has the relay keep a small app of the line before its own, made as cmd/kept-apps packs one, with
// replaced as its build's stamp, by a clock the test sets, which starts at start.
func keepMade(t *testing.T, replaced string, start time.Time) *atomic.Int64 {
	t.Helper()
	return keepArchives(t, replaced, start, map[string]uint32{"v1.4.2": webserver.Line - 1})
}

func keepArchives(t *testing.T, replaced string, start time.Time, lines map[string]uint32) *atomic.Int64 {
	t.Helper()
	dir := fstest.MapFS{}
	for tag, line := range lines {
		p := "v/" + strconv.FormatUint(uint64(line), 10) + "/"
		build := fstest.MapFS{
			p + "index.html":        {Data: []byte("<!doctype html><title>kept app</title>")},
			p + "frame.html":        {Data: []byte("<!doctype html><title>kept frame</title>")},
			p + "assets/index-1.js": {Data: []byte("console.log(1)")},
			"manifest.webmanifest":  {Data: []byte("{}")},
		}
		var b bytes.Buffer
		if _, err := keptapps.Write(&b, build, []byte("The libraries in the app."), tag); err != nil {
			t.Fatal(err)
		}
		dir[tag+".tar.gz"] = &fstest.MapFile{Data: b.Bytes()}
	}
	clock := &atomic.Int64{}
	clock.Store(start.Unix())
	prevArchives, prevNow, prevReplaced := keptArchives, now, keptapps.Replaced
	keptArchives = func() fs.FS { return dir }
	now = func() time.Time { return time.Unix(clock.Load(), 0) }
	keptapps.Replaced = replaced
	t.Cleanup(func() { keptArchives, now, keptapps.Replaced = prevArchives, prevNow, prevReplaced })
	return clock
}

func body(t *testing.T, resp *http.Response) string {
	t.Helper()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A kept app gets what the latest gets: its pages, the frame's sandbox and its assets' CORS. A build with no
// release tags to read serves it whatever the time.
func TestServesAKeptAppAsTheLatest(t *testing.T) {
	keepMade(t, "", time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC))
	r := start(t)
	for _, tc := range []struct {
		path, header, wantPrefix, wantBody string
	}{
		{keptLine + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG", "Content-Security-Policy", "default-src 'none'", "kept app"},
		{keptLine + "/frame.html", "Content-Security-Policy", "sandbox allow-scripts", "kept frame"},
		{keptLine + "/assets/index-1.js", "Access-Control-Allow-Origin", "*", "console.log(1)"},
	} {
		resp := r.get(t, appHost, tc.path)
		if resp.StatusCode != http.StatusOK || !strings.Contains(body(t, resp), tc.wantBody) {
			t.Errorf("GET %s = %d, want 200 with %q", tc.path, resp.StatusCode, tc.wantBody)
		}
		if got := resp.Header.Get(tc.header); !strings.HasPrefix(got, tc.wantPrefix) {
			t.Errorf("GET %s: %s = %q, want %q...", tc.path, tc.header, got, tc.wantPrefix)
		}
	}
	if resp := r.get(t, "evil.example", keptLine+"/"); resp.StatusCode != http.StatusMisdirectedRequest {
		t.Errorf("GET %s/ on another host = %d, want 421", keptLine, resp.StatusCode)
	}
	// The root's files and a path without a line are the latest's.
	if resp := r.get(t, appHost, "/pair"); resp.Header.Get("Location") != webserver.LinePath(webserver.Line)+"/pair" {
		t.Errorf("GET /pair leads to %q, want the latest line", resp.Header.Get("Location"))
	}
	log, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	if want := `kept_lines="` + strconv.FormatUint(uint64(webserver.Line-1), 10) + ` for good"`; !strings.Contains(string(log), want) {
		t.Errorf("the startup line lacks %s: %s", want, log)
	}
}

// The relay stops serving a kept app by its own clock a month after its line was replaced, with no restart,
// and from then on answers its line as one it doesn't have. Its startup line says when, so a deployed relay
// shows the stamp its build got.
func TestServesAKeptAppForAMonthAfterItsLineWasReplaced(t *testing.T) {
	replaced := time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)
	stamp := strconv.FormatUint(uint64(webserver.Line-1), 10) + ":" + strconv.FormatInt(replaced.Unix(), 10)
	clock := keepMade(t, stamp, replaced.Add(keptapps.For-time.Second))
	r := start(t)
	log, err := os.ReadFile(r.logFile)
	if err != nil {
		t.Fatal(err)
	}
	if want := `kept_lines="` + strconv.FormatUint(uint64(webserver.Line-1), 10) + ` until 2027-03-31T12:00:00Z"`; !strings.Contains(string(log), want) {
		t.Errorf("the startup line lacks %s: %s", want, log)
	}
	if resp := r.get(t, appHost, keptLine+"/pair"); resp.StatusCode != http.StatusOK {
		t.Errorf("GET %s/pair within the month = %d, want 200", keptLine, resp.StatusCode)
	}
	clock.Store(replaced.Add(keptapps.For).Unix())
	if resp := r.get(t, appHost, keptLine+"/pair"); resp.StatusCode != http.StatusNotFound {
		t.Errorf("GET %s/pair once the month is over = %d, want 404", keptLine, resp.StatusCode)
	}
}

// A line whose month was over before the relay started isn't served, nor named as kept.
func TestALineThatLeftIsOneTheRelayDoesntHave(t *testing.T) {
	replaced := time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)
	stamp := strconv.FormatUint(uint64(webserver.Line-1), 10) + ":" + strconv.FormatInt(replaced.Unix(), 10)
	keepMade(t, stamp, replaced.Add(2*keptapps.For))
	r := start(t)
	if resp := r.get(t, appHost, keptLine+"/pair"); resp.StatusCode != http.StatusNotFound {
		t.Errorf("GET %s/pair = %d, want 404", keptLine, resp.StatusCode)
	}
	r.stop()
	if log, _ := os.ReadFile(r.logFile); strings.Contains(string(log), "kept_lines") {
		t.Errorf("the log names a kept line: %s", log)
	}
}

// The checks' refusal of a kept app stops the relay at start, rather than leaving it out.
func TestRefusesToStartWithKeptAppsItCantServe(t *testing.T) {
	keepArchives(t, "", time.Now(), nil)
	keptArchives = func() fs.FS { return fstest.MapFS{"v1.4.2.tar.gz": {Data: []byte("not an archive")}} }
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	// A relay that starts anyway stops at once, so the test fails rather than waits.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	err := run(ctx, []string{"--listen", "127.0.0.1:0", "--log-file", t.TempDir() + "/relay.log"}, io.Discard, func(net.Addr) { cancel() })
	if err == nil || !strings.Contains(err.Error(), "kept apps") {
		t.Errorf("run = %v, want the kept apps refused", err)
	}
}
