// Package keptapps is the archives of the apps the relay keeps serving for replaced lines: each the app of the
// last release of its line, committed in the repo, served for a while after a newer line's first release, and
// only a few at once.
package keptapps

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing/fstest"
	"time"

	"github.com/alijdens/shit-observer/internal/webserver"
)

const (
	// Slots is how many kept apps the repo holds at most.
	Slots = 3
	// For is how long the relay serves a kept app after its line was replaced.
	For = 30 * 24 * time.Hour
)

// An archive is named after its tag, such as v1.4.2.tar.gz, and holds its record and its release's notices, which are
// those of the libraries in it: they can be at other versions than the tree's, or ones the tree no longer has.
const (
	ext         = ".tar.gz"
	recordName  = "kept.json"
	noticesName = "THIRD_PARTY_NOTICES.txt"
	readmeName  = "README.md"
)

// Release tags as release/releases.sh lists them.
var releaseTag = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

// Archive is a kept app.
type Archive struct {
	// Name is its file's name.
	Name string
	// Tag is the release it was built from, the last of its line.
	Tag  string
	Line uint32
	// App is the line's app, its files at its root, as its line's path serves them.
	App fs.FS
}

type record struct {
	Tag  string `json:"tag"`
	Line uint32 `json:"line"`
}

// linePrefix is where line's files are in a build and in an archive, such as v/4/.
func linePrefix(line uint32) string {
	return strings.TrimPrefix(webserver.LinePath(line), "/") + "/"
}

// Write writes to w the archive of the release tag, from dist, its build of the app: its line's files, under
// v/<line>/ as built, its record, and notices, the release's THIRD_PARTY_NOTICES.txt. The root's files stay out: the
// latest build's serve every line. It returns the line.
func Write(w io.Writer, dist fs.FS, notices []byte, tag string) (uint32, error) {
	if !releaseTag.MatchString(tag) {
		return 0, fmt.Errorf("%q isn't a release tag", tag)
	}
	if len(bytes.TrimSpace(notices)) == 0 {
		return 0, fmt.Errorf("%s's notices are empty", tag)
	}
	entries, err := fs.ReadDir(dist, "v")
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return 0, err
	}
	var lines []uint32
	for _, e := range entries {
		n, err := strconv.ParseUint(e.Name(), 10, 32)
		if e.IsDir() && err == nil && n > 0 && linePrefix(uint32(n)) == "v/"+e.Name()+"/" {
			lines = append(lines, uint32(n))
		}
	}
	if len(lines) != 1 || len(entries) != 1 {
		return 0, fmt.Errorf("%s's build holds no single line's app under v/<line>/: a release from before each line had a path of its own can't be kept", tag)
	}
	line := lines[0]
	b, err := json.Marshal(record{Tag: tag, Line: line})
	if err != nil {
		return 0, err
	}
	// No time or owner in the archive, so the same build always makes the same bytes.
	zw, err := gzip.NewWriterLevel(w, gzip.BestCompression)
	if err != nil {
		return 0, err
	}
	tw := tar.NewWriter(zw)
	add := func(name string, data []byte) error {
		h := &tar.Header{Typeflag: tar.TypeReg, Name: name, Size: int64(len(data)), Mode: 0o644, ModTime: time.Unix(0, 0)}
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}
	if err := add(recordName, b); err != nil {
		return 0, err
	}
	if err := add(noticesName, notices); err != nil {
		return 0, err
	}
	err = fs.WalkDir(dist, strings.TrimSuffix(linePrefix(line), "/"), func(p string, d fs.DirEntry, err error) error {
		switch {
		case err != nil:
			return err
		case d.IsDir():
			return nil
		case !d.Type().IsRegular():
			return fmt.Errorf("%s isn't a regular file", p)
		}
		data, err := fs.ReadFile(dist, p)
		if err != nil {
			return err
		}
		return add(p, data)
	})
	if err != nil {
		return 0, err
	}
	if err := tw.Close(); err != nil {
		return 0, err
	}
	return line, zw.Close()
}

