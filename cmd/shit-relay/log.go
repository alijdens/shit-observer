package main

import (
	"context"
	"io"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/alijdens/shit-observer/internal/relay"
)

const (
	logMaxSize = 5 << 20
	logBackups = 3
)

// newLogger returns the relay's logger and what closes its file. Without a file, it logs to stderr. With
// one, the file gets everything from info up and stderr only warnings and errors: under systemd stderr is
// the journal, which then holds only what may need someone's attention.
//
// The log holds errors and totals, never an instance id or a client IP per connection.
func newLogger(stderr io.Writer, file string) (*slog.Logger, io.Closer, error) {
	if file == "" {
		return slog.New(slog.NewTextHandler(stderr, nil)), io.NopCloser(nil), nil
	}
	f, err := openRolling(file, logMaxSize, logBackups)
	if err != nil {
		return nil, nil, err
	}
	toFile := slog.NewTextHandler(f, nil)
	return slog.New(slog.NewMultiHandler(toFile, stderrHandler(stderr, slog.LevelWarn))), f, nil
}

// stderrHandler writes level= lines without a time, which the journal stamps.
func stderrHandler(stderr io.Writer, level slog.Level) slog.Handler {
	return slog.NewTextHandler(stderr, &slog.HandlerOptions{Level: level, ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
		if len(groups) == 0 && a.Key == slog.TimeKey {
			return slog.Attr{}
		}
		return a
	}})
}

// repeatLogEvery is the most often one kind of line logged as it happens (a limit's hits, refused
// pushes, a push service's failures) is written, so a client hammering the relay doesn't flood its log.
const repeatLogEvery = time.Minute

// totals counts the relay's connections, the bytes it copies, its limits' hits and the most sockets it
// held at once, for the hourly log line: an operational view that names no instance and no client.
type totals struct {
	control, channel, pairing, join atomic.Int64
	fromBrowsers, toBrowsers        atomic.Int64

	mu sync.Mutex
	// sockets are the WebSockets the relay holds, and peakSockets the most it held at once since the
	// hourly line.
	sockets, peakSockets int64
	// limited are each limit's hits since the hourly line.
	limited map[relay.Limit]int64
	// pushes are the refused pushes and each push service's failed posts since the hourly line.
	pushes map[string]int64
	// unlogged are the events of each kind of line since its last one, logged at logged.
	unlogged map[string]int64
	logged   map[string]time.Time
}

func newTotals() *totals {
	return &totals{limited: map[relay.Limit]int64{}, pushes: map[string]int64{}, unlogged: map[string]int64{}, logged: map[string]time.Time{}}
}

// due counts an event of kind and returns whether it gets a line now, with the events it accounts for:
// at most one line every repeatLogEvery for each kind. t.mu is held.
func (t *totals) due(kind string) (int64, bool) {
	t.unlogged[kind]++
	if last, ok := t.logged[kind]; ok && time.Since(last) < repeatLogEvery {
		return 0, false
	}
	n := t.unlogged[kind]
	t.unlogged[kind] = 0
	t.logged[kind] = time.Now()
	return n, true
}

func (t *totals) Connected(c relay.Conn) func() {
	switch c.Kind {
	case relay.KindControl:
		t.control.Add(1)
	case relay.KindChannel:
		t.channel.Add(1)
	case relay.KindPairing:
		t.pairing.Add(1)
	case relay.KindJoin:
		t.join.Add(1)
	}
	return func() {}
}

func (t *totals) Copied(_ relay.Conn, fromBrowser bool, size int) {
	if fromBrowser {
		t.fromBrowsers.Add(int64(size))
	} else {
		t.toBrowsers.Add(int64(size))
	}
}

func (t *totals) Sockets(open int64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sockets = open
	t.peakSockets = max(t.peakSockets, open)
}

// Limited logs which limit was hit and how often since its last line, at most every repeatLogEvery.
func (t *totals) Limited(l relay.Limit) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.limited[l]++
	if n, ok := t.due("limit " + l.String()); ok {
		slog.Info("relay limit hit", "limit", l.String(), "hits", n)
	}
}

// PushRefused logs how many notifications were refused since its last line, at most every
// repeatLogEvery. The line holds nothing the instances sent.
func (t *totals) PushRefused() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pushes["refused"]++
	if n, ok := t.due("push refused"); ok {
		slog.Warn("push refused", "refused", n)
	}
}

// PushFailed logs a push service's failed posts since its last line, with the latest one's status or
// error, at most every repeatLogEvery for each service.
func (t *totals) PushFailed(service string, status int, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pushes["failed."+service]++
	n, ok := t.due("push failed " + service)
	if !ok {
		return
	}
	attrs := []any{"service", service, "failures", n}
	if err != nil {
		attrs = append(attrs, "err", err)
	} else {
		attrs = append(attrs, "status", status)
	}
	slog.Warn("push failed", attrs...)
}

// log logs the totals since the last one, and starts counting anew.
func (t *totals) log() {
	var limited []any
	t.mu.Lock()
	for _, l := range relay.AllLimits {
		limited = append(limited, slog.Int64(l.String(), t.limited[l]))
	}
	clear(t.limited)
	var pushes []any
	for _, k := range slices.Sorted(maps.Keys(t.pushes)) {
		pushes = append(pushes, slog.Int64(k, t.pushes[k]))
	}
	clear(t.pushes)
	// Those still open count towards the next hour's peak.
	peak := t.peakSockets
	t.peakSockets = t.sockets
	t.mu.Unlock()
	slog.Info("relay totals",
		"control_connections", t.control.Swap(0),
		"channel_connections", t.channel.Swap(0),
		"pairing_connections", t.pairing.Swap(0),
		"join_connections", t.join.Swap(0),
		"bytes_from_browsers", t.fromBrowsers.Swap(0),
		"bytes_to_browsers", t.toBrowsers.Swap(0),
		"peak_sockets", peak,
		slog.Group("limited", limited...),
		slog.Group("pushes", pushes...))
}

// logEvery logs the totals on each tick until ctx ends.
func (t *totals) logEvery(ctx context.Context, tick <-chan time.Time) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick:
			t.log()
		}
	}
}
