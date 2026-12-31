// Command shit is S.H.I.T.'s CLI, and runs its daemon.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/coder/websocket"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/joining"
	"github.com/alijdens/shit-observer/internal/pairing"
	"github.com/alijdens/shit-observer/internal/push"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/settings"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/version"
	"github.com/alijdens/shit-observer/internal/webserver"
	"github.com/alijdens/shit-observer/internal/webserver/loopback"
	"github.com/alijdens/shit-observer/web"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, os.Stdout, os.Args[1:])
	// Only on a terminal, so an agent's command output stays clean.
	if err == nil && stderrIsTerminal() {
		tellOwner(ctx, os.Stderr, os.Args[1:])
	}
	stop()
	if err != nil {
		var newer *store.NewerSchemaError
		if errors.As(err, &newer) {
			// Bare, as the last of a daemon's log, which the command that started it prints as its error.
			fmt.Fprintln(os.Stderr, newerDataMessage(newer, version.Version))
			os.Exit(daemonclient.ExitRefused)
		}
		var unwritable *unwritableError
		if errors.As(err, &unwritable) {
			// Bare for the same reason.
			fmt.Fprintln(os.Stderr, err)
			os.Exit(daemonclient.ExitUnwritable)
		}
		fmt.Fprintln(os.Stderr, "shit:", err)
		var u usageError
		if errors.As(err, &u) {
			os.Exit(2)
		}
		os.Exit(1)
	}
}

// unwritableError is the error of a daemon that can't write its files, whose exit code tells the command
// that started it.
type unwritableError struct{ error }

func (e *unwritableError) Unwrap() error { return e.error }

// newerDataMessage tells the owner that this shit refuses data a newer one wrote, and the ways back.
func newerDataMessage(e *store.NewerSchemaError, this string) string {
	by, install := "", "Install a newer shit"
	if e.AppliedBy != "" {
		by, install = ", by "+e.AppliedBy, "Install "+e.AppliedBy+" or later"
	}
	ways := []string{install}
	if e.Backup != "" {
		ways = append(ways, "go back to the copy taken before the upgrade with `shit data restore` (loses what changed since)")
	}
	ways = append(ways, "start over with `shit reset --only data`")
	return fmt.Sprintf("this data was written by a newer shit (schema %d%s); this shit (%s) knows up to schema %d.\n  %s.",
		e.Schema, by, this, e.Known, strings.Join(ways, ",\n  or "))
}

type command struct {
	name    string
	summary string
	// description is the longer prose of the command's help.
	description string
	args        []argDecl
	flags       []flagDecl
	examples    []example
	// run runs the command with the values parsed from its declaration (cli.go). A command with sub runs
	// itself, when it has run, unless its first argument names a subcommand.
	run func(ctx context.Context, stdout io.Writer, v values) error
	// badArgs, when set, is the error of arguments that don't fit the declaration, instead of a usage
	// error.
	badArgs func() error
	sub     []command
}

