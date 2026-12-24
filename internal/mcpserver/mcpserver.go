// Package mcpserver is `shit mcp`: the agent operations as MCP tools, thin calls to the daemon's local
// API. It holds an agent
// connection with the daemon for as long as it runs, so the reviews shared through it end when it does,
// telling the owner no answer is coming.
package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
)

// Options configure Run.
type Options struct {
	// Connect returns a client of a daemon of this binary's version, starting one if needed. Run starts
	// with it.
	Connect func(ctx context.Context) (*api.ClientWithResponses, error)
	// Reconnect is Connect for every later call: it accepts a daemon of any version, as a newer shit may
	// have replaced the daemon since, and never stops one. It is also how a server that couldn't
	// register at the start registers later. Connect when nil.
	Reconnect func(ctx context.Context) (*api.ClientWithResponses, error)
	// Agent is what the server tells the daemon it serves: its integration's version, harness and session.
	Agent api.AgentInfo
	// SessionMeta is the key of a call's _meta that holds the harness session, as the integration names it,
	// to label the reviews share_doc shares with and to wake; empty when the harness sends none. A call without it, or
	// with a value that isn't a string, shares with no label.
	SessionMeta string
	// WakeCommand is the command that starts a turn in a session, run without a shell with
	// SessionPlaceholder and NoticePlaceholder replaced in its arguments. With it, the server waits itself
	// on the reviews a session's calls name, the session being the one SessionMeta gives, and runs it when
	// one has something for the agent. Empty when the harness has none.
	WakeCommand []string
	// WakeTimeout is how long one run of WakeCommand may take; zero means DefaultWakeTimeout.
	WakeTimeout time.Duration
	// WorkingDir is the agent session's working directory: share_doc resolves paths against it, and it
	// becomes the root of the reviews shared. With FromRoots, only for a client that lists no roots.
	WorkingDir string
	// FromRoots has share_doc take the working directory from the client's MCP roots, when it lists any:
	// the root that holds an absolute path, or else the first. A harness that neither says which directory
	// it starts the server in nor substitutes one in its arguments may list the session's workspace there.
	FromRoots bool
	// Version is the server's version, as the MCP client sees it.
	Version string
	// Command is the command line that reaches the daemon (cmdline.For), which the instructions, tool
	// descriptions and results give for every shit command they have the agent run; the default daemon's
	// when empty.
	Command string
	// Retry is the pause before attaching again once an attach ended; zero means DefaultRetry.
	Retry time.Duration
	// FormTimeout is how long a pairing form counts; zero means DefaultFormTimeout.
	FormTimeout time.Duration
	// Now is the clock pairing forms count by; time.Now when nil.
	Now func() time.Time
	// After is the timer that withdraws a pairing form sent within a call, and with WakeCommand also paces
	// its tries and ends a wait_for_comments call; time.After when nil.
	After func(time.Duration) <-chan time.Time
}

// DefaultRetry is the pause before attaching again once an attach ended, so a daemon that is stopping
// isn't asked in a loop.
const DefaultRetry = 200 * time.Millisecond

// endTimeout bounds ending the agent connection when the server exits.
const endTimeout = 5 * time.Second

