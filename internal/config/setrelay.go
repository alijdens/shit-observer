package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"

	"github.com/BurntSushi/toml"
)

var (
	tableLine = regexp.MustCompile(`^\s*\[`)
	// plainTable is a [table] header with a bare name, the only kind setKey adds a key to.
	plainTable = regexp.MustCompile(`^\s*\[\s*([A-Za-z0-9_-]+)\s*\]`)
	anyKeyLine = regexp.MustCompile(`^\s*([A-Za-z0-9_-]+)[ \t]*=[ \t]*`)
	bareValue  = regexp.MustCompile(`^[A-Za-z0-9_.:+-]+`)
)

// SetRelay saves the relay key (a relay's origin or NoRelay) in the config file at path, creating the file
// when there is none, as setKey does.
func SetRelay(path, value string) error {
	if _, err := relayOrigin(value); err != nil {
		return fmt.Errorf("relay: %w", err)
	}
	return setKey(path, "", "relay", value)
}

// setKey saves key, in table or at the top level when table is empty, as value (one Literal
// takes) in the config file at path, creating the file when there is none. It edits the file's text
// instead of encoding the config again, so the file's other keys and its comments stay as the owner wrote
// them, and it fails, writing nothing, unless the result reads back as the file with only that key changed.
func setKey(path, table, key string, value any) error {
	name := key
	if table != "" {
		name = table + "." + key
	}
	literal, err := Literal(value)
	if err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	if l, ok := value.([]string); ok {
		value = append([]string{}, l...)
	}
	// A link, one a dotfiles tool manages, is written through, so the rename below replaces its target.
	if target, err := filepath.EvalSymlinks(path); err == nil {
		path = target
	}
	mode := fs.FileMode(0o600)
	var text string
	b, err := os.ReadFile(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return fmt.Errorf("config: %w", err)
	default:
		text = string(b)
		if fi, err := os.Stat(path); err == nil {
			mode = fi.Mode().Perm()
		}
	}
	want := map[string]any{}
	if _, err := toml.Decode(text, &want); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	normalise(want)
	at := want
	if table != "" {
		t, ok := want[table].(map[string]any)
		if !ok {
			t = map[string]any{}
			if _, taken := want[table]; taken {
				return fmt.Errorf("%s: %s isn't a table: edit it by hand to %s = %s", path, table, name, literal)
			}
			want[table] = t
		}
		at = t
	}
	at[key] = value
	edited := withKey(text, table, key, literal)
	got := map[string]any{}
	_, err = toml.Decode(edited, &got)
	if normalise(got); err != nil || !reflect.DeepEqual(got, want) {
		return fmt.Errorf("%s: couldn't set the %s key in it: edit it by hand to %s = %s", path, name, name, literal)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	// Renamed into place, so a daemon starting meanwhile never reads half a file.
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.toml")
	if err != nil {
		return fmt.Errorf("config: %w", err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.WriteString(edited); err != nil {
		tmp.Close()
		return fmt.Errorf("config: %w", err)
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return fmt.Errorf("config: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return fmt.Errorf("config: %w", err)
	}
	return nil
}

// fileValue is the value of key, in table or at the top level when table is empty, in the config file at
// path, with arrays of strings as []string, and whether the file has the key: a missing file has none.
func fileValue(path, table, key string) (any, bool, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("config: %w", err)
	}
	m := map[string]any{}
	if _, err := toml.Decode(string(b), &m); err != nil {
		return nil, false, fmt.Errorf("%s: %w", path, err)
	}
	normalise(m)
	if table != "" {
		t, ok := m[table].(map[string]any)
		if !ok {
			return nil, false, nil
		}
		m = t
	}
	v, ok := m[key]
	return v, ok, nil
}

// withKey is text with key set to the TOML literal value, in table or at the top level when table is
// empty: replaced where it is, else added after the table's last key (first at the top level when it has
// none), else in a new table at the end.
func withKey(text, table, key, literal string) string {
	var lines []string
	if text != "" {
		lines = strings.SplitAfter(text, "\n")
		if lines[len(lines)-1] == "" {
			lines = lines[:len(lines)-1]
		}
	}
	// "" is the top level; a header that isn't a plain [table] is a section no key is set in.
	const other = "\x00"
	section, found, last := "", table == "", -1
	for i := 0; i < len(lines); i++ {
		l := lines[i]
		if tableLine.MatchString(l) {
			section = other
			if m := plainTable.FindStringSubmatch(l); m != nil {
				section = m[1]
			}
			if section == table {
				found, last = true, i
			}
			continue
		}
		m := anyKeyLine.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		// A value may span lines (an array, a multi-line string): its lines are neither keys nor headers.
		rest := strings.Join(lines[i:], "")[len(m[0]):]
		n := valueLen(rest)
		end := i
		if n >= 0 {
			end += strings.Count(rest[:n], "\n")
		}
		if section == table && m[1] == key {
			if n < 0 {
				return text
			}
			return strings.Join(lines[:i], "") + m[0] + literal + rest[n:]
		}
		if section == table {
			last = end
		}
		i = end
	}
	line := key + " = " + literal + "\n"
	if !found {
		if len(lines) > 0 {
			if !strings.HasSuffix(lines[len(lines)-1], "\n") {
				lines[len(lines)-1] += "\n"
			}
			lines = append(lines, "\n")
		}
		return strings.Join(append(lines, "["+table+"]\n", line), "")
	}
	if last >= 0 && !strings.HasSuffix(lines[last], "\n") {
		lines[last] += "\n"
	}
	at := last + 1
	add := []string{line}
	// Set apart from the table that follows.
	if last < 0 && len(lines) > 0 && strings.TrimSpace(lines[0]) != "" {
		add = append(add, "\n")
	}
	lines = append(lines[:at], append(add, lines[at:]...)...)
	return strings.Join(lines, "")
}

// Literal is value (a bool, an int, a string or a []string) as the config file writes it, a []string as an array on
// one line.
func Literal(value any) (string, error) {
	switch v := value.(type) {
	case bool:
		return strconv.FormatBool(v), nil
	case int:
		return strconv.Itoa(v), nil
	case string:
		return fmt.Sprintf("%q", v), nil
	case []string:
		q := make([]string, len(v))
		for i, s := range v {
			q[i] = fmt.Sprintf("%q", s)
		}
		return "[" + strings.Join(q, ", ") + "]", nil
	}
	return "", fmt.Errorf("can't write a %T", value)
}

// normalise turns the arrays of strings in m, which TOML decodes as []any, into the []string setKey writes,
// and its int64s into ints.
func normalise(m map[string]any) {
	for k, v := range m {
		switch v := v.(type) {
		case map[string]any:
			normalise(v)
		case int64:
			m[k] = int(v)
		case []any:
			l, ok := make([]string, len(v)), true
			for i, e := range v {
				if l[i], ok = e.(string); !ok {
					break
				}
			}
			if ok {
				m[k] = l
			}
		}
	}
}

// valueLen is the length of the TOML value s starts with, through its closing bracket or quotes when it
// spans lines, or -1 when it isn't one it can tell the end of.
func valueLen(s string) int {
	if s == "" {
		return -1
	}
	switch s[0] {
	case '"', '\'':
		return stringLen(s)
	case '[', '{':
		depth := 0
		for i := 0; i < len(s); {
			switch s[i] {
			case '"', '\'':
				n := stringLen(s[i:])
				if n < 0 {
					return -1
				}
				i += n
				continue
			case '#':
				n := strings.IndexByte(s[i:], '\n')
				if n < 0 {
					return -1
				}
				i += n
				continue
			case '[', '{':
				depth++
			case ']', '}':
				if depth--; depth == 0 {
					return i + 1
				}
			}
			i++
		}
		return -1
	}
	if v := bareValue.FindString(s); v != "" {
		return len(v)
	}
	return -1
}

// stringLen is the length of the TOML string s starts with, of any of its four kinds, or -1 when it doesn't
// end.
func stringLen(s string) int {
	q := s[0]
	if multi := strings.Repeat(string(q), 3); strings.HasPrefix(s, multi) {
		for i := 3; ; {
			n := strings.Index(s[i:], multi)
			if n < 0 {
				return -1
			}
			i += n
			if q == '"' && escaped(s[:i]) {
				i++
				continue
			}
			// Up to two more quotes are the string's own.
			i += 3
			for k := 0; k < 2 && i < len(s) && s[i] == q; k++ {
				i++
			}
			return i
		}
	}
	for i := 1; i < len(s); i++ {
		switch {
		case s[i] == '\n':
			return -1
		case s[i] == q:
			return i + 1
		case s[i] == '\\' && q == '"':
			i++
		}
	}
	return -1
}

// escaped is whether s ends in an odd number of backslashes, which escape what follows it.
func escaped(s string) bool {
	n := len(s) - len(strings.TrimRight(s, `\`))
	return n%2 == 1
}
