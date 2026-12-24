package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
)

// writeData writes a database, its -wal and the instance key in dir. The database isn't SQLite, so a
// command that opened it would fail.
func writeData(t *testing.T, dir string) {
	t.Helper()
	writeFile(t, filepath.Join(dir, "shit.db"), "not a database")
	writeFile(t, filepath.Join(dir, "shit.db-wal"), "its wal")
	writeFile(t, filepath.Join(dir, "instance.key"), "the key")
}

// dataFiles is the content of each file in dir, by name.
func dataFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		files[e.Name()] = string(b)
	}
	return files
}

// startFakeDaemon runs a daemon on sock until it is stopped, calling onStop then unless it is nil, and
// returns whether the database at db still existed when it stopped.
func startFakeDaemon(t *testing.T, sock, db string, onStop func()) <-chan bool {
	t.Helper()
	d := daemon.New(sock, "9.9.9-fake")
	ready := make(chan struct{})
	dbAtStop := make(chan bool, 1)
	d.Register(daemon.Hook{
		Name:  "fake",
		Start: func(context.Context) error { close(ready); return nil },
		Stop: func(context.Context) error {
			dbAtStop <- exists(db)
			if onStop != nil {
				onStop()
			}
			return nil
		},
	})
	t.Cleanup(func() { daemonclient.Stop(context.Background(), sock) })
	done := make(chan error, 1)
	go func() { done <- d.Run(context.Background()) }()
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	return dbAtStop
}

func stoppedWithDB(t *testing.T, dbAtStop <-chan bool) {
	t.Helper()
	select {
	case existed := <-dbAtStop:
		if !existed {
			t.Error("the database was gone before the daemon stopped")
		}
	case <-time.After(waitTimeout):
		t.Error("the daemon wasn't stopped")
	}
}