// Run registers an agent connection with the daemon, keeps it attached and serves MCP on t until the
// client disconnects or ctx ends, then ends the connection, which ends its reviews. A connection that
// drops, as when the daemon restarts, is attached again, so it keeps its reviews if that happens
// within the daemon's grace period. When no daemon answers at the start, or one refuses to run, as on
// data a newer shit wrote, it serves all the same: every tool call fails with why until one reaches a
// daemon, which registers the connection then.
func Run(ctx context.Context, t mcp.Transport, o Options) error {
	if o.Retry == 0 {
		o.Retry = DefaultRetry
	}
	if o.FormTimeout == 0 {
		o.FormTimeout = DefaultFormTimeout
	}
	if o.WakeTimeout == 0 {
		o.WakeTimeout = DefaultWakeTimeout
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.After == nil {
		o.After = time.After
	}
	if o.Reconnect == nil {
		o.Reconnect = o.Connect
	}
	if o.Command == "" {
		o.Command = cmdline.Default
	}
	attachCtx, stopAttach := context.WithCancel(context.WithoutCancel(ctx))
	conn := &connection{connect: o.Reconnect, info: o.Agent, retry: o.Retry, kick: make(chan struct{}, 1), reached: make(chan struct{}), attachCtx: attachCtx}
	c, err := o.Connect(ctx)
	if err == nil {
		err = conn.establish(ctx, c)
	}
	if err != nil {
		// Served, so the harness keeps the server and the agent reads why on its tool calls.
		slog.Warn("no agent connection with the daemon: the first tool call that reaches one registers it", "err", err)
	}

	var w *wakes
	if len(o.WakeCommand) > 0 {
		w = newWakes(context.WithoutCancel(ctx), conn, o)
	}
	err = newServer(conn, w, o).Run(ctx, t)
	if w != nil {
		// Before the connection ends, since a wait connects an ended review again.
		w.close()
	}
	stopAttach()
	conn.attaching.Wait()
	if id, _ := conn.current(); id != "" {
		endCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), endTimeout)
		defer cancel()
		if endErr := conn.end(endCtx); endErr != nil {
			// The daemon ends the connection itself once the grace period passes.
			slog.Warn("ending the agent connection", "err", endErr)
		}
	}
	if ctx.Err() != nil {
		return nil
	}
	return err
}

// connection is the agent connection the server holds with the daemon. It has no id until it is
// registered, at the start or at the first tool call that reaches a daemon.
type connection struct {
	connect func(ctx context.Context) (*api.ClientWithResponses, error)
	info    api.AgentInfo
	retry   time.Duration
	// kick wakes keepAttached once a tool call reached the daemon after keepAttached couldn't.
	kick chan struct{}
	// attachCtx bounds keepAttached, which runs in attaching once the connection is registered.
	attachCtx context.Context
	attaching sync.WaitGroup
	// renewing serializes registering, so concurrent calls register one connection.
	renewing sync.Mutex

	mu     sync.Mutex
	id     string
	client *api.ClientWithResponses
	// reached is closed, and replaced, each time a daemon was reached: kick has one consumer.
	reached chan struct{}
	// warning is the daemon's last word on the integration's version, which every tool result carries.
	warning string
	// notice is the daemon's notice of a newer shit, which the next tool result carries, and noticed the
	// notices results carried: a daemon that restarted forgets it told this connection.
	notice  string
	noticed map[string]bool
}

func (c *connection) current() (string, *api.ClientWithResponses) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.id, c.client
}

// reachable is the client of the daemon last reached, and a channel closed once one is reached again.
func (c *connection) reachable() (*api.ClientWithResponses, <-chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.client, c.reached
}

func (c *connection) tellReached() {
	c.mu.Lock()
	defer c.mu.Unlock()
	close(c.reached)
	c.reached = make(chan struct{})
}

func (c *connection) setWarning(w *string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.warning = ""
	if w != nil {
		c.warning = *w
	}
}

func (c *connection) currentWarning() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.warning
}

// setNotice keeps the daemon's notice n, if any, for the next tool result, unless one carried it already.
func (c *connection) setNotice(n *string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if n != nil && !c.noticed[*n] {
		c.notice = *n
	}
}

// takeNotice returns the notice the next tool result carries, once.
func (c *connection) takeNotice() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := c.notice
	if n != "" {
		if c.noticed == nil {
			c.noticed = map[string]bool{}
		}
		c.noticed[n] = true
		c.notice = ""
	}
	return n
}

// daemon returns a client of the daemon for a tool call, through Reconnect, registering the connection
// first if it has none yet.
func (c *connection) daemon(ctx context.Context) (*api.ClientWithResponses, error) {
	cl, err := c.connect(ctx)
	if err != nil {
		return nil, err
	}
	if id, _ := c.current(); id == "" {
		if err := c.establish(ctx, cl); err != nil {
			return nil, err
		}
		c.tellReached()
		return cl, nil
	}
	c.mu.Lock()
	c.client = cl
	id := c.id
	c.mu.Unlock()
	// The daemon may have been replaced, by one of another version, before keepAttached tells it what
	// the connection serves: the tool call's result carries the warning it answers now. A daemon that
	// forgot the connection is keepAttached's to find, or the share's.
	if _, err := c.update(ctx, cl, id); err != nil {
		slog.Warn("telling the daemon what the agent connection serves", "err", err)
	}
	c.tellReached()
	select {
	case c.kick <- struct{}{}:
	default:
	}
	return cl, nil
}

