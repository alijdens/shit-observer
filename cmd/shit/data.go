package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
)

// The owner's commands on the daemon's data.
// They stop the daemon and move or delete files in its data dir without opening the database, so
// they work on data the daemon refuses.

const dataRestoreDescription = `Stops the daemon and brings back the copy of its database taken before the last upgrade, which is kept
a day. What changed since is lost. The database it replaces is moved aside in the data dir, or removed
with --delete. On a terminal, asks for "restore" to be typed; otherwise needs --yes.`

// dataDir is the data dir of the daemon commands talk to: SHIT_DAEMON's socket is in its data dir
// (runDaemon), and the default daemon's is in its config.
func dataDir() (string, error) {
	return dataDirOf(daemonSocket())
}

// dataDirOf is the data dir of the daemon on sock, SHIT_DAEMON's when other.
func dataDirOf(sock string, other bool) (string, error) {
	if other {
		return filepath.Dir(sock), nil
	}
	cfg, err := config.LoadDefault()
	if err != nil {
		return "", err
	}
	return cfg.DataDir, nil
}

func runDataRestore(ctx context.Context, stdout io.Writer, v values) error {
	dir, err := dataDir()
	if err != nil {
		return err
	}
	backup, ok, err := store.LatestBackup(store.Path(dir))
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("no copy of the database to restore in %s: a copy taken before an upgrade is kept a day", dir)
	}
	warning := fmt.Sprintf("Restores %s, taken at schema %d before an upgrade, on %s.\nWhat changed since then is lost.\n",
		backup.Path, backup.Schema, backup.TakenAt.Local().Format("2006-01-02 15:04"))
	if err := confirm(stdout, "restore", "shit data restore", warning, v.flagBool("yes")); err != nil {
		return err
	}
	return replaceData(ctx, stdout, dir, "replaced", v.flagBool("delete"), backup)
}

// confirm prints warning and goes on once the owner typed name on a terminal, or at once with yes. An
// agent that runs command by mistake has no terminal, and stops.
func confirm(stdout io.Writer, name, command, warning string, yes bool) error {
	if _, err := io.WriteString(stdout, warning); err != nil {
		return err
	}
	if yes {
		return nil
	}
	in, ok := terminal()
	if !ok {
		return fmt.Errorf("not on a terminal: run `%s --yes` to go on; nothing changed", command)
	}
	if _, err := fmt.Fprintf(stdout, "Type %q to go on: ", name); err != nil {
		return err
	}
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if strings.TrimSpace(line) != name {
		return errors.New("not confirmed: nothing changed")
	}
	return nil
}

// replaceData stops the daemon, then sets its database aside as shit.db.<why>-<time>.bak, or deletes it,
// and puts backup in its place. It holds the data dir's lock meanwhile, so a daemon started on demand in
// between fails instead of opening a database being moved.
func replaceData(ctx context.Context, stdout io.Writer, dir, why string, del bool, backup store.Backup) error {
	sock, other := daemonSocket()
	stopped, err := daemonclient.Stop(ctx, sock)
	if err != nil {
		return fmt.Errorf("%w; nothing changed", err)
	}
	lock, err := socket.TryLock(daemon.DataLockPath(dir))
	if errors.Is(err, socket.ErrLocked) {
		return fmt.Errorf("a daemon still runs on %s: stop it and try again; nothing changed", dir)
	}
	if err != nil {
		return err
	}
	defer lock.Unlock()
	// The running daemon's sweep may have deleted it while the owner was asked.
	if !exists(backup.Path) {
		return fmt.Errorf("%s is gone; nothing changed", backup.Path)
	}
	var done []string
	if stopped {
		done = append(done, "stopped the daemon")
	}
	aside, err := setAside(store.Path(dir), why, del, time.Now())
	if aside != "" {
		done = append(done, aside)
	}
	if err == nil {
		err = os.Rename(backup.Path, store.Path(dir))
		if err == nil {
			done = append(done, fmt.Sprintf("restored schema %d", backup.Schema))
		}
	}
	if len(done) > 0 {
		if _, werr := fmt.Fprintln(stdout, strings.Join(done, "; ")); err == nil {
			err = werr
		}
	}
	if stopped && other {
		if _, werr := fmt.Fprintf(stdout, "nothing restarts the daemon at %s: start it again with `shit daemon run --config <file>`\n", sock); err == nil {
			err = werr
		}
	}
	return err
}

// setAside moves the database at path, with its -wal and -shm, to path.<why>-<time>.bak, or deletes them
// with del, and says what it did. The -wal goes with it: it may hold committed writes, which SQLite
// would otherwise apply to the database put in its place.
func setAside(path, why string, del bool, now time.Time) (string, error) {
	if !exists(path) {
		return "", nil
	}
	if del {
		for _, f := range []string{path + "-wal", path + "-shm", path} {
			if err := os.Remove(f); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return "", err
			}
		}
		return "deleted " + filepath.Base(path), nil
	}
	to := fmt.Sprintf("%s.%s-%s.bak", path, why, now.Format("20060102-150405"))
	// Linked, so an earlier one of the same second is never replaced.
	if err := os.Link(path, to); err != nil {
		return "", err
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.Rename(path+suffix, to+suffix); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
	}
	if err := os.Remove(path); err != nil {
		return "", err
	}
	return fmt.Sprintf("moved %s to %s", filepath.Base(path), filepath.Base(to)), nil
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}