var commands = []command{
	{name: "version", summary: "print the CLI's version, and the daemon's when one is running", run: runVersion,
		examples: []example{{"shit version", "print the CLI's version, and the running daemon's"}}},
	{name: "update", summary: "check for a new version of shit, and update to it", run: runUpdate,
		description: updateDescription,
		flags:       []flagDecl{boolFlag("check", false, "only say whether a newer version exists")},
		examples: []example{
			{"shit update --check", "say whether a newer shit exists, and whether it is a breaking release"},
			{"shit update", "update shit to the latest release, and restart the daemon on it"},
		}},
	{name: "config", summary: "print the daemon's config: its file, data dir, socket, port or relay, update check and settings, which files open included", run: runConfig,
		description: "Prints the config of the daemon commands talk to, which only the daemon reads.\n\n" + settingsHelp(),
		examples:    []example{{"shit config", "print the config of the default daemon, starting it if needed"}},
		sub: []command{
			{name: "set", summary: "change a setting, such as whether the agent merges edit conflicts", run: runConfigSet,
				description: "Saves the setting in the daemon's config file, keeping the file's other keys and comments, and the\n" +
					"daemon uses it at once. `shit help config` explains each setting, those that only the file changes\n" +
					"included, which the daemon uses from its next start.",
				args: []argDecl{
					{name: "name", description: "the setting's key: " + strings.Join(append(config.BrowserSettingNames(), config.TerminalSettingNames()...), ", ")},
					{name: "value", description: "its value, as the config file writes it: true or false, or a list such as '[\"*.md\"]', quoted for the shell"},
				},
				examples: settingExamples(slices.Concat(config.BrowserSettingsHelp(), config.TerminalSettingsHelp()))},
		}},
	{name: "setup", summary: "set S.H.I.T. up in a coding agent's harness, such as claude-code", run: runSetup,
		description: setupDescription,
		args:        []argDecl{{name: "harness", description: "the harness to set up: " + harnessNames()}},
		flags: []flagDecl{
			stringFlag("scope", "scope", "", "the harness's scope to install it at, its default when not given; a scope it doesn't have lists those it has"),
			stringFlag("relay", "hosted|none", "", "use the hosted relay or none, without asking, and save it in the config"),
		},
		examples: []example{
			{"shit setup claude-code", "install the integration in Claude Code, asking first whether to use the hosted relay"},
			{"shit setup --scope local claude-code", "install it for this project only, and only for you"},
			{"shit setup --relay hosted claude-code", "install it and use the hosted relay"},
			{"shit setup --relay none claude-code", "install it and review in a browser on this machine only"},
			{"shit setup opencode", "install the integration in opencode, for every project"},
		}},
	{name: "pair", summary: "pair a browser with this instance", run: runPair,
		description: pairDescription,
		flags: []flagDecl{
			boolFlag("no-browser", false, "print the link without opening it in your browser"),
			boolFlag("requests", false, "print the pending requests of every open link instead, with --json"),
			boolFlag("json", false, "print the requests as JSON lines, with --requests"),
		},
		examples: []example{
			{"shit pair", "print a link, open it in your browser, and pair the browser whose code you type"},
			{"shit pair --no-browser", "print a link to open in a browser on another device"},
			{"shit pair --requests --json", "print the pairing requests as they come and go, until interrupted"},
		}},
	{name: "approve", summary: "pair the browser asking to pair that shows a code", run: runApprove,
		description: "Pairs the browser asking to pair that shows the code (or whose request has the id), through any open\n" +
			"link of `shit pair`, which that ends.",
		args: requestArgs, flags: requestFlags,
		examples: []example{
			{"shit approve 4821", "pair the browser that shows the code 4821"},
			{"shit approve --id " + exampleRequest, "pair the browser whose request has that id"},
		}},
	{name: "deny", summary: "deny the browser asking to pair that shows a code", run: runDeny,
		description: "Denies the browser asking to pair that shows the code (or whose request has the id); its link stays open\n" +
			"for others.",
		args: requestArgs, flags: requestFlags,
		examples: []example{
			{"shit deny 4821", "deny the browser that shows the code 4821"},
			{"shit deny --id " + exampleRequest, "deny the browser whose request has that id"},
		}},
	{name: "devices", summary: "list the paired browsers, or revoke them", run: runDevices,
		description: "Lists the browsers paired with this instance, with the ids that `shit devices revoke` takes.",
		examples:    []example{{"shit devices", "list the paired browsers"}},
		sub: []command{
			{name: "revoke", summary: "unpair a browser, or all of them, closing their connections", run: runDevicesRevoke,
				description: "Unpairs the browser with the id, or all of them with --all, closing their connections. An unpaired\n" +
					"browser pairs again with `shit pair`.",
				args:  []argDecl{{name: "id", description: "the paired browser's id, as `shit devices` lists it", optional: true}},
				flags: []flagDecl{boolFlag("all", false, "unpair every paired browser instead")},
				examples: []example{
					{"shit devices revoke k3m7qz2a", "unpair the browser with the id k3m7qz2a"},
					{"shit devices revoke --all", "unpair every browser"},
				}},
		}},
	accessCommand,
	tourCommand,
	{name: "mcp", summary: "serve the agent operations as MCP tools over stdio, for a harness to start", run: runMCP,
		description: mcpDescription,
		flags: []flagDecl{
			stringFlag("dir", "path", "", "the session's working directory, which docs are shared from; the harness's MCP roots, or the directory it runs in, by default"),
			stringFlag("plugin-version", "v", "", "the harness integration's version, which the agent and the owner are warned about when it isn't the daemon's"),
			stringFlag("harness", "name", "", "the harness's name"),
			stringFlag("session-meta", "key", "", "the key of each tool call's _meta the harness gives the session's id in, which labels the reviews shared"),
			stringFlag("wake-command", "json", "", "the command that starts a turn in a session, a JSON array of arguments with {session} and {notice}, run when a review has something for the agent; needs --session-meta"),
			stringFlag("agent-name", "name", "", "the agent's name, which the owner sees on its comments"),
		},
		examples: []example{{"shit mcp --dir . --harness claude-code --agent-name Claude",
			"serve the tools to a Claude Code session in this directory"}}},
	{name: "wait", summary: "wait until a review has comments you haven't read", run: runWait,
		description: waitDescription,
		args:        []argDecl{reviewArg},
		examples:    []example{{"shit wait " + exampleReview, "return once the review has comments you haven't read"}}},
	{name: "threads", summary: "print a review's threads, marking its comments read", run: runThreads,
		description: "Prints the review's threads, or only the given one, with the passage each is about and its comments,\n" +
			"and marks the owner's comments printed as read.",
		args: []argDecl{reviewArg, {name: "thread", description: "the number of the only thread to print", optional: true}},
		examples: []example{
			{"shit threads " + exampleReview, "print every thread of the review"},
			{"shit threads " + exampleReview + " 3", "print its thread 3"},
		}},
	{name: "comment", summary: "open a thread on a passage of a review's doc", run: runComment,
		description: commentDescription,
		args: []argDecl{reviewArg,
			{name: "quote", description: "the passage, as the doc file's markdown source has it"},
			{name: "text", description: "the thread's first comment, as markdown"}},
		flags: []flagDecl{
			stringFlag("line", "n", "", "a line of the file, counted from 1, that the passage is on, when the quote occurs more than once"),
			stringFlag("file", "path", "", "the file the passage is in, from the project's root, ~/… or absolute; the shared doc when unset"),
		},
		examples: []example{
			{"shit comment " + exampleReview + ` "**Redis**" "Postgres instead? It's already deployed."`, "open a thread on the only **Redis** in the doc"},
			{"shit comment --line 42 " + exampleReview + ` "Redis" "Is this the cache or the queue?"`, "open one on the Redis on line 42"},
			{"shit comment --file internal/cache.go " + exampleReview + ` "ttl := 5 * time.Minute" "Long enough?"`, "open one on a line of internal/cache.go"},
			{"shit comment " + exampleReview + ` "## Retries" "Same budget as [thread 15](shit:thread/15)?"`, "link thread 15 in the new thread"},
			{"shit comment " + exampleReview + ` "## Retries" "As in [your choice](shit:comment/412)?"`, "link comment 412 in it"},
			{"shit comment " + exampleReview + ` "## Retries" 'Enough, with [the budget](shit:passage "at most 3 attempts")?'`, "link a passage of the doc in it"},
		}},
	{name: "reply", summary: "reply in a review's thread", run: runReply,
		description: replyDescription,
		args:        []argDecl{reviewArg, threadArg, {name: "text", description: "the reply, as markdown"}},
		examples: []example{
			{"shit reply " + exampleReview + ` 3 "Done: the intro is shorter now."`, "reply in its thread 3"},
			{"shit reply " + exampleReview + ` 3 "As [thread 15](shit:thread/15) settled."`, "link thread 15 in the reply"},
			{"shit reply " + exampleReview + ` 3 "Like [your choice](shit:comment/412)."`, "link comment 412 in the reply"},
			{"shit reply " + exampleReview + ` 3 'Capped the [retry budget](shit:passage "at most 3 attempts").'`, "link a passage of the doc in the reply"},
		}},
	{name: "resolve", summary: "resolve a review's thread", run: runResolve,
		description: "Resolves the thread as the agent.",
		args:        []argDecl{reviewArg, threadArg},
		examples:    []example{{"shit resolve " + exampleReview + " 3", "resolve its thread 3"}}},
	{name: "finish", summary: "delete a review you're done with", run: runFinish,
		description: "Deletes the review, with its versions, threads and comments, once you're done with it. Refused while\n" +
			"it has comments you haven't read.",
		args: []argDecl{reviewArg},
		flags: []flagDecl{{name: discardGuestComments, def: false,
			description: "finish although guests' comments wait for the owner to send them to you, deleting them; only once the owner agreed"}},
		examples: []example{{"shit finish " + exampleReview, "delete the review"}}},
	{name: "hook", summary: "run a harness's hook, as its integration configures it", run: runHook,
		description: "Reads the hook's input on stdin and answers on stdout. Only integrations run it, and it never starts a\n" +
			"daemon, since with none running no review is open.",
		args: []argDecl{
			{name: "harness", description: "the harness whose hook it is: " + harnessNames()},
			{name: "hook", description: "the hook, as the harness's integration names it"},
		},
		// An integration's arguments this shit can't take are an older plugin's (cantServeHook).
		badArgs:  func() error { return cantServeHook("") },
		examples: []example{{"shit hook claude-code stop", "answer Claude Code's Stop hook, read on stdin"}}},
	{name: "daemon", summary: "manage the daemon", sub: []command{
		{name: "run", summary: "run the daemon in the foreground until interrupted or shut down", run: runDaemonRun,
			description: daemonRunDescription,
			flags:       []flagDecl{stringFlag("config", "file", "", "the config file of a daemon to run beside the default one")},
			examples: []example{
				{"shit daemon run", "run the default daemon in the foreground"},
				{"shit daemon run --config dev/shit.toml", "run another daemon beside it, from dev/shit.toml"},
			}},
		{name: "status", summary: "tell whether a daemon runs, and its version, without starting one", run: runDaemonStatus,
			examples: []example{{"shit daemon status", "print whether the daemon runs, and its version"}}},
		{name: "stop", summary: "stop the running daemon", run: runDaemonStop,
			examples: []example{{"shit daemon stop", "stop the daemon, if one runs"}}},
	}, examples: []example{{"shit daemon status", "print whether the daemon runs, and its version"}}},
	{name: "reset", summary: "start over: delete what shit keeps, as a new installation", run: runReset,
		description: resetDescription,
		flags: []flagDecl{
			// The full list as the default, since an absent flag and an empty one parse the same.
			stringFlag("only", "parts", strings.Join(resetParts, ","), "the parts to delete, comma-separated: "+strings.Join(resetParts, ", ")),
			boolFlag("yes", false, `go on without asking for "reset" to be typed, as needed without a terminal`),
		},
		examples: []example{
			{"shit reset", `delete everything shit keeps and its harness setups, once you type "reset"`},
			{"shit reset --only data,logs --yes", "delete the reviews, the paired browsers and the logs without asking"},
		}},
	{name: "uninstall", summary: "remove shit, its data and its harness setups", run: runUninstall,
		description: uninstallDescription,
		flags:       []flagDecl{boolFlag("yes", false, `go on without asking for "uninstall" to be typed, as needed without a terminal`)},
		examples: []example{
			{"shit uninstall", `remove shit and everything it keeps and set up, once you type "uninstall"`},
			{"shit uninstall --yes", "remove them without asking"},
		}},
	{name: "data", summary: "go back to the copy of the daemon's data taken before an upgrade", sub: []command{
		{name: "restore", summary: "stop the daemon and restore the copy of its data taken before the last upgrade", run: runDataRestore,
			description: dataRestoreDescription,
			flags: []flagDecl{
				boolFlag("delete", false, "remove the database it replaces instead of moving it aside in the data dir"),
				boolFlag("yes", false, `go on without asking for "restore" to be typed, as needed without a terminal`),
			},
			examples: []example{
				{"shit data restore", `restore the copy taken before the last upgrade, once you type "restore"`},
				{"shit data restore --yes --delete", "restore it without asking, deleting the database it replaces"},
			}},
	}, examples: []example{{"shit data restore", `restore the copy taken before the last upgrade, once you type "restore"`}}},
}

