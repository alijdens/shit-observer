package config

import (
	"errors"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

// setting declares a key of the config file. Reading the file, the defaults, what changes while the daemon
// runs and the help all come from its entry in settings, so adding a setting is adding its entry and the
// field of Config it sets.
type setting struct {
	// table is empty for a key at the top level.
	table, key string
	kind       kind
	// by is who changes the setting besides the owner editing the file.
	by changedBy
	// about says what the setting changes, for `shit help config`, in lines that fit a terminal.
	about string
	// example is a change to copy, for help. A setting only the file changes always has one, as the lines to
	// write; another has one where about alone doesn't show how to use it.
	example settingExample
	// def is the value without the key in the config file, as the file would write it. It fails where the
	// default depends on the machine and can't be told.
	def func() (any, error)
	// field points at the field of a Config the setting sets, of kind's Go type.
	field func(*Config) any
	// given, when not nil, is the field of a Config that tells whether the file has the key.
	given func(*Config) *bool
	// check, when not nil, turns a value of the setting's kind into what field holds, resolving a relative
	// path against dir, or says why the setting can't take it.
	check func(v any, dir string) (any, error)
	// trimmed is a text whose surrounding spaces aren't part of it, nor saved.
	trimmed bool
}

// tidy is v, a value of the setting's kind, as the setting keeps it.
func (s setting) tidy(v any) any {
	if t, ok := v.(string); ok && s.trimmed {
		return strings.TrimSpace(t)
	}
	return v
}

// settingExample is a value to set a setting to, and what that does.
type settingExample struct {
	value any
	does  string
}

// changedBy is who changes a setting, and so when a change counts. Its zero value is the narrowest, so an
// entry that doesn't say is open to nobody but the owner editing the file.
type changedBy int

const (
	// byFile is a setting changed only in the config file, which counts from the daemon's next start.
	byFile changedBy = iota
	// byTerminal is a setting the owner also changes from the terminal (`shit config set`, the daemon's local
	// API), which counts at once, and a paired browser neither reads nor changes.
	byTerminal
	// byBrowser is a setting a paired browser reads and changes too. It changes how reviews behave for the
	// owner, never where the daemon keeps data, what it connects to or who can pair.
	byBrowser
)

// settings are the config file's keys, every one of them, in the order they are checked and explained.
var settings = []setting{
	{
		key: "data_dir", kind: stringKind,
		about: "The directory the daemon keeps everything it writes in: your reviews, its keys and the paired browsers.\n" +
			"It may start with ~/, and a relative path starts from the config file's directory. Changing it moves\n" +
			"nothing: the daemon starts afresh in the new one, and what the old one holds stays there. A daemon run\n" +
			"with --config needs one of its own.",
		example: settingExample{"~/shit-data", "keep the daemon's data in ~/shit-data"},
		def:     func() (any, error) { return DefaultDataDir() },
		field:   func(c *Config) any { return &c.DataDir },
		check:   func(v any, dir string) (any, error) { return resolve(v.(string), dir) },
	},
	{
		key: "port", kind: intKind,
		about: "The port on this machine that the daemon serves the review page on, 0 to 65535, with 0 for any free one.\n" +
			"With a relay it isn't used.",
		example: settingExample{7332, "serve the review page at http://127.0.0.1:7332"},
		def:     func() (any, error) { return DefaultPort, nil },
		field:   func(c *Config) any { return &c.Port },
		check:   checkPort,
	},
	{
		key: "relay", kind: stringKind,
		about: "How browsers reach the daemon: \"none\" for a browser on this machine only, or the address of a relay,\n" +
			"http(s)://host[:port], which opens reviews from any device. " + HostedRelay + " is the hosted\n" +
			"one. `shit setup --relay hosted|none <harness>` saves this setting too.",
		example: settingExample{HostedRelay, "open reviews from any device, through the hosted relay"},
		def:     constant(NoRelay),
		field:   func(c *Config) any { return &c.Relay },
		given:   func(c *Config) *bool { return &c.RelaySet },
		check:   func(v any, _ string) (any, error) { return relayOrigin(v.(string)) },
	},
	{
		table: "update", key: "check", kind: boolKind,
		about: "Whether the daemon asks for a newer shit once a day (true), or never does (false). Without it,\n" +
			"`shit update --check` still asks when you run it.",
		example: settingExample{false, "stop the daily check for a newer shit"},
		def:     constant(true),
		field:   func(c *Config) any { return &c.Update.Check },
	},
	{
		table: "edits", key: "agent_merges_conflicts", kind: boolKind, by: byBrowser,
		about: "Who settles an edit you save in the browser that conflicts with what changed in the doc since:\n" +
			"the agent, in a thread (true), or you, by hand (false).",
		example: settingExample{false, "settle edit conflicts by hand instead of sending them to the agent"},
		def:     constant(true),
		field:   func(c *Config) any { return &c.Edits.AgentMergesConflicts },
	},
	{
		table: "owner", key: "name", kind: stringKind, by: byBrowser, trimmed: true,
		about: "Your name, as the people you share a review with see it. It's used only in the reviews you share.\n" +
			"At most 60 characters; \"\" is no name.",
		example: settingExample{"Sam Lee", "have the people you share a review with see you as Sam Lee"},
		def:     constant(""),
		field:   func(c *Config) any { return &c.Owner.Name },
		check:   checkPersonName,
	},
	// It widens who gets into a review, so no browser changes it.
	{
		table: "sharing", key: "approve_guests", kind: boolKind, by: byTerminal,
		about: "Whether you're asked, in the review page, about each person who opens the link of a review you share\n" +
			"(true), or whoever has the link gets in at once, to that review alone (false). It's on because links get\n" +
			"forwarded. Turning it off answers nobody who already waits, and turning it on puts nobody out.",
		example: settingExample{false, "let in whoever has a review's link, without asking you"},
		def:     constant(true),
		field:   func(c *Config) any { return &c.Guests.Approve },
	},
	// It widens whose words reach the agent, so no browser changes it.
	{
		table: "sharing", key: "send_guest_comments", kind: boolKind, by: byTerminal,
		about: "Whether what the guests of a review you share write goes to the agent as it arrives (true), or waits\n" +
			"until you send it from the review page (false). It's off because anyone with a review's link could then\n" +
			"steer the agent, with nobody checking first what they wrote. Turning it on sends nothing that waits.",
		example: settingExample{true, "send guests' comments to the agent as they arrive, unchecked"},
		def:     constant(false),
		field:   func(c *Config) any { return &c.Guests.SendComments },
	},
	// Nothing sent through a review changes which files open.
	{
		table: "files", key: "open", kind: listKind, by: byTerminal,
		about: "The files of the project, and of the folders in files.allow, that a review opens without asking you:\n" +
			"those whose name matches one of these patterns, unless files.ask matches too. The others ask, except\n" +
			"a file listed in files.allow. files.open_outside applies this to files anywhere else too. A pattern\n" +
			"matches a name, never a path: \"*.md\", not \"docs/*.md\".",
		example: settingExample{[]string{"*.md", "*.png", "*.jpg", "*.svg"}, "open only docs and images, and ask before code or anything else"},
		def:     constant([]string{"*"}),
		field:   func(c *Config) any { return &c.Files.Open },
		check:   checkPatterns,
	},
	{
		table: "files", key: "ask", kind: listKind, by: byTerminal,
		about: "The files that ask you before they open, even when files.open matches them: those whose name, or the\n" +
			"name of a folder they are in, matches one of these patterns. A pattern matches a name, never a path:\n" +
			"\".*\" covers .env and everything in .claude. Inside the project, only the folders below it count.",
		example: settingExample{[]string{".*"}, "ask only for dot files and folders, not AGENTS.md and the like"},
		def:     constant([]string{"AGENTS.md", "CLAUDE.md", "GEMINI.md", ".*"}),
		field:   func(c *Config) any { return &c.Files.Ask },
		check:   checkPatterns,
	},
	{
		table: "files", key: "open_outside", kind: boolKind, by: byTerminal,
		about: "Whether files outside both the project (the agent's working directory) and the folders in files.allow\n" +
			"open by files.open and files.ask too (true), or ask (false). The agent can share a doc from there only\n" +
			"when it opens without asking.",
		example: settingExample{true, "open files outside the project too, under the same rules"},
		def:     constant(false),
		field:   func(c *Config) any { return &c.Files.OpenOutside },
	},
	{
		table: "files", key: "allow", kind: listKind, by: byTerminal,
		about: "The files and folders you always allow, as full paths, which may start with ~/.\n" +
			"A file listed always opens, even when files.ask matches it. A folder listed is treated like the\n" +
			"project: files.open and files.ask decide in it. The agent can share the docs this opens too.",
		example: settingExample{[]string{"~/other"}, "open the files of the project in ~/other too, under the same rules"},
		def:     constant([]string{}),
		field:   func(c *Config) any { return &c.Files.Allow },
		check:   checkAllow,
	},
}

func constant(v any) func() (any, error) { return func() (any, error) { return v, nil } }

func (s setting) name() string {
	if s.table == "" {
		return s.key
	}
	return s.table + "." + s.key
}

// get is the setting's value in c.
func (s setting) get(c Config) any { return reflect.ValueOf(s.field(&c)).Elem().Interface() }

// set sets the setting in c to v, a value of its kind, with a relative path resolved against dir. Its error
// names the setting.
func (s setting) set(c *Config, v any, dir string) error {
	if s.check != nil {
		var err error
		if v, err = s.check(v, dir); err != nil {
			return &ValueRefused{Setting: s.name(), Err: err}
		}
	}
	if l, ok := v.([]string); ok {
		v = slices.Clone(l)
	}
	reflect.ValueOf(s.field(c)).Elem().Set(reflect.ValueOf(v))
	return nil
}

// setDefault sets the setting in c to its default.
func (s setting) setDefault(c *Config) error {
	v, err := s.def()
	if err != nil {
		return err
	}
	return s.set(c, v, "")
}

// kind is the type of a setting's value.
type kind int

const (
	boolKind kind = iota
	intKind
	stringKind
	// listKind is a list of strings, a []string.
	listKind
)

func (k kind) goType() reflect.Type {
	switch k {
	case boolKind:
		return reflect.TypeFor[bool]()
	case intKind:
		return reflect.TypeFor[int]()
	case stringKind:
		return reflect.TypeFor[string]()
	}
	return reflect.TypeFor[[]string]()
}

func (k kind) holds(v any) bool { return reflect.TypeOf(v) == k.goType() }

// takes says what values of the kind look like, as the config file writes them.
func (k kind) takes() string {
	switch k {
	case boolKind:
		return "true or false"
	case intKind:
		return "a whole number"
	case stringKind:
		return `a quoted string, such as "x"`
	}
	return `a list of quoted strings, such as ["a", "b"]`
}

// file is a config file decoded into the type fileType makes.
type file struct{ v reflect.Value }

func newFile() file { return file{reflect.New(fileType())} }

// fileType is the config file's shape: a struct with a field for each top-level key and each table, a struct
// of its own keys. A key's field is a pointer, nil when the file leaves the key out. Decoding into a struct,
// and not a map, is what makes a wrong type an error naming the key and its line.
func fileType() reflect.Type {
	field := func(key string, t reflect.Type) reflect.StructField {
		return reflect.StructField{Name: goName(key), Type: t, Tag: reflect.StructTag(fmt.Sprintf("toml:%q", key))}
	}
	var tables []string
	keys := map[string][]reflect.StructField{}
	for _, s := range settings {
		if s.table != "" && !slices.Contains(tables, s.table) {
			tables = append(tables, s.table)
		}
		keys[s.table] = append(keys[s.table], field(s.key, reflect.PointerTo(s.kind.goType())))
	}
	top := keys[""]
	for _, t := range tables {
		top = append(top, field(t, reflect.StructOf(keys[t])))
	}
	return reflect.StructOf(top)
}

// goName is a key's or a table's name as a field a decoder can set: AgentMergesConflicts for
// agent_merges_conflicts.
func goName(key string) string {
	var b strings.Builder
	for _, w := range strings.Split(key, "_") {
		b.WriteString(strings.ToUpper(w[:1]) + w[1:])
	}
	return b.String()
}

// value is the value the file gives s, and whether it has the key.
func (f file) value(s setting) (any, bool) {
	v := f.v.Elem()
	if s.table != "" {
		v = v.FieldByName(goName(s.table))
	}
	v = v.FieldByName(goName(s.key))
	if v.IsNil() {
		return nil, false
	}
	return v.Elem().Interface(), true
}

func checkPort(v any, _ string) (any, error) {
	if p := v.(int); p < 0 || p > 65535 {
		return nil, fmt.Errorf("%d is not a port number (0 to 65535)", p)
	}
	return v, nil
}

// checkPatterns takes globs that match names, so none may contain a /.
func checkPatterns(v any, _ string) (any, error) {
	for _, g := range v.([]string) {
		if strings.Contains(g, "/") {
			return nil, fmt.Errorf("%q contains a /, and patterns match names, not paths", g)
		}
		if _, err := path.Match(g, ""); err != nil {
			return nil, fmt.Errorf("%q is not a valid pattern", g)
		}
	}
	return v, nil
}

// checkAllow takes full paths, and expands ~/. Whether each is a file or a folder is up to the file system
// when a file is decided, not now.
func checkAllow(v any, _ string) (any, error) {
	paths := v.([]string)
	out := make([]string, len(paths))
	for i, p := range paths {
		if !strings.HasPrefix(p, "~/") && !filepath.IsAbs(p) {
			return nil, fmt.Errorf("%q is not a full path, starting with / or ~/", p)
		}
		var err error
		if out[i], err = resolve(p, ""); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// relayOrigin is the origin a relay value names, or empty for NoRelay. Links are made by appending paths
// to it, so it is http(s)://host[:port] and nothing else.
func relayOrigin(v string) (string, error) {
	if v == NoRelay {
		return "", nil
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") ||
		u.Scheme+"://"+u.Host != v {
		return "", fmt.Errorf("%q is not %q or a relay's origin, http(s)://host[:port] with no path, query or credentials", v, NoRelay)
	}
	return v, nil
}

var (
	// ErrUnknownSetting is the error for a name that isn't a setting of the kind asked for.
	ErrUnknownSetting = errors.New("no such setting")
	// ErrFileSetting is the error for changing a setting that only the config file changes.
	ErrFileSetting = errors.New("changed only in the config file")
	// ErrWrongSettingType is the error for a value of another type than the setting's.
	ErrWrongSettingType = errors.New("a value of another type than the setting's")
)

// ValueRefused is the error for a value of the setting's type that the setting can't take; Err says why.
type ValueRefused struct {
	Setting string
	Err     error
}

func (e *ValueRefused) Error() string { return e.Setting + ": " + e.Err.Error() }
func (e *ValueRefused) Unwrap() error { return e.Err }

// FilePlacement says where in the config file the lines of a SettingHelp go, since a key's place in the file
// decides its table.
const FilePlacement = "A line with no [table] above it goes before the file's first [table], and each [table] appears once."

// wrongType is ErrWrongSettingType saying what values s takes.
func wrongType(s setting) error {
	return fmt.Errorf("%w: %s takes %s", ErrWrongSettingType, s.name(), s.kind.takes())
}

// browserSetting is the setting name, which has to be one a paired browser may change.
func browserSetting(name string) (setting, error) {
	s, ok := find(name)
	if !ok || s.by != byBrowser {
		return setting{}, fmt.Errorf("%w a browser may change: %.100q", ErrUnknownSetting, name)
	}
	return s, nil
}

// terminalSetting is the setting name, which has to be one the terminal may change, a browser's included.
func terminalSetting(name string) (setting, error) {
	s, ok := find(name)
	if !ok {
		return setting{}, fmt.Errorf("%w: %.100q", ErrUnknownSetting, name)
	}
	if s.by == byFile {
		return setting{}, fmt.Errorf("%s is %w, and used from the daemon's next start. Write it there, such as:\n\n%s\n\n%s\n`shit config` prints where the file is",
			name, ErrFileSetting, s.lines(), FilePlacement)
	}
	return s, nil
}

func find(name string) (setting, bool) {
	i := slices.IndexFunc(settings, func(s setting) bool { return s.name() == name })
	if i < 0 {
		return setting{}, false
	}
	return settings[i], true
}

// lines are the config file's lines that set the setting to its example.
func (s setting) lines() string {
	// Every kind of value a setting holds has a literal.
	v, _ := Literal(s.example.value)
	line := s.key + " = " + v
	if s.table == "" {
		return line
	}
	return "[" + s.table + "]\n" + line
}

// BrowserSettingNames are the names of the settings a browser may change, for help.
func BrowserSettingNames() []string { return names(byBrowser) }

// TerminalSettingNames are the names of the settings the terminal changes and a paired browser doesn't, for
// help.
func TerminalSettingNames() []string { return names(byTerminal) }

func names(by changedBy) []string {
	var out []string
	for _, s := range settings {
		if s.by == by {
			out = append(out, s.name())
		}
	}
	return out
}

// SettingHelp is what help says of a setting, from its declaration.
type SettingHelp struct {
	Name string
	// About says what the setting changes, in one or more lines.
	About string
	// Takes says what its values look like, and Default is its value without a config file, both as the
	// config file writes them. Default is empty when this machine has none, which only a user without a home
	// directory sees.
	Takes, Default string
	// Example is a value to set it to, as the config file writes it, ExampleLines the file's lines that do,
	// and ExampleDoes what that does. They are empty for a setting without an example.
	Example, ExampleLines, ExampleDoes string
	// ExampleArg is Example as `shit config set` takes it, before quoting it for the shell.
	ExampleArg string
}

// BrowserSettingsHelp is the help of the settings a paired browser may change, and the terminal too.
func BrowserSettingsHelp() []SettingHelp { return settingsHelp(byBrowser) }

// TerminalSettingsHelp is the help of the settings the terminal changes and a paired browser doesn't.
func TerminalSettingsHelp() []SettingHelp { return settingsHelp(byTerminal) }

// FileSettingsHelp is the help of the settings only the config file changes.
func FileSettingsHelp() []SettingHelp { return settingsHelp(byFile) }

func settingsHelp(by changedBy) []SettingHelp {
	var out []SettingHelp
	for _, s := range settings {
		if s.by != by {
			continue
		}
		h := SettingHelp{Name: s.name(), About: s.about, Takes: s.kind.takes()}
		if s.kind == stringKind && s.by != byFile {
			h.Takes = "text"
		}
		if def, err := s.def(); err == nil {
			h.Default, _ = Literal(def)
		}
		if s.example.value != nil {
			h.Example, _ = Literal(s.example.value)
			h.ExampleLines, h.ExampleDoes = s.lines(), s.example.does
			h.ExampleArg = h.Example
			if text, ok := s.example.value.(string); ok {
				h.ExampleArg = text
			}
		}
		out = append(out, h)
	}
	return out
}
