package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
)

// `shit reset` deletes the parts of what shit keeps that the owner picks, all of them by default, which
// leaves a new installation.

// resetParts are the parts reset deletes, in the order it lists and deletes them.
var resetParts = []string{"data", "key", "setups", "config", "logs"}

const resetDescription = `Stops the daemon commands talk to and deletes, for good, the parts --only picks, all of them by
default, which leaves a new installation:
  data     the database and every copy of it: every review, thread and comment, and the paired browsers
  key      the instance key, which takes data with it
  setups   every harness integration the daemon set up, which the daemon undoes in the harness first
  config   the default daemon's config file
  logs     the default daemon's log file
Without --only, the data dir goes too, with everything left in it. After deleting the data, every paired
browser has to pair again with ` + "`shit pair`" + `; after deleting the key, browsers reaching this machine
through the relay show it as offline until they do. It first lists what will go, and warns of that. On a
terminal, asks for "reset" to be typed; otherwise needs --yes.`

// resetPlan is what a reset of some parts deletes, read before the owner is asked.
type resetPlan struct {
	dir  string
	sock string
	// other tells the daemon is SHIT_DAEMON's.
	other bool
	// full tells every part is picked: the data dir goes too, with everything left in it.
	full  bool
	names []string
	parts []resetPart
	// setups are the setups recorded, which the daemon undoes.
	setups []integrations.Recorded
}

// resetPart is a part picked: what it deletes, or why it is skipped.
type resetPart struct {
	name  string
	what  []string
	paths []string
	skip  string
}

// planReset reads what deleting parts, of resetParts, of the daemon on sock deletes: the default daemon,
// or SHIT_DAEMON's when other.
func planReset(sock string, other bool, parts []string) (resetPlan, error) {
	dir, err := dataDirOf(sock, other)
	if err != nil {
		return resetPlan{}, err
	}
	p := resetPlan{dir: dir, sock: sock, other: other, full: len(parts) == len(resetParts), names: parts}
	for _, name := range parts {
		part := resetPart{name: name}
		var err error
		switch name {
		case "data":
			part.what = []string{"every review, thread and comment, the paired browsers and the copies taken before upgrades"}
			part.paths, err = store.Files(dir)
		case "key":
			part.what = []string{"the instance key: the relay sees a new instance"}
			part.paths, err = store.KeyFiles(dir)
		case "setups":
			ints := integrationsDir(dir)
			p.setups, err = integrations.Setups(ints, harnesses)
			for _, r := range p.setups {
				part.what = append(part.what, describeRecorded(r))
			}
			if exists(ints) {
				part.paths = []string{ints}
			}
		case "config":
			if other {
				part.skip = "SHIT_DAEMON's daemon runs from a config file of your own, which is never deleted"
				break
			}
			part.paths, err = existing(config.DefaultPath())
		case "logs":
			if other {
				part.skip = "SHIT_DAEMON's daemon logs to its own stderr, so there is nothing to delete"
				break
			}
			part.paths, err = existing(daemonclient.LogPath())
		}
		if err != nil {
			return p, err
		}
		if part.skip == "" && len(part.paths) == 0 && (name != "setups" || len(p.setups) == 0) {
			part.skip = "nothing to delete"
		}
		p.parts = append(p.parts, part)
	}
	return p, nil
}

func integrationsDir(dataDir string) string { return filepath.Join(dataDir, "integrations") }

// describeRecorded names a recorded setup to the user, such as "the Claude Code integration (shit@shit,
// user scope)".
func describeRecorded(r integrations.Recorded) string {
	t := r.Settings.Target()
	at := api.IntegrationTarget{Plugin: t.Plugin, Scope: t.Scope}
	if t.Project != "" {
		at.Project = &t.Project
	}
	return fmt.Sprintf("the %s integration (%s)", r.Harness.Title(), describe(at))
}

// existing is path in a list when there is a file there, and an empty list otherwise.
func existing(path string, err error) ([]string, error) {
	if err != nil || !exists(path) {
		return nil, err
	}
	return []string{path}, nil
}

