// Package integrations sets up S.H.I.T. in coding agents' harnesses and keeps each integration at the
// version of the shit that runs it. It knows harnesses only
// through Harness, and their settings only through Settings.
package integrations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// HarnessEnv is set, to the harness's name, in the environment of everything an integration runs. A
// command run with it that can't parse its arguments was run by an older copy of the integration, in a
// session that hasn't restarted since an upgrade.
const HarnessEnv = "SHIT_HARNESS"

// Harness is one harness's integration.
type Harness interface {
	// Name names the harness in commands, such as "claude-code".
	Name() string
	// Title names the harness to the user, such as "Claude Code".
	Title() string
	// NewSettings are the settings of a setup with in. It refuses a scope the harness doesn't have.
	NewSettings(in Inputs) (Settings, error)
	// Settings reads settings as Setup recorded them, the JSON encoding of the harness's Settings.
	Settings(recorded json.RawMessage) (Settings, error)
	// Files are the integration's files for version and s, by slash-separated path.
	Files(version string, s Settings) (map[string][]byte, error)
	// Current tells whether the harness has the integration set up with s installed, at version.
	Current(ctx context.Context, version string, s Settings) (bool, error)
	// Install installs the integration from the files in dir with s, or updates it to them when installed.
	// notes say what else it did, to the user. undo is what Uninstall reverses besides installing, as
	// earlier Installs of the setup returned it, nil for none, and Install returns it with what it did.
	Install(ctx context.Context, dir string, s Settings, undo json.RawMessage) (notes []string, _ json.RawMessage, err error)
	// Update has the harness update its installed copy of the integration set up with s to the files in
	// dir. It returns ErrNotInstalled when the harness no longer has it.
	Update(ctx context.Context, dir string, s Settings) error
	// Uninstall removes the integration set up with s from the harness, and reverses undo, as Install
	// returned it.
	Uninstall(ctx context.Context, s Settings, undo json.RawMessage) error
}

// Settings are how one setup of a harness's integration is done, built by the harness from Inputs and
// read only by it. Setup records them as JSON, and a refresh updates each setup with them.
type Settings interface {
	// ID tells setups apart, to the user too: setting up with a recorded ID replaces that setup, and with
	// another ID adds one.
	ID() string
	// Dir names the directory, under the harness's, that the setup's files are written in. Setups with the
	// same Dir share it: each rewrites the files with its own settings before it installs or updates them.
	Dir() string
	// Command is the shit the integration runs: a bare name, found through PATH, or an absolute path.
	Command() string
	// Target is where the setup installs the integration in the harness.
	Target() Target
}

// Inputs are what every harness builds a setup's settings from: a harness has no config of its own, and
// derives what it needs from these.
type Inputs struct {
	// Socket is the socket of the daemon the integration reaches, empty for the default daemon.
	Socket string
	// DataDir is the daemon's data dir, whose name names another daemon's plugin.
	DataDir string
	// Executable is the daemon's executable, symlinks resolved, which another daemon's integration runs.
	Executable string
	// Scope is the scope setup was asked for, empty for the harness's default.
	Scope string
	// Project is the directory setup ran in.
	Project string
}

// DefaultPlugin is the default daemon's plugin name.
const DefaultPlugin = "shit"

// Plugin is the integration's name in the harness, so the plugins of two daemons never share one.
func (in Inputs) Plugin() string { return PluginName(in.Socket == "", in.DataDir) }

// Command is the shit the integration runs: shit from PATH for the default daemon, which any build may start
// on demand, so a package manager's link on PATH keeps the integration on the version it links to; another
// daemon's own executable, so a checkout's build runs its own daemon's plugin.
func (in Inputs) Command() string {
	if in.Socket == "" {
		return "shit"
	}
	return in.Executable
}

// PluginName is the plugin name of the default daemon, or of another with its data dir in dataDir: the
// dir's name in lowercase, with anything but letters, digits and - turned into -, after shit- unless it
// starts with it. A dir named shit gives shit-shit, so another daemon never takes the default's name.
func PluginName(isDefault bool, dataDir string) string {
	if isDefault {
		return DefaultPlugin
	}
	name := []byte(strings.ToLower(filepath.Base(dataDir)))
	for i, c := range name {
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			name[i] = '-'
		}
	}
	if s := string(name); strings.HasPrefix(s, DefaultPlugin+"-") {
		return s
	}
	return DefaultPlugin + "-" + string(name)
}

// Scope is the scope of a setup asked for scope, of a harness with scopes, the first one the default: an
// error lists them when scope isn't one.
func Scope(h Harness, scope string, scopes []string) (string, error) {
	if scope == "" {
		return scopes[0], nil
	}
	if slices.Contains(scopes, scope) {
		return scope, nil
	}
	return "", fmt.Errorf("%s has no scope %q: its scopes are %s", h.Title(), scope, strings.Join(scopes, ", "))
}

// Target is where a setup installs an integration: its id in the harness, the harness's scope and, for a
// scope tied to a project, the project's directory.
type Target struct {
	Plugin, Scope, Project string
}