// Read reads the archive named name from its bytes.
func Read(name string, b []byte) (*Archive, error) {
	a, err := read(name, b)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return a, nil
}

func read(name string, b []byte) (*Archive, error) {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(zr)
	var rec *record
	files := map[string][]byte{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch h.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg:
		default:
			return nil, fmt.Errorf("%s isn't a regular file", h.Name)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			return nil, err
		}
		if h.Name == recordName {
			if rec != nil {
				return nil, fmt.Errorf("it holds %s twice", recordName)
			}
			rec = &record{}
			d := json.NewDecoder(bytes.NewReader(data))
			d.DisallowUnknownFields()
			if err := d.Decode(rec); err != nil {
				return nil, fmt.Errorf("%s: %w", recordName, err)
			}
			continue
		}
		if _, ok := files[h.Name]; ok {
			return nil, fmt.Errorf("it holds %s twice", h.Name)
		}
		files[h.Name] = data
	}
	if err := zr.Close(); err != nil {
		return nil, err
	}
	switch {
	case rec == nil:
		return nil, fmt.Errorf("it holds no %s naming its tag and line", recordName)
	case !releaseTag.MatchString(rec.Tag):
		return nil, fmt.Errorf("its tag %q isn't a release tag", rec.Tag)
	case rec.Tag+ext != name:
		return nil, fmt.Errorf("it holds the app of %s, so it is named %s", rec.Tag, rec.Tag+ext)
	case rec.Line == 0:
		return nil, errors.New("it names no line")
	case len(bytes.TrimSpace(files[noticesName])) == 0:
		return nil, fmt.Errorf("it holds no %s of the libraries in its app", noticesName)
	}
	delete(files, noticesName)
	app := unpacked{}
	prefix := linePrefix(rec.Line)
	for n, data := range files {
		rest, ok := strings.CutPrefix(n, prefix)
		if !ok || !fs.ValidPath(rest) || rest == "." {
			return nil, fmt.Errorf("%s is outside its line's path, %s", n, prefix)
		}
		app[rest] = &fstest.MapFile{Data: data, Mode: 0o444}
	}
	if _, ok := app["index.html"]; !ok {
		return nil, fmt.Errorf("it holds no %sindex.html", prefix)
	}
	return &Archive{Name: name, Tag: rec.Tag, Line: rec.Line, App: app}, nil
}

// unpacked is an archive's app, held in memory, whose ReadFile hands out a file's bytes themselves rather than a
// copy: the server holds what it reads for as long as it runs, so a copy would hold the app twice.
type unpacked fstest.MapFS

func (f unpacked) Open(name string) (fs.File, error) {
	return fstest.MapFS(f).Open(name)
}

func (f unpacked) ReadFile(name string) ([]byte, error) {
	if file, ok := f[name]; ok && fs.ValidPath(name) {
		return file.Data, nil
	}
	return fstest.MapFS(f).ReadFile(name)
}

// ReadDir reads the archives in dir, the repo's directory for them, where a README.md may sit beside them, and
// checks them as a set for a tree of line latest: at most Slots, one for each line, and each of an older line
// than latest. It reads no date, so an unchanged tree reads the same whenever it is read. The archives come
// oldest line first.
func ReadDir(dir fs.FS, latest uint32) ([]*Archive, error) {
	archives, err := readAll(dir)
	if err != nil {
		return nil, err
	}
	var errs []error
	if len(archives) > Slots {
		errs = append(errs, fmt.Errorf("%d kept apps, more than the %d the relay keeps: delete the archives of the oldest lines", len(archives), Slots))
	}
	for i, a := range archives {
		if i > 0 && archives[i-1].Line == a.Line {
			errs = append(errs, fmt.Errorf("%s and %s both hold the app of line %d: keep the last release's", archives[i-1].Name, a.Name, a.Line))
		}
		if a.Line >= latest {
			errs = append(errs, fmt.Errorf("%s holds the app of line %d, which the tree's line, %d, doesn't replace", a.Name, a.Line, latest))
		}
	}
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return archives, nil
}

