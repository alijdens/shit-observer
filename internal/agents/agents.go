// Package agents tracks the agent connections the daemon knows, such as each `shit mcp` server's, and
// ends a connection's reviews once the connection ends for good.
package agents

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/alijdens/shit-observer/internal/cmdline"
)

// Grace is how long a dropped connection has to attach again before its reviews end: long enough for
// its MCP server to reach a daemon that restarted.
const Grace = 10 * time.Second

// GraceFromEnv reads SHIT_AGENT_GRACE, a duration such as "500ms", through getenv: Grace when unset.
func GraceFromEnv(getenv func(string) string) (time.Duration, error) {
	v := getenv("SHIT_AGENT_GRACE")
	if v == "" {
		return Grace, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 {
		return 0, fmt.Errorf("SHIT_AGENT_GRACE=%q: want a positive duration such as 10s", v)
	}
	return d, nil
}

var (
	// ErrUnknown means the registry doesn't know the connection: it was never registered, ended, or
	// stayed detached past the grace period.
	ErrUnknown = errors.New("unknown agent connection")
	// ErrClosed means the registry is closed: the daemon is stopping.
	ErrClosed = errors.New("agent connections closed")
)

// Registry holds the agent connections. A connection is attached while at least one Attach of it is
// pending; once the last one returns, the connection has the grace period to attach again, or it ends
// and its reviews with it. Its methods are safe for concurrent use.
type Registry struct {
	grace time.Duration
	end   func(ctx context.Context, conn string) error
	// afterFunc is time.AfterFunc; tests fire the timers themselves.
	afterFunc func(time.Duration, func()) timer
	// counted, when set, runs once Attach counted the connection attached; tests wait on it.
	counted func()

	// life is canceled by Close, which ends the endings in flight.
	life    context.Context
	endLife context.CancelFunc
	ending  sync.WaitGroup

	mu      sync.Mutex
	conns   map[string]*conn
	closed  bool
	closing chan struct{}
}

// Info is what a connection serves, as its harness integration configured it. Each field may be empty.
type Info struct {
	// PluginVersion is the version of the integration that started the agent.
	PluginVersion string
	// Harness is the harness's name in commands, such as claude-code.
	Harness string
	// Session is the harness session the agent serves, which labels the reviews it shares without a
	// label of their own.
	Session string
	// Name is the agent's name the owner sees on its comments, such as Claude, as Name made it.
	Name string
}

// MaxName is how many characters of the agent's name the owner sees.
const MaxName = 32

// Name is the agent's name a harness integration gives, made fit to show as a label: whitespace runs
// become one space, characters that don't print are dropped, and it's cut past MaxName characters. The
// core takes it as given and knows no harness's name.
func Name(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	name := []rune(strings.Join(strings.Fields(s), " "))
	return strings.TrimSpace(string(name[:min(len(name), MaxName)]))
}

// Warning is what the agent is told (the owner's page says its own sentence) when the integration is of another version than
// version, the daemon's: an empty string when it isn't, or doesn't say. command is the command line that
// reaches the daemon (cmdline.For).
func (i Info) Warning(version, command string) string {
	if i.PluginVersion == "" || i.PluginVersion == version {
		return ""
	}
	return RestartWarning(i.PluginVersion, version, i.Harness, command)
}

// RestartWarning tells an agent session that its integration, of version from, is of another version
// than `shit`'s, version, and to restart, or to set it up again with command, the command line that
// reaches the daemon (cmdline.For). from and harness, the harness's name, may be empty when the caller
// doesn't say, as for a call too old for this version to serve.
func RestartWarning(from, version, harness, command string) string {
	setup := "`" + command + " setup` for your harness"
	if harness != "" {
		setup = "`" + command + " setup " + harness + "`"
	}
	plugin := fmt.Sprintf("is from %s and `shit` is %s", from, version)
	if from == "" {
		plugin = fmt.Sprintf("is from another version than `shit`, %s", version)
	}
	return fmt.Sprintf("the S.H.I.T. plugin in this session %s: restart the session, or run %s if that doesn't fix it", plugin, setup)
}

// UpdateNotice tells an agent that shit latest is out, newer than running, the daemon's version, and that
// updating is the user's call. latest is a release's version,
// never other text from the network, since it reaches the agent's context. A daemon other than the default
// one, isDefault false, runs a build `shit update` doesn't restart it on, so the user updates it by hand.
func UpdateNotice(latest, running string, breaking, isDefault bool) string {
	release := ""
	if breaking {
		release = ", a breaking release"
	}
	if !isDefault {
		return fmt.Sprintf("shit %s is available (this daemon runs %s)%s. Tell the user, who updates this daemon's build and restarts the daemon by hand; "+
			"their agent sessions need a restart after it.", latest, running, release)
	}
	return fmt.Sprintf("shit %s is available (this daemon runs %s)%s. Tell the user, and run `%s update` only once they agree; "+
		"their agent sessions need a restart after it.", latest, running, release, cmdline.Default)
}

type conn struct {
	info Info
	// noticed is the version the connection was last told is available.
	noticed  string
	attached int
	// timer counts down the grace period while the connection is detached; gen tells a timer that fired
	// after being replaced or stopped from the current one.
	timer timer
	gen   int
}

type timer interface{ Stop() bool }

// New returns a registry whose connections end through end, called with the connection once it ends
// for good, grace after its last Attach returned.
func New(grace time.Duration, end func(ctx context.Context, conn string) error) *Registry {
	life, endLife := context.WithCancel(context.Background())
	return &Registry{
		grace:     grace,
		end:       end,
		afterFunc: func(d time.Duration, f func()) timer { return time.AfterFunc(d, f) },
		life:      life,
		endLife:   endLife,
		conns:     map[string]*conn{},
		closing:   make(chan struct{}),
	}
}

// Open adds connections a previous daemon knew, detached: each has the grace period to attach again.
func (r *Registry) Open(conns []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, id := range conns {
		if _, ok := r.conns[id]; ok {
			continue
		}
		c := &conn{}
		r.conns[id] = c
		r.detached(id, c)
	}
}

// Register adds a new connection serving info and returns its unguessable id. It counts down no grace
// period until it has been attached once.
func (r *Registry) Register(info Info) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return "", ErrClosed
	}
	id := rand.Text()
	r.conns[id] = &conn{info: info}
	return id, nil
}