// ErrNotInstalled means the harness no longer has the integration installed: the user removed it.
var ErrNotInstalled = errors.New("the integration isn't installed in the harness any more")

// Hooks is a Harness whose integration runs hooks, through `shit hook <harness> <hook>`.
type Hooks interface {
	// RunHook runs the hook named name: it reads the harness's input from in and answers on out, and acts
	// on the daemon's reviews through reviews. It returns ErrNoHook when the integration has no such hook.
	RunHook(ctx context.Context, name string, in io.Reader, out io.Writer, reviews Reviews) error
}

// ErrNoHook means the integration has no hook of the name asked.
var ErrNoHook = errors.New("no such hook")

// Reviews is what a hook does with the daemon's reviews, which find a session's reviews by the label
// their session gave them. With no daemon running, no
// review is open: listing finds none, and labelling and ending do nothing.
type Reviews interface {
	// SessionReviews returns the open reviews labelled with a harness session, oldest first.
	SessionReviews(ctx context.Context, session string) ([]SessionReview, error)
	// LabelReview labels the review with handle with a harness session, replacing any label it had. A
	// review that doesn't exist, deleted meanwhile, is no error.
	LabelReview(ctx context.Context, handle, session string) error
	// EndSessionReviews ends the open reviews labelled with a harness session, in one call to the daemon,
	// since a harness may give its session-end hook little time. A session with none is no error.
	EndSessionReviews(ctx context.Context, session string) error
}

// SessionReview is an open review labelled with a harness session, as the daemon lists it.
type SessionReview struct {
	Handle    string
	DocPath   string
	Listening bool
}

// Setup writes h's files for version and s, installs them in the harness and records the setup with
// version, and returns what the harness noted. When it is recorded with version and s already and the
// harness has it installed, it does nothing and returns false.
func Setup(ctx context.Context, dir string, h Harness, s Settings, version string) (changed bool, notes []string, err error) {
	unlock, err := lock(dir)
	if err != nil {
		return false, nil, err
	}
	defer unlock()
	rec, err := readRecord(dir)
	if err != nil {
		return false, nil, err
	}
	setups := rec[h.Name()]
	i, err := find(h, setups, s.ID())
	if err != nil {
		return false, nil, err
	}
	b, err := json.Marshal(s)
	if err != nil {
		return false, nil, err
	}
	if i >= 0 && setups[i].Version == version && sameJSON(setups[i].Settings, b) {
		if ok, err := h.Current(ctx, version, s); err != nil || ok {
			return false, nil, err
		}
	}
	fdir := filesDir(dir, h, s)
	if err := write(fdir, h, version, s); err != nil {
		return false, nil, err
	}
	var undo json.RawMessage
	if i >= 0 {
		undo = setups[i].Undo
	}
	if notes, undo, err = h.Install(ctx, fdir, s, undo); err != nil {
		return false, nil, err
	}
	if i < 0 {
		setups = append(setups, setup{})
		i = len(setups) - 1
	}
	setups[i] = setup{Version: version, Settings: b, Undo: undo}
	rec[h.Name()] = setups
	return true, notes, writeRecord(dir, rec)
}

// find returns the index of the setup in setups whose settings have id, or -1.
func find(h Harness, setups []setup, id string) (int, error) {
	for i, r := range setups {
		s, err := h.Settings(r.Settings)
		if err != nil {
			return 0, fmt.Errorf("the record of %s: %w", h.Title(), err)
		}
		if s.ID() == id {
			return i, nil
		}
	}
	return -1, nil
}

// sameJSON tells whether a and b encode the same, the record having indented one of them.
func sameJSON(a, b []byte) bool {
	var ca, cb bytes.Buffer
	return json.Compact(&ca, a) == nil && json.Compact(&cb, b) == nil && bytes.Equal(ca.Bytes(), cb.Bytes())
}

// Refreshed is a setup done with another version that Refresh updated, failed to update, or skipped.
type Refreshed struct {
	Harness  Harness
	Settings Settings
	// Skipped tells Refresh left it alone, as it runs another shit.
	Skipped bool
	// Err is why the update failed; ErrNotInstalled when the harness no longer has the integration,
	// which Refresh then forgets.
	Err error
}