// readAll reads every archive in dir, oldest line first.
func readAll(dir fs.FS) ([]*Archive, error) {
	entries, err := fs.ReadDir(dir, ".")
	if err != nil {
		return nil, err
	}
	var archives []*Archive
	var errs []error
	for _, e := range entries {
		name := e.Name()
		if name == readmeName {
			continue
		}
		if !strings.HasSuffix(name, ext) || !e.Type().IsRegular() {
			errs = append(errs, fmt.Errorf("%s isn't a kept app's archive, <tag>%s", name, ext))
			continue
		}
		b, err := fs.ReadFile(dir, name)
		if err == nil {
			var a *Archive
			if a, err = Read(name, b); err == nil {
				archives = append(archives, a)
			}
		}
		errs = append(errs, err)
	}
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	slices.SortStableFunc(archives, func(a, b *Archive) int { return cmp.Compare(a.Line, b.Line) })
	return archives, nil
}

// Replaced is when each replaced line was replaced, the time the first release of a newer line was tagged, as
// <line>:<unix time> pairs joined by commas. The Makefile stamps the relay's build with it from the release
// tags (release/replaced.sh), as it stamps its version. A build with no release tags to read has none.
var Replaced string

// ParseReplaced reads Replaced.
func ParseReplaced(s string) (map[uint32]time.Time, error) {
	replaced := map[uint32]time.Time{}
	if s == "" {
		return replaced, nil
	}
	for _, pair := range strings.Split(s, ",") {
		l, t, _ := strings.Cut(pair, ":")
		line, err := strconv.ParseUint(l, 10, 32)
		if err != nil || line == 0 {
			return nil, fmt.Errorf("replaced lines %q: %q isn't a line", s, l)
		}
		unix, err := strconv.ParseInt(t, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("replaced lines %q: %q isn't a unix time", s, t)
		}
		if _, ok := replaced[uint32(line)]; ok {
			return nil, fmt.Errorf("replaced lines %q: line %d is there twice", s, line)
		}
		replaced[uint32(line)] = time.Unix(unix, 0)
	}
	return replaced, nil
}

// Until is when line's kept app stops being served: For after its line was replaced, or the zero time, never,
// while replaced doesn't say it was.
func Until(replaced map[uint32]time.Time, line uint32) time.Time {
	t, ok := replaced[line]
	if !ok {
		return time.Time{}
	}
	return t.Add(For)
}

// Prune deletes from dir the archives whose time is over at now, then those of the oldest lines while more
// than Slots are left, and returns the names it deleted.
func Prune(dir string, replaced map[uint32]time.Time, now time.Time) ([]string, error) {
	archives, err := readAll(os.DirFS(dir))
	if err != nil {
		return nil, err
	}
	var deleted []string
	left := len(archives)
	for _, a := range archives {
		until := Until(replaced, a.Line)
		if left <= Slots && (until.IsZero() || now.Before(until)) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, a.Name)); err != nil {
			return deleted, err
		}
		deleted = append(deleted, a.Name)
		left--
	}
	return deleted, nil
}

// Pack writes the archive of the release tag from dist, its build of the app, and notices into dir, and returns its
// path.
func Pack(dir string, dist fs.FS, notices []byte, tag string) (string, error) {
	f, err := os.CreateTemp(dir, ".kept-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(f.Name())
	if _, err := Write(f, dist, notices, tag); err != nil {
		f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	if err := os.Chmod(f.Name(), 0o644); err != nil {
		return "", err
	}
	p := filepath.Join(dir, tag+ext)
	return p, os.Rename(f.Name(), p)
}