// rest are the entries of the data dir no part names, which a full reset deletes too, but its lock and
// SHIT_DAEMON's socket.
func (p resetPlan) rest() ([]string, error) {
	entries, err := os.ReadDir(p.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	named := []string{daemon.DataLockPath(p.dir), p.sock, socket.LockPath(p.sock)}
	for _, part := range p.parts {
		named = append(named, part.paths...)
	}
	var rest []string
	for _, e := range entries {
		if path := filepath.Join(p.dir, e.Name()); !slices.Contains(named, path) {
			rest = append(rest, path)
		}
	}
	return rest, nil
}

// empty tells the reset deletes nothing.
func (p resetPlan) empty() bool {
	return !slices.ContainsFunc(p.parts, func(r resetPart) bool { return r.skip == "" }) && !(p.full && exists(p.dir))
}

// skips says which parts the reset skips, and why.
func (p resetPlan) skips() string {
	var b strings.Builder
	for _, part := range p.parts {
		if part.skip != "" {
			fmt.Fprintf(&b, "Skips %s: %s.\n", part.name, part.skip)
		}
	}
	return b.String()
}

// deletes tells the reset deletes the part named name.
func (p resetPlan) deletes(name string) bool {
	return slices.ContainsFunc(p.parts, func(r resetPart) bool { return r.name == name && r.skip == "" })
}

// pairingWarning says what deleting the data or the key costs the paired browsers, and is empty when the
// reset deletes neither. A browser can't learn it from the instance, which is another one after the reset.
func (p resetPlan) pairingWarning() string {
	switch {
	case p.deletes("key"):
		return pairAgain + ", and browsers reaching this machine through the relay show it as offline until they do.\n"
	case p.deletes("data"):
		return pairAgain + ".\n"
	}
	return ""
}

const pairAgain = "Every paired browser has to pair again with `shit pair`"

// listing says exactly what the reset deletes, what it skips, then what it costs the paired browsers.
func (p resetPlan) listing() (string, error) {
	items, err := p.items()
	if err != nil {
		return "", err
	}
	return "This deletes, for good:\n" + items + p.skips() + p.pairingWarning(), nil
}

// items are the lines of what the reset deletes, a part's name heading its first.
func (p resetPlan) items() (string, error) {
	var b strings.Builder
	for _, part := range p.parts {
		if part.skip != "" {
			continue
		}
		name := part.name
		for _, line := range slices.Concat(part.what, part.paths) {
			fmt.Fprintf(&b, "  %-9s %s\n", name, line)
			name = ""
		}
	}
	if p.full && exists(p.dir) {
		rest, err := p.rest()
		if err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "  and the data dir %s", p.dir)
		if len(rest) > 0 {
			b.WriteString(", with what else is in it:")
		}
		b.WriteString("\n")
		for _, path := range rest {
			fmt.Fprintf(&b, "  %-9s %s\n", "", path)
		}
	}
	return b.String(), nil
}

// parseParts reads --only: the parts picked, in resetParts' order, with data when key is picked.
func parseParts(v values) (parts []string, keyTookData bool, err error) {
	picked := map[string]bool{}
	for _, name := range strings.Split(v.flagString("only"), ",") {
		if !slices.Contains(resetParts, name) {
			return nil, false, v.usageError(fmt.Sprintf("unknown part %q: the parts are %s", name, strings.Join(resetParts, ", ")))
		}
		picked[name] = true
	}
	if picked["key"] && !picked["data"] {
		picked["data"], keyTookData = true, true
	}
	for _, name := range resetParts {
		if picked[name] {
			parts = append(parts, name)
		}
	}
	return parts, keyTookData, nil
}

func runReset(ctx context.Context, stdout io.Writer, v values) error {
	parts, keyTookData, err := parseParts(v)
	if err != nil {
		return err
	}
	sock, other := daemonSocket()
	p, err := planReset(sock, other, parts)
	if err != nil {
		return err
	}
	if keyTookData {
		if _, err := io.WriteString(stdout, "The key takes the data with it: the database refers to the key, and the browsers are paired to it.\n"); err != nil {
			return err
		}
	}
	if p.empty() {
		_, err := fmt.Fprintf(stdout, "%sNothing to reset.\n", p.skips())
		return err
	}
	command := "shit reset"
	if !p.full {
		command += " --only " + strings.Join(parts, ",")
	}
	listing, err := p.listing()
	if err != nil {
		return err
	}
	if err := confirm(stdout, "reset", command, listing, v.flagBool("yes")); err != nil {
		return err
	}
	return p.run(ctx, stdout)
}

