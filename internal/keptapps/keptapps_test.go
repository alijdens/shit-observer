package keptapps

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

var notices = []byte("The libraries in the app.\n")

// build is a build of the app of line, its root's files beside it.
func build(line string) fstest.MapFS {
	return fstest.MapFS{
		"v/" + line + "/index.html":        {Data: []byte("<!doctype html><title>app " + line + "</title>")},
		"v/" + line + "/assets/index-1.js": {Data: []byte("console.log(1)")},
		"manifest.webmanifest":             {Data: []byte("{}")},
		"sw.js":                            {Data: []byte("self.skipWaiting()")},
	}
}

func archive(t *testing.T, dist fs.FS, tag string) []byte {
	t.Helper()
	var b bytes.Buffer
	if _, err := Write(&b, dist, notices, tag); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// handMade is an archive of files, as written by hand rather than by Write.
func handMade(t *testing.T, files ...[2]string) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	tw := tar.NewWriter(zw)
	for _, f := range files {
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: f[0], Size: int64(len(f[1])), Mode: 0o644}); err != nil {
			t.Fatal(err)
		}
		tw.Write([]byte(f[1]))
	}
	tw.Close()
	zw.Close()
	return b.Bytes()
}

func TestAnArchiveHoldsItsLinesFilesAndNamesItsTag(t *testing.T) {
	var b bytes.Buffer
	line, err := Write(&b, build("3"), notices, "v1.4.2")
	if err != nil || line != 3 {
		t.Fatalf("Write = %d, %v; want 3", line, err)
	}
	a, err := Read("v1.4.2.tar.gz", b.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if a.Tag != "v1.4.2" || a.Line != 3 {
		t.Errorf("Read = %s of line %d, want v1.4.2 of line 3", a.Tag, a.Line)
	}
	var files []string
	fs.WalkDir(a.App, ".", func(p string, d fs.DirEntry, err error) error {
		if !d.IsDir() {
			files = append(files, p)
		}
		return err
	})
	if want := []string{"assets/index-1.js", "index.html"}; !slices.Equal(files, want) {
		t.Errorf("the app holds %v, want %v: the line's files alone", files, want)
	}
	// No time or owner, so the same build makes the same bytes on any day.
	zr, err := gzip.NewReader(bytes.NewReader(b.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if !zr.ModTime.IsZero() {
		t.Errorf("the gzip header has the time %v", zr.ModTime)
	}
	tr := tar.NewReader(zr)
	var gotNotices []byte
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		if h.Name == noticesName {
			gotNotices, _ = io.ReadAll(tr)
		}
		if !h.ModTime.Equal(time.Unix(0, 0)) || h.Uid != 0 || h.Gid != 0 || h.Uname != "" {
			t.Errorf("%s has the time %v and the owner %d:%d %q", h.Name, h.ModTime, h.Uid, h.Gid, h.Uname)
		}
	}
	if !bytes.Equal(gotNotices, notices) {
		t.Errorf("the archive's notices are %q, want %q", gotNotices, notices)
	}
}

func TestWriteWantsOneLinesBuild(t *testing.T) {
	two := build("3")
	for n, f := range build("4") {
		two[n] = f
	}
	for name, dist := range map[string]fstest.MapFS{
		"no line":    {"index.html": {Data: []byte("x")}},
		"two lines":  two,
		"a non-line": {"v/03/index.html": {Data: []byte("x")}},
	} {
		if _, err := Write(&bytes.Buffer{}, dist, notices, "v1.0.0"); err == nil {
			t.Errorf("%s: Write succeeded", name)
		}
	}
	if _, err := Write(&bytes.Buffer{}, build("3"), notices, "1.0.0"); err == nil {
		t.Error("Write took a tag that isn't a release's")
	}
	if _, err := Write(&bytes.Buffer{}, build("3"), nil, "v1.0.0"); err == nil {
		t.Error("Write succeeded without notices")
	}
}

func TestReadRefusesWhatIsntAKeptApp(t *testing.T) {
	record := [2]string{recordName, `{"tag":"v1.0.0","line":3}`}
	index := [2]string{"v/3/index.html", "x"}
	libraries := [2]string{noticesName, "x"}
	for name, b := range map[string][]byte{
		"not gzipped":           []byte("hello"),
		"no record":             handMade(t, libraries, index),
		"a file outside":        handMade(t, libraries, record, index, [2]string{"v/4/index.html", "x"}),
		"a root file":           handMade(t, libraries, record, index, [2]string{"sw.js", "x"}),
		"a path out of it":      handMade(t, libraries, record, index, [2]string{"v/3/../../x", "x"}),
		"no index":              handMade(t, libraries, record, [2]string{"v/3/frame.html", "x"}),
		"no line":               handMade(t, libraries, [2]string{recordName, `{"tag":"v1.0.0"}`}, [2]string{"v/0/index.html", "x"}),
		"not a release tag":     handMade(t, libraries, [2]string{recordName, `{"tag":"v1.0","line":3}`}, index),
		"another tag than name": handMade(t, libraries, [2]string{recordName, `{"tag":"v1.0.1","line":3}`}, index),
		"an unknown field":      handMade(t, libraries, [2]string{recordName, `{"tag":"v1.0.0","line":3,"x":1}`}, index),
		"no notices":            handMade(t, record, index),
		"empty notices":         handMade(t, record, [2]string{noticesName, "\n"}, index),
		"a file twice":          handMade(t, libraries, record, index, index),
	} {
		if _, err := Read("v1.0.0.tar.gz", b); err == nil {
			t.Errorf("%s: Read succeeded", name)
		}
	}
	if _, err := Read("v1.0.0.tar.gz", handMade(t, libraries, record, index)); err != nil {
		t.Errorf("Read refused a hand-made archive: %v", err)
	}
}

func dir(t *testing.T, archives map[string]string) fstest.MapFS {
	t.Helper()
	d := fstest.MapFS{readmeName: {Data: []byte("# Kept apps")}}
	for tag, line := range archives {
		d[tag+ext] = &fstest.MapFile{Data: archive(t, build(line), tag)}
	}
	return d
}

func TestReadDirChecksTheSetForTheTreesLine(t *testing.T) {
	for _, tc := range []struct {
		name     string
		archives map[string]string
		ok       bool
	}{
		{"none", nil, true},
		{"three older lines", map[string]string{"v1.0.0": "1", "v2.0.0": "2", "v3.0.0": "3"}, true},
		{"more than three", map[string]string{"v0.1.0": "1", "v1.0.0": "2", "v2.0.0": "3", "v3.0.0": "4"}, false},
		{"two for one line", map[string]string{"v1.0.0": "2", "v1.0.1": "2"}, false},
		{"the tree's line", map[string]string{"v1.0.0": "5"}, false},
		{"a newer line", map[string]string{"v1.0.0": "6"}, false},
	} {
		archives, err := ReadDir(dir(t, tc.archives), 5)
		if (err == nil) != tc.ok {
			t.Errorf("%s: ReadDir = %v, want ok %v", tc.name, err, tc.ok)
		}
		if err == nil && len(archives) != len(tc.archives) {
			t.Errorf("%s: ReadDir read %d archives, want %d", tc.name, len(archives), len(tc.archives))
		}
	}

	d := dir(t, map[string]string{"v1.0.0": "2"})
	d["notes.txt"] = &fstest.MapFile{Data: []byte("x")}
	if _, err := ReadDir(d, 5); err == nil || !strings.Contains(err.Error(), "notes.txt isn't a kept app's archive") {
		t.Errorf("ReadDir of a file that isn't an archive = %v", err)
	}
	d = dir(t, map[string]string{"v1.0.0": "2"})
	d["v1.0.1"+ext] = &fstest.MapFile{Data: []byte("not an archive")}
	if _, err := ReadDir(d, 5); err == nil {
		t.Error("ReadDir took an archive it can't read")
	}
}

func TestReadDirComesOldestLineFirst(t *testing.T) {
	archives, err := ReadDir(dir(t, map[string]string{"v10.0.0": "4", "v2.0.0": "2", "v9.0.0": "3"}), 5)
	if err != nil {
		t.Fatal(err)
	}
	var lines []uint32
	for _, a := range archives {
		lines = append(lines, a.Line)
	}
	if !slices.Equal(lines, []uint32{2, 3, 4}) {
		t.Errorf("lines %v, want 2, 3, 4", lines)
	}
}

func TestParseReplaced(t *testing.T) {
	got, err := ParseReplaced("3:1000,4:2000")
	if err != nil || len(got) != 2 || !got[3].Equal(time.Unix(1000, 0)) || !got[4].Equal(time.Unix(2000, 0)) {
		t.Errorf("ParseReplaced = %v, %v", got, err)
	}
	if got, err := ParseReplaced(""); err != nil || len(got) != 0 {
		t.Errorf("ParseReplaced of nothing = %v, %v; want none", got, err)
	}
	for _, s := range []string{"3", "3:", "x:1000", "0:1000", "3:1000,3:2000", "3:1000,"} {
		if _, err := ParseReplaced(s); err == nil {
			t.Errorf("ParseReplaced(%q) succeeded", s)
		}
	}
}

func TestUntilIsForAfterItsLineWasReplaced(t *testing.T) {
	replaced := map[uint32]time.Time{3: time.Unix(1000, 0)}
	if got, want := Until(replaced, 3), time.Unix(1000, 0).Add(For); !got.Equal(want) {
		t.Errorf("Until(3) = %v, want %v", got, want)
	}
	if got := Until(replaced, 4); !got.IsZero() {
		t.Errorf("Until of a line not replaced = %v, want never", got)
	}
}

func TestPruneDeletesThoseOverAndTheOldestOverTheSlots(t *testing.T) {
	now := time.Unix(1_000_000_000, 0)
	for _, tc := range []struct {
		name     string
		archives map[string]string
		replaced map[uint32]time.Time
		deleted  []string
	}{
		{"none over", map[string]string{"v1.0.0": "1", "v2.0.0": "2"},
			map[uint32]time.Time{1: now.Add(-For + time.Second), 2: now}, nil},
		{"one whose time is over", map[string]string{"v1.0.0": "1", "v2.0.0": "2"},
			map[uint32]time.Time{1: now.Add(-For), 2: now}, []string{"v1.0.0.tar.gz"}},
		{"more than the slots", map[string]string{"v1.0.0": "1", "v2.0.0": "2", "v3.0.0": "3", "v4.0.0": "4", "v5.0.0": "5"},
			nil, []string{"v1.0.0.tar.gz", "v2.0.0.tar.gz"}},
	} {
		d := t.TempDir()
		for tag, line := range tc.archives {
			if err := os.WriteFile(filepath.Join(d, tag+ext), archive(t, build(line), tag), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		deleted, err := Prune(d, tc.replaced, now)
		if err != nil || !slices.Equal(deleted, tc.deleted) {
			t.Errorf("%s: Prune = %v, %v; want %v", tc.name, deleted, err, tc.deleted)
		}
		left, _ := os.ReadDir(d)
		if len(left) != len(tc.archives)-len(tc.deleted) {
			t.Errorf("%s: %d archives left, want %d", tc.name, len(left), len(tc.archives)-len(tc.deleted))
		}
	}
}

func TestPackWritesTheArchiveNamedAfterItsTag(t *testing.T) {
	d := t.TempDir()
	p, err := Pack(d, build("3"), notices, "v1.4.2")
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Read(filepath.Base(p), b); err != nil {
		t.Error(err)
	}
	if _, err := Pack(d, fstest.MapFS{}, notices, "v1.4.3"); err == nil {
		t.Error("Pack succeeded without a line's build")
	}
	if left, _ := os.ReadDir(d); len(left) != 1 || !strings.HasSuffix(left[0].Name(), "v1.4.2.tar.gz") {
		t.Errorf("%d files left, want the one archive", len(left))
	}
}