// moved returns the file out says the database was moved to, named for why.
func moved(t *testing.T, out, why string) string {
	t.Helper()
	m := regexp.MustCompile(`moved shit\.db to (shit\.db\.` + why + `-\d{8}-\d{6}\.bak)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("output %q names no file the database was moved to", out)
	}
	return m[1]
}

func TestDataRestore(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		// typed is what the owner types on a terminal; without it, there is none.
		typed string
	}{
		{name: "yes", args: []string{"--yes"}},
		{name: "typed", typed: "restore\n"},
		{name: "delete", args: []string{"--delete", "--yes"}},
	} {
		args := tc.args
		t.Run(tc.name, func(t *testing.T) {
			env := setSocketEnv(t)
			dir := filepath.Dir(dbPath(env))
			writeData(t, dir)
			writeFile(t, dbPath(env)+".schema-1.bak", "the copy")
			dbAtStop := startFakeDaemon(t, socket.Path(), dbPath(env), nil)
			if w := fakeTerminal(t, tc.typed != ""); tc.typed != "" {
				go io.WriteString(w, tc.typed)
			}

			var out bytes.Buffer
			if err := run(context.Background(), &out, append([]string{"data", "restore"}, args...)); err != nil {
				t.Fatalf("data restore = %v\n%s", err, out.String())
			}
			stoppedWithDB(t, dbAtStop)
			if !strings.HasPrefix(out.String(), "Restores "+dbPath(env)+".schema-1.bak, taken at schema 1") ||
				!strings.HasSuffix(out.String(), "; restored schema 1\n") {
				t.Errorf("output = %q, want the copy it restores, and that it restored schema 1", out.String())
			}
			want := map[string]string{"shit.db": "the copy", "instance.key": "the key", "data.lock": ""}
			if slices.Contains(args, "--delete") {
				if !strings.Contains(out.String(), "; deleted shit.db; ") {
					t.Errorf("output = %q, want it to say it deleted the database", out.String())
				}
			} else {
				aside := moved(t, out.String(), "replaced")
				want[aside], want[aside+"-wal"] = "not a database", "its wal"
			}
			if got := dataFiles(t, dir); !reflect.DeepEqual(got, want) {
				t.Errorf("data dir = %q, want %q", got, want)
			}
		})
	}
}

// Without --yes, nothing changes, the daemon running included, when there is no terminal, even with the
// command's name as input, or when the owner types something else; nor without a copy. Once the daemon
// is stopped, nothing else changes while another daemon still holds the data dir, or when the copy to
// restore is gone.
func TestDataChangesNothing(t *testing.T) {
	for _, tc := range []struct {
		name     string
		args     []string
		terminal bool
		typed    string
		// noCopy leaves no copy to restore.
		noCopy bool
		// locked holds the data dir's lock, as a daemon on another socket would.
		locked bool
		// gone deletes the copy as the daemon stops, as its sweep could have.
		gone bool
		want string
	}{
		{name: "without terminal", args: []string{"restore"}, typed: "restore\n", want: "not on a terminal: run `shit data restore --yes` to go on; nothing changed"},
		{name: "mistyped", args: []string{"restore"}, terminal: true, typed: "\n", want: "not confirmed: nothing changed"},
		{name: "without copy", args: []string{"restore", "--yes"}, noCopy: true, want: "no copy of the database to restore in "},
		{name: "while a daemon holds the data", args: []string{"restore", "--yes"}, locked: true, want: "a daemon still runs on "},
		{name: "of a copy gone", args: []string{"restore", "--yes"}, gone: true, want: "/shit.db.schema-1.bak is gone; nothing changed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := setSocketEnv(t)
			dir := filepath.Dir(dbPath(env))
			writeData(t, dir)
			backup := dbPath(env) + ".schema-1.bak"
			if !tc.noCopy {
				writeFile(t, backup, "the copy")
			}
			var onStop func()
			if tc.gone {
				onStop = func() { os.Remove(backup) }
			}
			dbAtStop := startFakeDaemon(t, socket.Path(), dbPath(env), onStop)
			if tc.locked {
				lock, err := socket.TryLock(daemon.DataLockPath(dir))
				if err != nil {
					t.Fatal(err)
				}
				defer lock.Unlock()
			}
			if w := fakeTerminal(t, tc.terminal); tc.typed != "" {
				go io.WriteString(w, tc.typed)
			}
			before := dataFiles(t, dir)

			err := run(context.Background(), io.Discard, append([]string{"data"}, tc.args...))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("data %s = %v, want the error %q", strings.Join(tc.args, " "), err, tc.want)
			}
			if tc.locked || tc.gone {
				stoppedWithDB(t, dbAtStop)
			} else if _, running, err := daemonclient.Status(context.Background(), socket.Path()); !running || err != nil {
				t.Errorf("the daemon was stopped (%v)", err)
			}
			if tc.gone {
				delete(before, filepath.Base(backup))
				before["data.lock"] = ""
			}
			if after := dataFiles(t, dir); !reflect.DeepEqual(after, before) {
				t.Errorf("data dir = %q, want it unchanged, %q", after, before)
			}
		})
	}
}

// With SHIT_DAEMON, the commands work on that daemon's data dir, and say nothing restarts it.
func TestDataRestoreShitDaemon(t *testing.T) {
	env := setSocketEnv(t)
	writeData(t, filepath.Dir(dbPath(env)))
	defaultFiles := dataFiles(t, filepath.Dir(dbPath(env)))
	dir := filepath.Join(sockettest.TempDir(t), "dev")
	writeData(t, dir)
	writeFile(t, filepath.Join(dir, "shit.db.schema-1.bak"), "the copy")
	sock := filepath.Join(dir, "daemon.sock")
	dbAtStop := startFakeDaemon(t, sock, filepath.Join(dir, "shit.db"), nil)
	t.Setenv("SHIT_DAEMON", sock)
	fakeTerminal(t, false)

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"data", "restore", "--yes"}); err != nil {
		t.Fatalf("data restore = %v\n%s", err, out.String())
	}
	stoppedWithDB(t, dbAtStop)
	aside := moved(t, out.String(), "replaced")
	if _, err := os.Stat(filepath.Join(dir, aside)); err != nil {
		t.Errorf("the database wasn't moved aside in SHIT_DAEMON's data dir: %v", err)
	}
	if want := "\nnothing restarts the daemon at " + sock + ": start it again with `shit daemon run --config <file>`\n"; !strings.HasSuffix(out.String(), want) {
		t.Errorf("output = %q, want it to end with %q", out.String(), want)
	}
	if got := dataFiles(t, filepath.Dir(dbPath(env))); !reflect.DeepEqual(got, defaultFiles) {
		t.Errorf("default data dir = %q, want it unchanged, %q", got, defaultFiles)
	}
}
