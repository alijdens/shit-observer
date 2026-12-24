package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"golang.org/x/term"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/update"
	"github.com/alijdens/shit-observer/internal/version"
)

const updateDescription = `Asks the channel this shit was built for, where its releases are published, for the latest version.
When it is newer, downloads it for this machine, checks it against its release's checksums and that it
runs, and replaces the file this shit was started from with it. Then it restarts the default daemon on
the new version if one runs, which updates the harness integrations. With --check, it only says whether
a newer version exists. A local build has no channel, and doesn't update itself.`

// refreshWait bounds waiting for the new daemon's refresh of the integrations, which the daemon bounds by
// integrations.RefreshTimeout.
var refreshWait = integrations.RefreshTimeout + 10*time.Second

// runUpdate checks the build's channel for a newer release and, without --check, replaces this shit with
// it. Only whoever runs it decides when.
func runUpdate(ctx context.Context, stdout io.Writer, v values) error {
	if version.Channel == "" {
		return fmt.Errorf("this shit was built locally (%s): it doesn't update itself", version.Version)
	}
	running, err := update.Parse(version.Version)
	if err != nil {
		return fmt.Errorf("this shit's version %s isn't a release's: it doesn't update itself", version.Version)
	}
	ch := update.Channel{URL: version.Channel}
	latest, err := ch.Latest(ctx, runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return err
	}
	newer := latest.Compare(running) > 0
	if v.flagBool("check") || !newer {
		return printCheck(stdout, running, latest, version.Channel)
	}

	exe, err := update.Executable()
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(stdout, "downloading shit %s from %s\n", latest, ch.ReleasePage(latest)); err != nil {
		return err
	}
	bin, err := ch.Download(ctx, latest, runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return fmt.Errorf("%w: nothing updated", err)
	}
	if _, err := fmt.Fprintf(stdout, "shit %s for %s/%s: checksum OK\n", latest, runtime.GOOS, runtime.GOARCH); err != nil {
		return err
	}
	if err := update.Install(ctx, exe, bin, latest); err != nil {
		return fmt.Errorf("%w: nothing updated", err)
	}
	if _, err := fmt.Fprintf(stdout, "updated %s: %s → %s\n", exe, running, latest); err != nil {
		return err
	}
	if latest.Breaking(running) {
		if _, err := io.WriteString(stdout, breakingLine(latest)); err != nil {
			return err
		}
	}
	if err := restartDaemon(ctx, stdout, exe, latest); err != nil {
		return err
	}
	if other := os.Getenv("SHIT_DAEMON"); other != "" {
		_, err := fmt.Fprintf(stdout, "the daemon at %s (SHIT_DAEMON) still runs %s: restart it by hand to run %s\n", other, running, latest)
		return err
	}
	return nil
}

// printCheck says whether latest, the channel's, is newer than running.
func printCheck(stdout io.Writer, running, latest update.Version, channel string) error {
	var line string
	switch latest.Compare(running) {
	case 1:
		line = fmt.Sprintf("shit %s is available (you run %s), from %s\n", latest, running, channel)
		if latest.Breaking(running) {
			line += breakingLine(latest)
		}
	case 0:
		line = fmt.Sprintf("shit %s is the latest, from %s\n", latest, channel)
	default:
		line = fmt.Sprintf("you run %s, newer than the channel's %s, from %s\n", running, latest, channel)
	}
	_, err := io.WriteString(stdout, line)
	return err
}

// checkTimeout bounds the daemon's request for the channel's latest version.
const checkTimeout = time.Minute

// updateChecker is the daemon's daily check for a newer shit, which keeps what it learns in the data
// dir, or nil when it doesn't check: a build without a channel or a release's version, or
// update.check = false.
func updateChecker(cfg config.Config) *update.Checker {
	running, err := update.Parse(version.Version)
	if version.Channel == "" || err != nil || !cfg.Update.Check {
		return nil
	}
	ch := update.Channel{URL: version.Channel}
	return update.NewChecker(filepath.Join(cfg.DataDir, "update.json"), running, func(ctx context.Context) (update.Version, error) {
		ctx, cancel := context.WithTimeout(ctx, checkTimeout)
		defer cancel()
		return ch.Latest(ctx, runtime.GOOS, runtime.GOARCH)
	})
}