func (c *connection) register(ctx context.Context, cl *api.ClientWithResponses) error {
	res, err := cl.RegisterAgentWithResponse(ctx, c.info)
	if err != nil {
		return fmt.Errorf("registering with the daemon: %w", err)
	}
	if res.JSON201 == nil {
		return fmt.Errorf("registering with the daemon: %w", unexpected(res.Status(), res.Body))
	}
	c.mu.Lock()
	c.id = res.JSON201.Connection
	c.client = cl
	c.mu.Unlock()
	c.setWarning(res.JSON201.Warning)
	c.setNotice(res.JSON201.Notice)
	return nil
}

// establish registers the connection with the daemon cl and keeps it attached, unless a concurrent call
// did it already.
func (c *connection) establish(ctx context.Context, cl *api.ClientWithResponses) error {
	c.renewing.Lock()
	defer c.renewing.Unlock()
	if id, _ := c.current(); id != "" {
		return nil
	}
	if err := c.register(ctx, cl); err != nil {
		return err
	}
	c.attaching.Go(func() { c.keepAttached(c.attachCtx) })
	return nil
}

// update tells the daemon what the connection serves, which a daemon that started since doesn't know,
// and records the warning it answers. It reports whether the daemon forgot the connection.
func (c *connection) update(ctx context.Context, cl *api.ClientWithResponses, id string) (forgotten bool, err error) {
	up, err := cl.UpdateAgentWithResponse(ctx, id, c.info)
	switch {
	case err != nil:
		return false, err
	case up.JSON404 != nil:
		return true, nil
	case up.JSON200 == nil:
		return false, unexpected(up.Status(), up.Body)
	}
	c.setWarning(up.JSON200.Warning)
	c.setNotice(up.JSON200.Notice)
	return false, nil
}

// attach updates the connection, then keeps it attached until the daemon answers. It reports whether
// the daemon forgot the connection.
func (c *connection) attach(ctx context.Context, cl *api.ClientWithResponses, id string) (forgotten bool, err error) {
	if forgotten, err := c.update(ctx, cl, id); forgotten || err != nil {
		return forgotten, err
	}
	res, err := cl.AttachAgentWithResponse(ctx, id)
	if err != nil {
		return false, err
	}
	return res.JSON404 != nil, nil
}

// renew registers a new connection in place of stale, which the daemon no longer knows, unless that was
// done already: keepAttached and a share can both find it out, and only one connection may follow.
func (c *connection) renew(ctx context.Context, cl *api.ClientWithResponses, stale string) error {
	c.renewing.Lock()
	defer c.renewing.Unlock()
	if id, _ := c.current(); id != stale {
		return nil
	}
	slog.Warn("the daemon forgot this agent connection, and ended its reviews: registering again")
	return c.register(ctx, cl)
}

// keepAttached attaches the connection until ctx ends, attaching again, after telling the daemon what
// the connection serves, whenever an attach ends. A daemon that forgot the connection ended its
// reviews, so it registers a new one for the next shares. When the daemon can't be reached, it waits
// for a tool call to reach it rather than starting daemons in a loop.
func (c *connection) keepAttached(ctx context.Context) {
	for {
		id, cl := c.current()
		forgotten, err := c.attach(ctx, cl, id)
		if ctx.Err() != nil {
			return
		}
		if err == nil && forgotten {
			if err := c.renew(ctx, cl, id); err == nil {
				continue
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(c.retry):
		}
		if _, err := c.daemon(ctx); err != nil {
			slog.Error("reaching the daemon to attach the agent connection again", "err", err)
			select {
			case <-ctx.Done():
				return
			case <-c.kick:
			}
		}
		// Drained, so a kick from this attempt doesn't count as a later one.
		select {
		case <-c.kick:
		default:
		}
	}
}

func (c *connection) end(ctx context.Context) error {
	id, cl := c.current()
	res, err := cl.EndAgentWithResponse(ctx, id)
	if err != nil {
		return err
	}
	if res.StatusCode() != 204 && res.JSON404 == nil {
		return errors.New(res.Status())
	}
	return nil
}