// connectTimeout bounds how long a command waits for the daemon it started to answer.
const connectTimeout = 10 * time.Second

// daemonSocket is the socket of the daemon commands talk to: SHIT_DAEMON's when it is set and not empty,
// else the default daemon's. other tells it is SHIT_DAEMON's, a daemon started by hand and never on
// demand.
func daemonSocket() (path string, other bool) {
	if p := os.Getenv("SHIT_DAEMON"); p != "" {
		return p, true
	}
	return socket.Path(), false
}

// connect returns a client of a daemon of this CLI's version, starting the default one if needed. Every
// command that needs the daemon goes through it.
func connect(ctx context.Context) (*api.ClientWithResponses, error) {
	return connectTo(ctx, false)
}

// connectAny is connect accepting a daemon of any version, which it never stops.
func connectAny(ctx context.Context) (*api.ClientWithResponses, error) {
	return connectTo(ctx, true)
}

func connectTo(ctx context.Context, anyVersion bool) (*api.ClientWithResponses, error) {
	path, other := daemonSocket()
	return connectSocket(ctx, path, other, anyVersion)
}

// connectSocket is connectTo for the daemon on path, a daemon other than the default one when other,
// which it never starts.
func connectSocket(ctx context.Context, path string, other, anyVersion bool) (*api.ClientWithResponses, error) {
	want := version.Version
	if anyVersion {
		want = ""
	}
	if other {
		return daemonclient.Reach(ctx, path, want)
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	logPath, err := daemonclient.LogPath()
	if err != nil {
		return nil, err
	}
	return daemonclient.Connect(ctx, daemonclient.Options{
		SocketPath: path,
		Version:    version.Version,
		AnyVersion: anyVersion,
		Spawn:      daemonclient.Detached(exe, logPath),
		Timeout:    connectTimeout,
		LogPath:    logPath,
	})
}

func run(ctx context.Context, stdout io.Writer, args []string) error {
	// The version alone, never asking a daemon: what installing checks.
	if len(args) == 1 && args[0] == "--version" {
		_, err := fmt.Fprintf(stdout, "shit %s\n", version.String())
		return err
	}
	err := dispatch(ctx, stdout, "shit", command{name: "shit", sub: commands}, args)
	// An integration's command this shit can't parse is an older copy's, in a session that hasn't
	// restarted since an upgrade: the restart warning rather than a bare usage error.
	var u usageError
	if harness := os.Getenv(integrations.HarnessEnv); harness != "" && errors.As(err, &u) {
		return errors.New(agents.RestartWarning("", version.Version, harness, cmdline.Self()))
	}
	return err
}

// dispatch runs c, the command at path, with args: the subcommand its first argument names, the help
// that `help`, -h or --help ask for, or c itself.
func dispatch(ctx context.Context, stdout io.Writer, path string, c command, args []string) error {
	if c.sub != nil && len(args) > 0 {
		if args[0] == "help" {
			return runHelp(stdout, path, c, args[1:])
		}
		if s, ok := subcommand(c, args[0]); ok {
			return dispatch(ctx, stdout, path+" "+s.name, s, args[1:])
		}
		// Else it is a flag of c's: one that runs itself takes no arguments (TestDeclarations), and one that
		// doesn't only -h and --help.
		if !strings.HasPrefix(args[0], "-") || c.run == nil && args[0] != "-h" && args[0] != "--help" {
			return unknownCommand(path, c, args[0])
		}
	}
	if c.run == nil {
		if len(args) == 0 {
			return usageError{"missing command\n\n" + groupUsage(path, c)}
		}
		_, err := io.WriteString(stdout, help(path, c))
		return err
	}
	v, err := parse(path, c, args)
	if errors.Is(err, errHelp) {
		_, err := io.WriteString(stdout, help(path, c))
		return err
	}
	if err != nil && c.badArgs != nil {
		return c.badArgs()
	}
	if err != nil {
		return err
	}
	return c.run(ctx, stdout, v)
}

// runHelp prints the help of the command that names lead to from c, the command at path.
func runHelp(stdout io.Writer, path string, c command, names []string) error {
	for _, name := range names {
		s, ok := subcommand(c, name)
		if !ok {
			return unknownCommand(path, c, name)
		}
		path, c = path+" "+s.name, s
	}
	_, err := io.WriteString(stdout, help(path, c))
	return err
}

func subcommand(c command, name string) (command, bool) {
	for _, s := range c.sub {
		if s.name == name {
			return s, true
		}
	}
	return command{}, false
}

func unknownCommand(path string, c command, name string) error {
	if c.sub == nil {
		return usageError{fmt.Sprintf("unknown command %q: %s has no subcommands", name, path)}
	}
	return usageError{fmt.Sprintf("unknown command %q\n\n%s", name, groupUsage(path, c))}
}

type usageError struct{ msg string }

func (e usageError) Error() string { return e.msg }

func runVersion(ctx context.Context, stdout io.Writer, _ values) error {
	if _, err := fmt.Fprintf(stdout, "cli %s\n", version.String()); err != nil {
		return err
	}
	path, _ := daemonSocket()
	v, running, err := daemonclient.Status(ctx, path)
	if err != nil || !running {
		return err
	}
	if _, err := fmt.Fprintf(stdout, "daemon %s\n", version.Format(v.Version, v.Commit)); err != nil {
		return err
	}
	_, err = io.WriteString(stdout, latestLine(v.Update))
	return err
}

// runConfig prints the config of the daemon commands talk to, which only the daemon reads.
func runConfig(ctx context.Context, stdout io.Writer, _ values) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	res, err := c.GetConfigWithResponse(ctx)
	if err != nil {
		return err
	}
	if res.JSON200 == nil {
		return fmt.Errorf("config: %s", res.Status())
	}
	cfg := res.JSON200
	v, err := c.GetVersionWithResponse(ctx)
	if err != nil {
		return err
	}
	if v.JSON200 == nil {
		return fmt.Errorf("version: %s", v.Status())
	}
	file := cfg.File
	if !cfg.FileFound {
		file = fmt.Sprintf("no file at %s, defaults", cfg.File)
	}
	_, err = fmt.Fprintf(stdout, "%-12s %s\n%-12s %s\n%-12s %s\n%s%-12s %s\n%-12s %s\n%-12s %s\n%-12s %s\n%-12s %s\n",
		"config", file, "data", cfg.DataDir, "socket", cfg.Socket, transportLines(*cfg),
		"update", updateLine(cfg.UpdateCheck, v.JSON200.Update), "edits", editsLine(cfg.AgentMergesConflicts),
		"name", nameLine(cfg.OwnerName), "joining", joiningLine(cfg.ApproveGuests), "guests", guestsLine(cfg.SendGuestComments))
	if err != nil {
		return err
	}
	for _, k := range cfg.IgnoredKeys {
		if _, err := fmt.Fprintf(stdout, "%-12s ignoring key %q, which this version doesn't know\n", "warning", k); err != nil {
			return err
		}
	}
	// connect reached a daemon of this version.
	for _, line := range refreshLines(cfg.Refresh, version.Version) {
		if _, err := fmt.Fprintf(stdout, "%-12s %s\n", "refresh", line); err != nil {
			return err
		}
	}
	_, err = io.WriteString(stdout, filesSection(cfg.Files, cfg.File))
	return err
}