// backgroundHook runs run for as long as the daemon runs.
func backgroundHook(name string, run func(ctx context.Context)) daemon.Hook {
	done := make(chan struct{})
	return daemon.Hook{
		Name: name,
		Start: func(ctx context.Context) error {
			go func() {
				defer close(done)
				run(ctx)
			}()
			return nil
		},
		// The daemon cancels Start's ctx before Stop.
		Stop: func(ctx context.Context) error {
			select {
			case <-done:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	}
}

// stderrIsTerminal tells whether stderr is a terminal, where the owner, and not an agent, reads it.
var stderrIsTerminal = func() bool { return term.IsTerminal(int(os.Stderr.Fd())) }

// quietCommands tell the owner nothing of a newer shit on stderr: version and update say it on their
// own, and the others run as the daemon or for an agent.
var quietCommands = map[string]bool{"--version": true, "version": true, "update": true, "daemon": true, "mcp": true, "hook": true, "wait": true}

// ownerNoticeTimeout bounds asking the daemon whether to tell the owner of a newer shit.
const ownerNoticeTimeout = 2 * time.Second

// tellOwner prints a line on stderr, a terminal, when the daemon that runs knows of a newer shit, at
// most once a day: the daemon keeps when it was told. It
// starts no daemon, and a daemon that can't say is no error.
func tellOwner(ctx context.Context, stderr io.Writer, args []string) {
	if len(args) == 0 || quietCommands[args[0]] {
		return
	}
	path, _ := daemonSocket()
	c, err := socket.NewClient(path)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, ownerNoticeTimeout)
	defer cancel()
	res, err := c.TakeOwnerNoticeWithResponse(ctx)
	if err != nil || res.JSON200 == nil || res.JSON200.Update == nil || res.JSON200.Update.Latest == nil {
		return
	}
	u := res.JSON200.Update
	release := ""
	if u.Breaking {
		release = ", a breaking release"
	}
	fmt.Fprintf(stderr, "shit %s is available (you run %s)%s: run `shit update`\n", *u.Latest, res.JSON200.Version, release)
}

// latestLine is `shit version`'s line about a newer shit the daemon knows of, empty when it knows none.
func latestLine(u *api.UpdateStatus) string {
	if u == nil || !u.Newer || u.Latest == nil {
		return ""
	}
	if u.Breaking {
		return fmt.Sprintf("latest %s (breaking), run `shit update`\n", *u.Latest)
	}
	return fmt.Sprintf("latest %s, run `shit update`\n", *u.Latest)
}

// updateLine is `shit config`'s line about the daemon's check for a newer shit: where it checks, whether
// update.check turned it off, and when it last checked.
func updateLine(check bool, u *api.UpdateStatus) string {
	switch {
	case u == nil || u.Channel == "":
		return "none, this shit was built locally"
	case !check:
		return fmt.Sprintf("%s, off (update.check = false)", u.Channel)
	case u.Checked == nil:
		return fmt.Sprintf("%s, not checked yet", u.Channel)
	}
	line := fmt.Sprintf("%s, checked %s", u.Channel, u.Checked.Local().Format("2006-01-02 15:04 MST"))
	if u.Latest != nil {
		line += ", latest " + *u.Latest
	}
	return line
}

func breakingLine(v update.Version) string {
	return fmt.Sprintf("%s is a breaking release: your browsers and agent sessions need it too\n", v)
}

// restartDaemon replaces the default daemon, if one runs, by one of v started from exe, which refreshes the
// harness integrations, and prints the refresh's outcome. With none running it starts none: the next one
// refreshes them.
func restartDaemon(ctx context.Context, stdout io.Writer, exe string, v update.Version) error {
	sock := socket.Path()
	status, running, err := daemonclient.Status(ctx, sock)
	if err != nil || !running || status.Version == v.String() {
		return err
	}
	logPath, err := daemonclient.LogPath()
	if err != nil {
		return err
	}
	// This process runs the old version, so connecting at its own would start the new file and fail: it asks
	// for the new version, which has the old daemon shut down and starts the new file.
	c, err := daemonclient.Connect(ctx, daemonclient.Options{
		SocketPath: sock,
		Version:    v.String(),
		Spawn:      daemonclient.Detached(exe, logPath),
		Timeout:    connectTimeout,
		LogPath:    logPath,
	})
	if err != nil {
		return fmt.Errorf("restarting the daemon at %s: %w", v, err)
	}
	if _, err := fmt.Fprintf(stdout, "restarted the daemon at %s\n", v); err != nil {
		return err
	}
	return printRefresh(ctx, stdout, c, v)
}

// printRefresh waits for the daemon's refresh of the integrations to v, and prints how it went.
func printRefresh(ctx context.Context, stdout io.Writer, c *api.ClientWithResponses, v update.Version) error {
	r, err := waitRefresh(ctx, c)
	if err != nil {
		return err
	}
	lines := []string{fmt.Sprintf("still running after %s: `shit config` shows how it ends", refreshWait)}
	if r != nil {
		lines = refreshLines(*r, v.String())
	}
	for _, line := range lines {
		if _, err := fmt.Fprintf(stdout, "%-12s %s\n", "refresh", line); err != nil {
			return err
		}
	}
	return nil
}

// waitRefresh waits for the daemon's refresh of the integrations to end, and returns its outcome, or nil
// when it still runs after refreshWait.
func waitRefresh(ctx context.Context, c *api.ClientWithResponses) (*api.IntegrationsRefresh, error) {
	deadline := time.Now().Add(refreshWait)
	for {
		res, err := c.GetConfigWithResponse(ctx)
		if err != nil {
			return nil, err
		}
		if res.JSON200 == nil {
			return nil, fmt.Errorf("config: %s", res.Status())
		}
		if !res.JSON200.Refresh.Running {
			return &res.JSON200.Refresh, nil
		}
		if time.Now().After(deadline) {
			return nil, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