// Refresh brings the setups done with another version to version, when mine says they run this shit: it
// rewrites their files and has their harnesses update them, each with the settings it was set up with.
// One that fails stays recorded with its old version, so the next Refresh tries again. Harnesses set up
// but not in hs are left alone.
func Refresh(ctx context.Context, dir string, hs []Harness, version string, mine func(Settings) bool) ([]Refreshed, error) {
	// Most runs find nothing to do, and needn't wait for the lock.
	rec, err := readRecord(dir)
	if err != nil || !stale(rec, hs, version) {
		return nil, err
	}
	unlock, err := lock(dir)
	if err != nil {
		return nil, err
	}
	defer unlock()
	// Another shit may have refreshed them while this one waited for the lock.
	if rec, err = readRecord(dir); err != nil {
		return nil, err
	}
	var out []Refreshed
	for _, h := range hs {
		setups, ok := rec[h.Name()]
		if !ok {
			continue
		}
		var kept []setup
		for _, r := range setups {
			if r.Version == version {
				kept = append(kept, r)
				continue
			}
			s, err := h.Settings(r.Settings)
			if err != nil {
				return out, fmt.Errorf("the record of %s: %w", h.Title(), err)
			}
			if !mine(s) {
				out = append(out, Refreshed{Harness: h, Settings: s, Skipped: true})
				kept = append(kept, r)
				continue
			}
			fdir := filesDir(dir, h, s)
			err = write(fdir, h, version, s)
			if err == nil {
				err = h.Update(ctx, fdir, s)
			}
			out = append(out, Refreshed{Harness: h, Settings: s, Err: err})
			if errors.Is(err, ErrNotInstalled) {
				continue
			}
			if err == nil {
				r.Version = version
			}
			kept = append(kept, r)
		}
		if len(kept) == 0 {
			delete(rec, h.Name())
		} else {
			rec[h.Name()] = kept
		}
	}
	return out, writeRecord(dir, rec)
}

// Stale tells whether a harness in hs has a setup done with another version than version.
func Stale(dir string, hs []Harness, version string) (bool, error) {
	rec, err := readRecord(dir)
	return err == nil && stale(rec, hs, version), err
}

func stale(rec record, hs []Harness, version string) bool {
	for _, h := range hs {
		if slices.ContainsFunc(rec[h.Name()], func(r setup) bool { return r.Version != version }) {
			return true
		}
	}
	return false
}

// Recorded is a setup in the record, and how undoing it went: Err is why the harness couldn't undo it.
type Recorded struct {
	Harness  Harness
	Settings Settings
	Err      error
}

// Setups lists the setups recorded in dir of the harnesses in hs.
func Setups(dir string, hs []Harness) ([]Recorded, error) {
	rec, err := readRecord(dir)
	if err != nil {
		return nil, err
	}
	out, _, err := recorded(rec, hs)
	return out, err
}

func recorded(rec record, hs []Harness) (out []Recorded, undo []json.RawMessage, err error) {
	for _, h := range hs {
		for _, r := range rec[h.Name()] {
			s, err := h.Settings(r.Settings)
			if err != nil {
				return nil, nil, fmt.Errorf("the record of %s: %w", h.Title(), err)
			}
			out = append(out, Recorded{Harness: h, Settings: s})
			undo = append(undo, r.Undo)
		}
	}
	return out, undo, nil
}

// Undo undoes the setups recorded in dir of the harnesses in hs, each through its harness with the
// settings it was set up with, and forgets them all, those it couldn't undo too: their files are left for
// the caller to delete.
func Undo(ctx context.Context, dir string, hs []Harness) ([]Recorded, error) {
	unlock, err := lock(dir)
	if err != nil {
		return nil, err
	}
	defer unlock()
	rec, err := readRecord(dir)
	if err != nil {
		return nil, err
	}
	out, undo, err := recorded(rec, hs)
	if err != nil {
		return nil, err
	}
	for i := range out {
		out[i].Err = out[i].Harness.Uninstall(ctx, out[i].Settings, undo[i])
	}
	// Cut short, it is tried again whole.
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if err := os.Remove(recordPath(dir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return out, err
	}
	return out, nil
}

func filesDir(dir string, h Harness, s Settings) string {
	return filepath.Join(dir, h.Name(), s.Dir())
}

// write replaces dir with h's files for version and s, so none of another version's is left.
func write(dir string, h Harness, version string, s Settings) error {
	files, err := h.Files(version, s)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	for name, content := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(path, content, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// record maps each harness set up to its setups.
type record map[string][]setup

// setup is one setup of a harness: the settings it was done with, the version of shit that last set it up
// or refreshed it, and what undoing it reverses besides installing, as the harness's Install returned it.
type setup struct {
	Version  string          `json:"version"`
	Settings json.RawMessage `json:"settings"`
	Undo     json.RawMessage `json:"undo,omitempty"`
}

func recordPath(dir string) string { return filepath.Join(dir, "setup.json") }

func readRecord(dir string) (record, error) {
	b, err := os.ReadFile(recordPath(dir))
	if errors.Is(err, os.ErrNotExist) {
		return record{}, nil
	}
	if err != nil {
		return nil, err
	}
	rec := record{}
	if err := json.Unmarshal(b, &rec); err != nil {
		return nil, fmt.Errorf("%s: %w", recordPath(dir), err)
	}
	return rec, nil
}

func writeRecord(dir string, rec record) error {
	b, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmp := recordPath(dir) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, recordPath(dir))
}

// lockWaiting, when set, is called when lock finds the lock held, before it waits for it.
var lockWaiting func()

// lock serializes setups and refreshes, which several shit processes starting at once after an upgrade
// would otherwise run together.
func lock(dir string) (unlock func(), err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		if lockWaiting != nil {
			lockWaiting()
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return func() { f.Close() }, nil
}