// filesSection prints the [files] settings in use, a key a line, as the config file at file writes them.
func filesSection(f api.FilesConfig, file string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\n%-12s which files a review opens, changed from the terminal only, in %s\n", "files", file)
	for _, kv := range []struct {
		key   string
		value any
	}{{"open", f.Open}, {"ask", f.Ask}, {"open_outside", f.OpenOutside}, {"allow", f.Allow}} {
		// A bool or a []string, which it always writes.
		literal, _ := config.Literal(kv.value)
		fmt.Fprintf(&b, "files.%s = %s\n", kv.key, literal)
	}
	return b.String()
}

// editsLine says who settles a conflict between the owner's edit and the doc's changes.
func editsLine(agentMerges bool) string {
	if agentMerges {
		return "the agent merges conflicts (edits.agent_merges_conflicts = true)"
	}
	return "the owner merges conflicts by hand (edits.agent_merges_conflicts = false)"
}

// nameLine is the name the people the owner shares a review with see.
func nameLine(name string) string {
	shown := name
	if name == "" {
		shown = "none"
	}
	// A string, which it always writes.
	literal, _ := config.Literal(name)
	return fmt.Sprintf("%s, used only in the reviews you share (%s = %s)", shown, config.OwnerName, literal)
}

// joiningLine says who gets into the reviews the owner shares.
func joiningLine(asks bool) string {
	who := "you're asked about each person who opens the link of a review you share"
	if !asks {
		who = "anyone with the link of a review you share gets in without asking you"
	}
	return fmt.Sprintf("%s (%s = %v)", who, config.ApproveGuests, asks)
}

