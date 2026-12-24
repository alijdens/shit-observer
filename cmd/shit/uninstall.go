package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/update"
	"github.com/alijdens/shit-observer/internal/version"
)

// `shit uninstall` is a full reset of the default daemon, then the removal of the shit binary.

const uninstallDescription = `Does what ` + "`shit reset`" + ` does to the default daemon, deleting everything it keeps and its harness setups,
then removes the file this shit was started from. The data dir of the daemon SHIT_DAEMON names is left
alone. Every paired browser has to pair again with ` + "`shit pair`" + ` once shit is installed again, and
browsers reaching this machine through the relay show it as offline until they do. It first lists what
will go, and warns of that. On a terminal, asks for "uninstall" to be typed; otherwise needs --yes.`

func runUninstall(ctx context.Context, stdout io.Writer, v values) error {
	exe, err := update.Executable()
	if err != nil {
		return err
	}
	p, err := planReset(socket.Path(), false, resetParts)
	if err != nil {
		return err
	}
	items, err := p.items()
	if err != nil {
		return err
	}
	listing := "This removes shit, for good: everything `shit reset` deletes, and the shit binary:\n" +
		items + fmt.Sprintf("  %-9s %s\n", "binary", exe) + p.skips()
	if other := os.Getenv("SHIT_DAEMON"); other != "" {
		if dir := filepath.Dir(other); dir != p.dir && exists(dir) {
			listing += fmt.Sprintf("Leaves alone the data dir of the daemon at %s (SHIT_DAEMON): %s\n", other, dir)
		}
	}
	listing += p.pairingWarning()
	if err := confirm(stdout, "uninstall", "shit uninstall", listing, v.flagBool("yes")); err != nil {
		return err
	}

	summary, _, err := p.apply(ctx, stdout)
	if err == nil {
		removeSocketDir()
		err = removeBinary(exe)
		if err == nil {
			summary = append(summary, "removed "+exe)
		}
	} else {
		err = fmt.Errorf("%w; %s is left", err, exe)
	}
	if len(summary) > 0 {
		if _, werr := fmt.Fprintln(stdout, strings.Join(summary, "; ")); err == nil {
			err = werr
		}
	}
	if err != nil {
		return err
	}
	_, err = io.WriteString(stdout, installAgain())
	return err
}

// removeSocketDir removes the stopped default daemon's socket dir, unless something else is in it or a
// daemon started since holds its lock. The lock file goes too, which nothing else removes (socket.TryLock):
// no shit is left to lock it.
func removeSocketDir() {
	sock := socket.Path()
	lock, err := socket.TryLock(socket.LockPath(sock))
	if err != nil {
		return
	}
	defer lock.Unlock()
	os.Remove(sock)
	os.Remove(socket.LockPath(sock))
	os.Remove(filepath.Dir(sock))
}

func removeBinary(exe string) error {
	err := os.Remove(exe)
	if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS) {
		return fmt.Errorf("can't remove %s: can't write to %s, where it is: remove it by hand", exe, filepath.Dir(exe))
	}
	if err != nil {
		return fmt.Errorf("can't remove %s: %w", exe, err)
	}
	return nil
}

// installAgain says what installs shit again: the install script this build was built from, which a local
// build has none of.
func installAgain() string {
	if version.InstallURL != "" {
		return fmt.Sprintf("to install shit again, run: curl -fsSL %s | sh\n", version.InstallURL)
	}
	return fmt.Sprintf("to install shit again, build it again: this one was built locally (%s)\n", version.Version)
}