// Update records what the connection serves, as a connection a previous daemon knew tells this one. It
// returns ErrUnknown for a connection the registry doesn't know.
func (r *Registry) Update(id string, info Info) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, ok := r.conns[id]
	if !ok {
		return ErrUnknown
	}
	c.info = info
	return nil
}

// Info returns what the connection serves, and false for a connection the registry doesn't know.
func (r *Registry) Info(id string) (Info, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, ok := r.conns[id]
	if !ok {
		return Info{}, false
	}
	return c.info, true
}

// Notify reports whether the connection is to be told now that version is available: false once it
// was, so an agent hears of a version once, and for a connection
// the registry doesn't know.
func (r *Registry) Notify(id, version string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, ok := r.conns[id]
	if !ok || c.noticed == version {
		return false
	}
	c.noticed = version
	return true
}

// Known tells whether the registry knows the connection, attached or not.
func (r *Registry) Known(id string) bool {
	_, ok := r.Info(id)
	return ok
}

// Attach keeps the connection attached until ctx ends, returning ctx's error, or the registry closes,
// returning ErrClosed. It returns ErrUnknown at once for a connection the registry doesn't know. A ctx
// canceled with ErrClosed as its cause, as when the daemon stops serving, leaves the connection without
// a grace period: the next daemon gives it one.
func (r *Registry) Attach(ctx context.Context, id string) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return ErrClosed
	}
	c, ok := r.conns[id]
	if !ok {
		r.mu.Unlock()
		return ErrUnknown
	}
	c.attached++
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	c.gen++
	r.mu.Unlock()
	if r.counted != nil {
		r.counted()
	}

	var err error
	select {
	case <-ctx.Done():
		err = ctx.Err()
	case <-r.closing:
		err = ErrClosed
	}
	stopping := errors.Is(context.Cause(ctx), ErrClosed)

	r.mu.Lock()
	defer r.mu.Unlock()
	c.attached--
	// An ended connection, or one ended and registered again, isn't this one any more.
	if c.attached == 0 && !r.closed && !stopping && r.conns[id] == c {
		r.detached(id, c)
	}
	return err
}

// detached starts the connection's grace period. r.mu is held.
func (r *Registry) detached(id string, c *conn) {
	c.gen++
	gen := c.gen
	c.timer = r.afterFunc(r.grace, func() { r.expire(id, c, gen) })
}

func (r *Registry) expire(id string, c *conn, gen int) {
	r.mu.Lock()
	if r.closed || r.conns[id] != c || c.gen != gen || c.attached > 0 {
		r.mu.Unlock()
		return
	}
	delete(r.conns, id)
	r.ending.Add(1)
	r.mu.Unlock()
	defer r.ending.Done()
	if err := r.end(r.life, id); err != nil {
		slog.Error("ending an agent connection's reviews", "err", err)
	}
}

// End ends the connection now, as when its agent exits, with its reviews. It returns ErrUnknown for a
// connection the registry doesn't know.
func (r *Registry) End(ctx context.Context, id string) error {
	r.mu.Lock()
	c, ok := r.conns[id]
	if ok {
		delete(r.conns, id)
		if c.timer != nil {
			c.timer.Stop()
		}
	}
	r.mu.Unlock()
	if !ok {
		return ErrUnknown
	}
	return r.end(ctx, id)
}

// Close stops counting down grace periods, ends every pending Attach with ErrClosed and waits for the
// endings in flight, canceling them; the connections' reviews stay as they are.
func (r *Registry) Close(context.Context) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil
	}
	r.closed = true
	for _, c := range r.conns {
		if c.timer != nil {
			c.timer.Stop()
		}
	}
	close(r.closing)
	r.mu.Unlock()
	r.endLife()
	r.ending.Wait()
	return nil
}