// guestsLine says when the agent gets what the guests of the reviews the owner shares write.
func guestsLine(onArrival bool) string {
	when := "once you send them"
	if onArrival {
		when = "as they arrive, unchecked"
	}
	return fmt.Sprintf("the agent gets their comments %s (%s = %v)", when, config.SendGuestComments, onArrival)
}

// settingsHelp explains each setting of the config file, as the config package declares it.
func settingsHelp() string {
	var b strings.Builder
	b.WriteString("These are the settings of its config file, with their values written as in the file. `shit config` prints\n" +
		"where the file is.")
	for _, group := range []struct {
		title    string
		settings []config.SettingHelp
		example  func(config.SettingHelp) string
	}{
		{"`shit config set` changes these, and the daemon uses them at once. A paired browser may change them too:",
			config.BrowserSettingsHelp(), setExample},
		{"`shit config set` changes these, and the daemon uses them at once. A list replaces the one the setting had.\n" +
			"Only the terminal changes these, never a paired browser:", config.TerminalSettingsHelp(), setExample},
		{"Only the config file changes these: write their lines in it, and the daemon uses them from its next start.\n" +
			config.FilePlacement, config.FileSettingsHelp(), linesExample},
	} {
		fmt.Fprintf(&b, "\n\n%s", group.title)
		for _, s := range group.settings {
			value := " = " + s.Default + " (default)"
			if s.Default == "" {
				value = " (no default without a home directory)"
			}
			fmt.Fprintf(&b, "\n\n  %s%s\n      Takes %s.\n      %s%s",
				s.Name, value, s.Takes, strings.ReplaceAll(s.About, "\n", "\n      "), group.example(s))
		}
	}
	return b.String()
}

// setExample is a setting's example in its help, as a command to copy, or empty when it has none.
func setExample(s config.SettingHelp) string {
	var b strings.Builder
	for _, e := range settingExamples([]config.SettingHelp{s}) {
		fmt.Fprintf(&b, "\n      Example: %s\n          %s", e.line, e.does)
	}
	return b.String()
}

