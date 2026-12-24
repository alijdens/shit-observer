package update

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

// runTimeout bounds running a downloaded shit to check its version.
const runTimeout = 30 * time.Second

// Executable is the file the running shit was started from, symlinks resolved: what an update replaces.
func Executable() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(exe)
}

// Install replaces the executable at path with bin, once bin runs and says it is version v. It writes bin
// beside path, so it can run from there and a rename swaps it in at once, as the install script does
// (site/install.sh): a failure at any step leaves path as it was.
func Install(ctx context.Context, path string, bin []byte, v Version) (err error) {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".shit-update-")
	if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS) {
		return fmt.Errorf("can't write to %s, where shit is: install it again to a directory you can write to, with SHIT_INSTALL_DIR set to it", dir)
	}
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.Remove(f.Name())
		}
	}()
	_, err = f.Write(bin)
	if err == nil {
		err = f.Chmod(0o755)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(ctx, runTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, f.Name(), "--version").Output()
	if err != nil {
		return fmt.Errorf("shit %s doesn't run on this machine: %w", v, err)
	}
	// What it prints isn't repeated: it may be anything.
	if fields := bytes.Fields(out); len(fields) < 2 || string(fields[0]) != "shit" || string(fields[1]) != v.String() {
		return fmt.Errorf("the download of shit %s says it is another version", v)
	}
	return os.Rename(f.Name(), path)
}
