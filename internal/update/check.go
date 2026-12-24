package update

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Interval is how often the daemon asks its channel for the latest version, and how often the owner is
// told on a terminal of a newer one.
const Interval = 24 * time.Hour

// Status is what the daemon's check knows.
type Status struct {
	// Checked is when the daemon last asked the channel, whether or not it answered; zero until then.
	Checked time.Time
	// Latest is the channel's latest version at the last check it answered; nil until one did.
	Latest *Version
	// Newer tells Latest is newer than the running version, and Breaking that updating to it starts a new
	// breaking line.
	Newer, Breaking bool
}

// state is what the checker keeps in its file, so a restart neither asks the channel again nor tells
// the owner again within an Interval.
type state struct {
	Checked time.Time `json:"checked,omitzero"`
	Latest  string    `json:"latest,omitempty"`
	// Told is when the owner was last told on a terminal.
	Told time.Time `json:"told,omitzero"`
}

// Checker is the daemon's check for a newer shit: it asks the channel when the daemon starts and then
// every Interval, at most once an Interval across restarts. It only says what it found: updating is the
// owner's call. Its methods are safe for concurrent use.
type Checker struct {
	path    string
	running Version
	latest  func(ctx context.Context) (Version, error)
	now     func() time.Time
	after   func(time.Duration) <-chan time.Time

	mu    sync.Mutex
	state state
}

// NewChecker returns a checker of the running version that asks latest for the channel's latest version
// and keeps what it learns in the file at path, reading what an earlier one kept there.
func NewChecker(path string, running Version, latest func(ctx context.Context) (Version, error)) *Checker {
	c := &Checker{path: path, running: running, latest: latest, now: time.Now, after: time.After}
	b, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(b, &c.state)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		// Asked again, as on a first run.
		slog.Warn("reading the update check's state", "path", path, "err", err)
		c.state = state{}
	}
	return c
}

// Run checks once an Interval has passed since the last check, at once if it has already, until ctx
// ends. A check that fails is logged and tried again an Interval later.
func (c *Checker) Run(ctx context.Context) {
	for {
		c.mu.Lock()
		// Capped, so a clock set back doesn't put the next check off for longer.
		wait := min(c.state.Checked.Add(Interval).Sub(c.now()), Interval)
		c.mu.Unlock()
		if wait > 0 {
			select {
			case <-ctx.Done():
				return
			case <-c.after(wait):
			}
		}
		if !c.check(ctx) {
			return
		}
	}
}

// check asks the channel for its latest version and records it, and reports false when ctx ended first.
func (c *Checker) check(ctx context.Context) bool {
	v, err := c.latest(ctx)
	if ctx.Err() != nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state.Checked = c.now()
	if err != nil {
		slog.Warn("checking for a newer shit, tried again in a day", "err", err)
	} else {
		c.state.Latest = v.String()
		slog.Info("checked for a newer shit", "latest", v.String())
	}
	c.save()
	return true
}

// Status is what the checker knows now.
func (c *Checker) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status()
}

func (c *Checker) status() Status {
	s := Status{Checked: c.state.Checked}
	// The file is the daemon's own, but parsed anyway: only a release's version reaches the agent.
	if v, err := Parse(c.state.Latest); err == nil {
		s.Latest = &v
		s.Newer = v.Compare(c.running) > 0
		s.Breaking = s.Newer && v.Breaking(c.running)
	}
	return s
}

// TellOwner reports whether to tell the owner on a terminal of a newer version now: when one is known
// and they weren't told within the last Interval. It records the time when it does.
func (c *Checker) TellOwner() (Status, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.status()
	now := c.now()
	if !s.Newer || now.Sub(c.state.Told) < Interval && !c.state.Told.After(now) {
		return s, false
	}
	c.state.Told = now
	c.save()
	return s, true
}

// save writes the state to the checker's file, replacing it in one step. c.mu is held, so a write never
// replaces a newer state with an older one. A failure is logged: the next run asks the channel again,
// or tells the owner again, sooner than it would have.
func (c *Checker) save() {
	b, err := json.Marshal(c.state)
	if err == nil {
		err = writeFile(c.path, b)
	}
	if err != nil {
		slog.Error("saving the update check's state", "path", c.path, "err", err)
	}
}

func writeFile(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	_, err = tmp.Write(b)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return err
}