// run has the daemon undo the setups, starting it if needed, then stops it and deletes the parts' files
// holding the data dir's lock, so a daemon started meanwhile fails instead of writing into what is being
// deleted.
func (p resetPlan) run(ctx context.Context, stdout io.Writer) error {
	summary, stopped, err := p.apply(ctx, stdout)
	if len(summary) > 0 {
		if _, werr := fmt.Fprintln(stdout, strings.Join(summary, "; ")); err == nil {
			err = werr
		}
	}
	if stopped && p.other {
		if _, werr := fmt.Fprintf(stdout, "nothing restarts the daemon at %s: start it again with `shit daemon run --config <file>`\n", p.sock); err == nil {
			err = werr
		}
	}
	return err
}

// apply is run without printing its summary: it returns what it did, as summary, which holds what it did
// before failing too, and whether it stopped the daemon.
func (p resetPlan) apply(ctx context.Context, stdout io.Writer) (summary []string, stopped bool, err error) {
	if len(p.setups) > 0 {
		if err := p.undoSetups(ctx, stdout); err != nil {
			return nil, false, err
		}
		// A daemon it started wrote its log, and a database and key where there were none.
		again, err := planReset(p.sock, p.other, p.names)
		if err != nil {
			return nil, false, err
		}
		p.parts = again.parts
	}
	stopped, err = daemonclient.Stop(ctx, p.sock)
	if err != nil {
		return nil, false, err
	}
	if stopped {
		summary = append(summary, "stopped the daemon")
	}
	deleted, err := p.delete()
	if len(deleted) > 0 {
		summary = append(summary, "deleted "+strings.Join(deleted, ", "))
	}
	return summary, stopped, err
}

// undoSetups has the daemon undo its setups, as it sets them up: with their recorded settings and its
// environment. It says which it couldn't undo.
func (p resetPlan) undoSetups(ctx context.Context, stdout io.Writer) error {
	c, err := connectSocket(ctx, p.sock, p.other, false)
	if err != nil {
		return fmt.Errorf("%w; nothing changed", err)
	}
	res, err := c.UndoSetupsWithResponse(ctx)
	switch {
	case err != nil:
		return err
	case res.JSON422 != nil:
		return fmt.Errorf("undoing the setups: %s", res.JSON422.Message)
	case res.JSON200 == nil:
		return fmt.Errorf("undoing the setups: %s %s", res.Status(), res.Body)
	}
	for _, s := range res.JSON200.Setups {
		if s.Error == nil {
			continue
		}
		if _, err := fmt.Fprintf(stdout, "Couldn't undo the %s integration (%s), deleted anyway: %s\n", s.Title, describe(s.Target), *s.Error); err != nil {
			return err
		}
	}
	return nil
}

// delete deletes the parts' files, and in a full reset the data dir, its lock last, and returns the parts
// it deleted.
func (p resetPlan) delete() ([]string, error) {
	if exists(p.dir) {
		lock, err := socket.TryLock(daemon.DataLockPath(p.dir))
		if errors.Is(err, socket.ErrLocked) {
			return nil, fmt.Errorf("a daemon still runs on %s: stop it and try again", p.dir)
		}
		if err != nil {
			return nil, err
		}
		defer lock.Unlock()
	}
	var deleted []string
	for _, part := range p.parts {
		if part.skip != "" {
			continue
		}
		paths := part.paths
		var err error
		// Listed again: the daemon may have written more since.
		switch part.name {
		case "data":
			paths, err = store.Files(p.dir)
		case "key":
			paths, err = store.KeyFiles(p.dir)
		}
		if err == nil {
			err = removeAll(paths)
		}
		if err != nil {
			return deleted, fmt.Errorf("deleting %s: %w", part.name, err)
		}
		if part.name == "config" || part.name == "logs" {
			// Its directory too, unless something else is in it.
			for _, path := range paths {
				os.Remove(filepath.Dir(path))
			}
		}
		deleted = append(deleted, part.name)
	}
	if !p.full {
		return deleted, nil
	}
	entries, err := os.ReadDir(p.dir)
	if errors.Is(err, fs.ErrNotExist) {
		return deleted, nil
	}
	if err != nil {
		return deleted, err
	}
	lock := daemon.DataLockPath(p.dir)
	var rest []string
	for _, e := range entries {
		if path := filepath.Join(p.dir, e.Name()); path != lock {
			rest = append(rest, path)
		}
	}
	if err := removeAll(append(rest, lock, p.dir)); err != nil {
		return deleted, fmt.Errorf("deleting the data dir: %w", err)
	}
	return deleted, nil
}

func removeAll(paths []string) error {
	for _, path := range paths {
		if err := os.RemoveAll(path); err != nil {
			return err
		}
	}
	return nil
}