// linesExample is setExample for a setting only the config file changes, as the lines to write in it.
func linesExample(s config.SettingHelp) string {
	return fmt.Sprintf("\n      Example: %s\n\n          %s", s.ExampleDoes, strings.ReplaceAll(s.ExampleLines, "\n", "\n          "))
}

// settingExamples are the settings' examples as commands to copy, skipping a setting without one.
func settingExamples(settings []config.SettingHelp) []example {
	var out []example
	for _, s := range settings {
		if s.Example != "" {
			out = append(out, example{"shit config set " + s.Name + " " + cmdline.Quote(s.ExampleArg), s.ExampleDoes})
		}
	}
	return out
}

// runConfigSet saves a setting of either kind in the daemon's config, which uses it at once.
func runConfigSet(ctx context.Context, stdout io.Writer, v values) error {
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	name, value := v.arg("name"), v.arg("value")
	res, err := c.SetSettingWithResponse(ctx, name, api.SetSettingRequest{Value: value})
	if err != nil {
		return err
	}
	if res.JSON422 != nil {
		return errors.New(res.JSON422.Message)
	}
	if res.JSON200 == nil {
		return fmt.Errorf("config set: %s", res.Status())
	}
	_, err = fmt.Fprintf(stdout, "%s = %s, saved in %s\n", name, res.JSON200.Value, res.JSON200.File)
	return err
}

// transportLines say how browsers reach the daemon: the loopback port and no relay, or the relay and
// whether the instance is registered with it, with the relay's reason when it refused it.
func transportLines(cfg api.DaemonConfig) string {
	if cfg.Transport != api.DaemonConfigTransportRelay || cfg.Relay == nil {
		port := "?"
		if cfg.Port != nil {
			port = strconv.Itoa(*cfg.Port)
		}
		return fmt.Sprintf("%-12s %s\n%-12s none\n", "port", port, "relay")
	}
	r := cfg.Relay
	state := "connected"
	if !r.Connected {
		state = "not connected"
		if r.Refusal != nil {
			state += ": " + *r.Refusal
		}
	}
	return fmt.Sprintf("%-12s %s, %s\n", "relay", r.Url, state)
}

// refreshLines say what the daemon's latest refresh of its integrations to version did, a line each.
func refreshLines(r api.IntegrationsRefresh, version string) []string {
	if r.Running {
		return []string{"running"}
	}
	var lines []string
	for _, s := range r.Setups {
		lines = append(lines, refreshed(s, version))
	}
	if r.Error != nil {
		lines = append(lines, "failed, tried again at the next start or setup: "+*r.Error)
	}
	if lines == nil {
		return []string{"nothing to update"}
	}
	return lines
}

func runDaemonStatus(ctx context.Context, stdout io.Writer, _ values) error {
	path, _ := daemonSocket()
	v, running, err := daemonclient.Status(ctx, path)
	if err != nil {
		return err
	}
	if !running {
		_, err = io.WriteString(stdout, "not running\n")
		return err
	}
	_, err = fmt.Fprintf(stdout, "running, version %s\n", version.Format(v.Version, v.Commit))
	return err
}

func runDaemonStop(ctx context.Context, stdout io.Writer, _ values) error {
	path, _ := daemonSocket()
	stopped, err := daemonclient.Stop(ctx, path)
	if err != nil {
		return err
	}
	if !stopped {
		_, err = io.WriteString(stdout, "not running\n")
		return err
	}
	_, err = io.WriteString(stdout, "stopped\n")
	return err
}

const daemonRunDescription = `Runs a daemon in the foreground until interrupted or shut down, logging to stderr. Without --config, it
is the default daemon, which commands start on demand, with the config file in your config dir if there
is one. With --config, it runs from that file beside the default daemon, on <data_dir>/daemon.sock, and
commands reach it when SHIT_DAEMON names that socket.`

func runDaemonRun(ctx context.Context, stdout io.Writer, v values) error {
	file := v.flagString("config")
	if file == "" {
		cfg, err := config.LoadDefault()
		if err != nil {
			return err
		}
		return runDaemon(ctx, stdout, cfg, true)
	}
	cfg, err := config.Load(file)
	if err != nil {
		return err
	}
	def, err := config.DefaultDataDir()
	if err != nil {
		return err
	}
	if filepath.Clean(cfg.DataDir) == filepath.Clean(def) {
		return fmt.Errorf("%s: data_dir is the default daemon's data dir %s: name another one", cfg.File, def)
	}
	return runDaemon(ctx, stdout, cfg, false)
}

