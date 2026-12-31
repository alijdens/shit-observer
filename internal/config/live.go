package config

import (
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"sync"

	"github.com/BurntSushi/toml"
)

// Setting is a browser setting and its value: a bool or a string.
type Setting struct {
	// Name is its config key, such as "edits.agent_merges_conflicts".
	Name  string
	Value any
}

// Live is the config a daemon runs with, whose browser settings change while it runs. Its methods are
// safe for concurrent use, and it writes the config file one change at a time.
type Live struct {
	mu  sync.Mutex
	cfg Config
	// onChange are called with the name of each setting whose running value changed.
	onChange []func(name string)
}

// NewLive is a daemon's config, starting as c.
func NewLive(c Config) *Live {
	return &Live{cfg: c}
}

// Config is the config as it is now.
func (l *Live) Config() Config {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cfg
}

// OnChange has fn called with a setting's name each time its running value changes, whoever changed it. fn
// reads the value itself, so of two changes close together it may see the later one twice, never an older
// one last. It runs in the request that made the change, once other requests can read and change settings.
func (l *Live) OnChange(fn func(name string)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.onChange = append(l.onChange, fn)
}

// change runs fn, which may change the running value of s, with l.mu held, then tells the OnChange functions
// if it did.
func (l *Live) change(s setting, fn func() error) error {
	l.mu.Lock()
	was := s.get(l.cfg)
	err := fn()
	changed := !reflect.DeepEqual(was, s.get(l.cfg))
	fns := slices.Clone(l.onChange)
	l.mu.Unlock()
	if changed {
		for _, fn := range fns {
			fn(s.name())
		}
	}
	return err
}

// Path is the file the config was read from or, when none was, where the default daemon looks for one,
// which is where a change is written.
func (l *Live) Path() (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.path()
}

func (l *Live) path() (string, error) {
	if l.cfg.File != "" {
		return l.cfg.File, nil
	}
	return DefaultPath()
}

// SetRelay saves the relay key in the config file, as the package's SetRelay does, and returns the file.
// The running daemon keeps its transport: the next start uses the key.
func (l *Live) SetRelay(value string) (string, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	path, err := l.path()
	if err != nil {
		return "", err
	}
	return path, SetRelay(path, value)
}

// BrowserSettings are the settings a browser may change, with their values now.
func (l *Live) BrowserSettings() []Setting {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []Setting
	for _, s := range settings {
		if s.by == byBrowser {
			out = append(out, Setting{Name: s.name(), Value: s.get(l.cfg)})
		}
	}
	return out
}

// SetBrowserSetting saves the browser setting name as value in the config file, keeping everything else
// in it, and applies it at once. A name that isn't a browser setting, a terminal setting's included, is
// ErrUnknownSetting, a value of another type ErrWrongSettingType, and one the setting can't take a
// *ValueRefused; each writes nothing.
func (l *Live) SetBrowserSetting(name string, value any) error {
	s, err := browserSetting(name)
	if err != nil {
		return err
	}
	return l.set(s, value)
}

// SetSetting is SetBrowserSetting for the terminal, which changes its own settings and the browser's. A
// setting that only the file changes is ErrFileSetting, whose message says what to write in it.
func (l *Live) SetSetting(name string, value any) error {
	s, err := terminalSetting(name)
	if err != nil {
		return err
	}
	return l.set(s, value)
}

func (l *Live) set(s setting, value any) error {
	if !s.kind.holds(value) {
		return wrongType(s)
	}
	return l.change(s, func() error { return l.save(s, s.tidy(value)) })
}

// AddToList adds value to the list setting name unless it holds it already, and RemoveFromList removes it
// if it does. Either starts from the list in the config file as it is now, so the owner's hand edits of it
// stay, or from the setting's default when the file has none, saves the result as
// SetSetting does, and writes nothing when the list stays as it was. The daemon runs with the result
// either way. A name SetSetting doesn't take is its error, and one that isn't a list ErrWrongSettingType.
func (l *Live) AddToList(name, value string) error {
	return l.changeList(name, func(list []string) []string {
		if slices.Contains(list, value) {
			return nil
		}
		return append(slices.Clone(list), value)
	})
}

// RemoveFromList is AddToList's opposite.
func (l *Live) RemoveFromList(name, value string) error {
	return l.changeList(name, func(list []string) []string {
		if !slices.Contains(list, value) {
			return nil
		}
		return slices.DeleteFunc(slices.Clone(list), func(v string) bool { return v == value })
	})
}

// changeList saves the list setting name as change makes it, or nothing when change returns nil.
func (l *Live) changeList(name string, change func([]string) []string) error {
	s, err := terminalSetting(name)
	if err != nil {
		return err
	}
	if s.kind != listKind {
		return wrongType(s)
	}
	return l.change(s, func() error { return l.saveList(s, change) })
}

// saveList is changeList for the list setting s, with l.mu held.
func (l *Live) saveList(s setting, change func([]string) []string) error {
	path, err := l.path()
	if err != nil {
		return err
	}
	// Without the key, the list is its default, as the daemon's next start reads it, and not the running
	// list, which may hold values the owner removed with the key.
	def, err := s.def()
	if err != nil {
		return err
	}
	from := def.([]string)
	v, ok, err := fileValue(path, s.table, s.key)
	if err != nil {
		return err
	}
	if ok {
		if from, ok = v.([]string); !ok {
			return fmt.Errorf("%s: %s isn't a list of strings: edit it by hand", path, s.name())
		}
	}
	list := change(from)
	if list == nil {
		next := l.cfg
		if err := s.set(&next, from, filepath.Dir(path)); err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		if ok {
			next.File = path
		}
		l.cfg = next
		return nil
	}
	return l.save(s, list)
}

// save writes s as value in the config file and applies it, or does neither when s can't take value. l.mu
// is held.
func (l *Live) save(s setting, value any) error {
	path, err := l.path()
	if err != nil {
		return err
	}
	next := l.cfg
	if err := s.set(&next, value, filepath.Dir(path)); err != nil {
		return err
	}
	if err := setKey(path, s.table, s.key, value); err != nil {
		return err
	}
	// The value it runs with now comes from the file, which may have been created for it.
	next.File = path
	l.cfg = next
	return nil
}

// ParseSetting is the value text, as it would be written in the config file, gives the setting name, one
// SetSetting takes, as SetSetting saves it. A text setting takes any text, without quotes too, since a shell
// takes them away. A name SetSetting doesn't take is its error, and a text of another type ErrWrongSettingType.
func ParseSetting(name, text string) (any, error) {
	s, err := terminalSetting(name)
	if err != nil {
		return nil, err
	}
	v := map[string]any{}
	_, err = toml.Decode("v = "+text, &v)
	normalise(v)
	switch {
	case err == nil && len(v) == 1 && s.kind.holds(v["v"]):
		return s.tidy(v["v"]), nil
	case s.kind == stringKind:
		return s.tidy(text), nil
	}
	return nil, wrongType(s)
}