// runDaemon runs a daemon with the settings in cfg until ctx is done or it is shut down: the default
// daemon on the default socket, or another on the socket in its data dir, which it prints to stdout
// once it serves.
func runDaemon(ctx context.Context, stdout io.Writer, cfg config.Config, isDefault bool) error {
	socketPath := socket.Path()
	if !isDefault {
		socketPath = filepath.Join(cfg.DataDir, "daemon.sock")
	}
	grace, err := agents.GraceFromEnv(os.Getenv)
	if err != nil {
		return err
	}
	ws, err := loopback.New(cfg.Port, web.Dist())
	if err != nil {
		return err
	}
	// Links name the relay's origin, or the loopback server's once it has started.
	origin := ws.Origin
	if cfg.Relay != "" {
		origin = func() string { return cfg.Relay }
	}
	// Set when the store starts, after the endpoints are mounted, so they and the links read it when called.
	var instanceID string
	id := func() string { return instanceID }
	router := appapi.NewRouter()
	guests := appapi.NewGuestRouter()
	conns := newConnections(router, guests)
	ws.Handle(webserver.ChannelPattern, webserver.ForInstance(id, connections.WebSocket(conns.Serve)))
	ws.Handle(webserver.InstancePattern, webserver.Instance(id))
	// Browsers show the name to the owner as plain text; an instance without one still pairs them.
	name, _ := os.Hostname()
	pair := pairing.New(name, func(fragment string) string { return webserver.PairURL(origin(), fragment) })
	ws.Handle(webserver.PairingPattern, webserver.ForInstance(id, connections.WebSocketFrom(pair.Serve)))
	live := config.NewLive(cfg)
	// The approval page is on the app's port, or with a relay, which starts no loopback server, on a port
	// of its own open while a request waits.
	accessOrigin := ws.Origin
	var accessPort *loopback.AccessPort
	reviewOpts := []reviews.Option{reviews.WithAccessURL(func(request string) string { return webserver.AccessURL(accessOrigin(), request) })}
	if cfg.Relay != "" {
		accessPort = loopback.NewAccessPort()
		accessOrigin = accessPort.Origin
		reviewOpts = append(reviewOpts, reviews.WithAccessWaiting(accessPort.Waiting))
	}
	// Set below, before anything is served.
	var rc *relay.Client
	reviewOpts = append(reviewOpts, reviews.WithSharing(reviews.Sharing{
		Link: func(fragment string) string { return webserver.JoinURL(origin(), fragment) },
		Relay: func() (has, joins bool) {
			if rc == nil {
				return false, false
			}
			return true, rc.State().Joins
		},
	}))
	svc := newReviews(live, func(handle string) string { return webserver.ReviewURL(origin(), id(), handle) }, appapi.NewBus(conns), reviewOpts...)
	conns.OnSharingEnded(svc.SharingEnded)
	pair.OnPaired(svc.BrowserPaired)
	accessPage := loopback.NewAccessPage(svc, live.Path)
	if accessPort != nil {
		accessPort.Serve(accessPage)
	} else {
		ws.ServeAccess(accessPage)
	}
	joins := joining.New(svc)
	if cfg.Relay != "" {
		// The registry reads the instance key and the paired browsers when asked, once the store is open.
		rc = relay.NewClient(cfg.Relay, conns.Answer, joins.Check, serveRelayed(conns, pair, joins))
	}
	agentConns := agents.New(grace, svc.EndAgentReviews)
	// The default daemon's plugin sets SHIT_DAEMON empty, so it reaches the default daemon wherever it runs.
	pluginSocket := ""
	if !isDefault {
		pluginSocket = socketPath
	}
	ints := integrations.NewService(filepath.Join(cfg.DataDir, "integrations"), harnesses, pluginSocket, cfg.DataDir, version.Version)
	opts := []daemon.Option{daemon.WithConfig(live, isDefault, ws.Port),
		daemon.WithReviews(svc), daemon.WithPairings(pair), daemon.WithAccess(svc), daemon.WithDevices(conns), daemon.WithAgents(agentConns),
		daemon.WithIntegrations(ints), daemon.WithExecutable(cmdline.Executable(), isDefault)}
	// A nil *Checker isn't a nil Updates.
	var updates daemon.Updates
	checker := updateChecker(cfg)
	if checker != nil {
		updates = checker
	}
	opts = append(opts, daemon.WithUpdates(version.Channel, updates))
	if rc != nil {
		opts = append(opts, daemon.WithRelay(rc))
	}
	d := daemon.New(socketPath, version.Version, opts...)
	var st *store.Store
	d.Register(storeHook(store.Path(cfg.DataDir), svc, &st, &instanceID))
	registerAPI(router, svc, func() *store.Store { return st }, live)
	registerGuestAPI(guests, svc)
	// Loopback has no relay to send notifications through, so it sends none.
	if rc != nil {
		notifier := push.NewNotifier(svc, rc, func() *store.Store { return st }, id)
		// Registered after the store, so it stops before it.
		d.Register(daemon.Hook{Name: "notifications", Stop: notifier.Stop})
	}
	// The connections a previous daemon knew get the grace period to attach to this one.
	d.Register(daemon.Hook{
		Name: "agents",
		Start: func(ctx context.Context) error {
			open, err := svc.AgentsWithOpenReviews(ctx)
			agentConns.Open(open)
			return err
		},
		Stop: agentConns.Close,
	})
	// Registered before the web server or the relay client, so they stop after it: no connection arrives
	// once they are closed.
	d.Register(daemon.Hook{
		Name:  "connections",
		Start: func(ctx context.Context) error { return conns.Open(ctx, st) },
		Stop:  conns.Close,
	})
	d.Register(daemon.Hook{
		Name:  "pairing",
		Start: func(ctx context.Context) error { return pair.Open(ctx, st) },
		Stop:  pair.Close,
	})
	d.Register(daemon.Hook{
		Name: "joining",
		Start: func(ctx context.Context) error {
			key, err := st.InstanceKey(ctx)
			if err != nil {
				return err
			}
			joins.Open(ctx, key)
			return nil
		},
		Stop: joins.Close,
	})
	if rc == nil {
		d.Register(ws.Hook())
	} else {
		d.Register(relayHook(rc, &st))
		d.Register(accessPort.Hook())
	}
	// A new version always means a new daemon, which brings the integrations set up by another to its own.
	d.Register(daemon.Hook{Name: "integrations", Start: ints.Start, Stop: ints.Stop})
	if checker != nil {
		d.Register(backgroundHook("update check", checker.Run))
	}
	if !isDefault {
		// Last, so it is printed once everything else has started.
		d.Register(daemon.Hook{Name: "announce", Start: func(context.Context) error {
			where := "serving " + ws.Origin()
			if cfg.Relay != "" {
				where = "through the relay " + cfg.Relay
			}
			_, err := fmt.Fprintf(stdout, "listening on %s, %s\nuse it with: export SHIT_DAEMON=%s\n", socketPath, where, cmdline.Quote(socketPath))
			return err
		}})
	}
	err = d.Run(ctx)
	if daemonclient.CantWrite(err) {
		return &unwritableError{&socket.BlockedError{Socket: socketPath, Err: err}}
	}
	return err
}

// registerAPI registers every endpoint of the app API on r. st is the store, which they read when called,
// and cfg the config the browser's settings are in.
func registerAPI(r *appapi.Router, svc *reviews.Service, st func() *store.Store, cfg *config.Live) {
	svc.RegisterAPI(r)
	push.RegisterAPI(r, st)
	settings.RegisterAPI(r, cfg)
}

// registerGuestAPI registers on r everything a guest may ask of the daemon: any other method is unknown to
// guests.
func registerGuestAPI(r *appapi.GuestRouter, svc *reviews.Service) {
	svc.RegisterGuestAPI(r)
}

// newConnections is the daemon's registry of connections: owner answers the paired browsers, and guests the
// guests, who reach nothing that isn't on it.
func newConnections(owner *appapi.Router, guests *appapi.GuestRouter) *connections.Registry {
	return connections.New(owner.Serve, connections.WithGuard(owner.Guard), connections.WithGuests(guests))
}

// storeHook opens the store into *st when the daemon starts, creates the instance key on the first run
// and sets *id to its id, hands the store to svc, and runs its sweeps then and every SweepInterval.
func storeHook(path string, svc *reviews.Service, st **store.Store, id *string) daemon.Hook {
	swept := make(chan struct{})
	return daemon.Hook{
		Name: "store",
		Start: func(ctx context.Context) error {
			s, err := store.Open(ctx, path, store.WithReviewsDeleted(svc.ReviewsDeleted))
			if err != nil {
				return err
			}
			key, err := s.InstanceKey(ctx)
			if err != nil {
				return errors.Join(err, s.Close())
			}
			*id = channel.InstanceID(key.PublicKey().Bytes())
			if err := svc.Start(ctx, s); err != nil {
				return errors.Join(err, s.Close())
			}
			*st = s
			go func() {
				defer close(swept)
				t := time.NewTicker(store.SweepInterval)
				defer t.Stop()
				s.RunSweeps(ctx, t.C)
			}()
			return nil
		},
		// The daemon cancels Start's ctx before Stop, which ends the sweeps.
		Stop: func(context.Context) error {
			<-swept
			svc.Stop()
			return (*st).Close()
		},
	}
}

// relayHook keeps the instance whose key *st holds registered with rc's relay while the daemon runs. It
// takes the loopback server's place: the daemon opens no port.
func relayHook(rc *relay.Client, st **store.Store) daemon.Hook {
	return daemon.Hook{
		Name: "relay",
		Start: func(ctx context.Context) error {
			key, err := (*st).InstanceKey(ctx)
			if err != nil {
				return err
			}
			rc.Start(ctx, key)
			return nil
		},
		Stop: rc.Stop,
	}
}

// newReviews is the daemon's reviews service, which reads the owner's settings from live at each use, so a
// change applies at once, and tells the devices of the ones they show.
func newReviews(live *config.Live, link func(handle string) string, bus *appapi.Bus, opts ...reviews.Option) *reviews.Service {
	svc := reviews.New(link, bus, append([]reviews.Option{
		reviews.WithAgentMerges(func() bool { return live.Config().Edits.AgentMergesConflicts }),
		reviews.WithOwnerName(func() string { return live.Config().Owner.Name }),
		reviews.WithAsksOwner(func() bool { return live.Config().Guests.Approve }),
		reviews.WithSendsOnArrival(func() bool { return live.Config().Guests.SendComments }),
		reviews.WithFileRules(func() config.Files { return live.Config().Files }),
		reviews.WithFileSettings(live),
	}, opts...)...)
	tell := map[string]func(context.Context) error{
		config.OwnerName:         svc.OwnerNameChanged,
		config.ApproveGuests:     svc.AsksOwnerChanged,
		config.SendGuestComments: svc.SendsOnArrivalChanged,
	}
	live.OnChange(func(name string) {
		changed, ok := tell[name]
		if !ok {
			return
		}
		// The setting is saved either way, and a device that isn't told now is when it subscribes again.
		if err := changed(context.Background()); err != nil {
			slog.Error("telling devices that a setting changed", "setting", name, "err", err)
		}
	})
	return svc
}

// serveRelayed serves the browsers' connections a relay splices to the instance's dial-backs as loopback
// serves theirs, and the joins, which only a relay carries. The relay checks no Host or Origin for the instance:
// the channel lets in only paired browsers and guests, so the instance trusts nothing about where a socket came
// from.
func serveRelayed(conns *connections.Registry, pair *pairing.Service, joins *joining.Service) relay.Serve {
	return func(kind relay.Kind, c *websocket.Conn, clientIP string) {
		t := connections.RelayedTransport(c)
		var err error
		switch kind {
		case relay.KindChannel:
			err = conns.Serve(t)
		case relay.KindPairing:
			err = pair.Serve(t, clientIP)
		case relay.KindJoin:
			err = joins.Serve(t)
		default:
			c.CloseNow()
		}
		slog.Debug("channel closed", "err", err)
	}
}
