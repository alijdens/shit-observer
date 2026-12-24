package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/mcpserver"
	"github.com/alijdens/shit-observer/internal/version"
)

const mcpDescription = `Serves the agent operations as MCP tools over stdin and stdout, for a coding agent's harness to start.
Docs are shared from the session's working directory: --dir, else the harness's MCP roots when it lists
any (the root that holds the doc, or the first), else the directory it runs in. The reviews shared
through it end when it exits.

A harness integration passes its own version, which the agent and the owner are warned about when it
isn't the daemon's, the harness's name, the key of each share_doc call's _meta the harness gives the
session's id in, which labels the reviews shared so the harness's hooks find the session's reviews by
it, and the agent's name, which the owner sees on its comments ("Agent" without one). A harness whose
calls carry no session labels each review from its own hook after the share instead.

A harness that can't wake its agent when a background command exits, but has a command that starts a turn
in a session, passes that command as --wake-command, with --session-meta: a JSON array of its arguments,
run without a shell, where {session} is the session's id and {notice} a fixed text that says which review
has something for the agent, never what a comment says. The server then waits for comments itself, on the
reviews the session's tool calls name, and runs it when some arrive.`

func runMCP(ctx context.Context, stdout io.Writer, v values) error {
	wake, err := wakeCommand(v)
	if err != nil {
		return err
	}
	// Relative to the directory it runs in; harnesses don't all say which that is, so they may pass one.
	wd, err := filepath.Abs(v.flagString("dir"))
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return mcpserver.Run(ctx, &mcp.IOTransport{Reader: os.Stdin, Writer: nopCloser{stdout}}, mcpserver.Options{
		Connect:   forAgent(connect, exe),
		Reconnect: forAgent(connectAny, exe),
		Agent: api.AgentInfo{
			PluginVersion: nonEmpty(v.flagString("plugin-version")),
			Harness:       nonEmpty(v.flagString("harness")),
			AgentName:     nonEmpty(v.flagString("agent-name")),
		},
		SessionMeta: v.flagString("session-meta"),
		WakeCommand: wake,
		WorkingDir:  wd,
		FromRoots:   v.flagString("dir") == "",
		Version:     version.Version,
		Command:     cmdline.Self(),
	})
}

// wakeCommand is --wake-command's arguments, nil without it.
func wakeCommand(v values) ([]string, error) {
	if !v.given["wake-command"] {
		return nil, nil
	}
	flag := v.flagString("wake-command")
	if v.flagString("session-meta") == "" {
		return nil, v.usageError("--wake-command needs --session-meta")
	}
	// Pointers, as a null decodes to an empty string otherwise.
	var args []*string
	if err := json.Unmarshal([]byte(flag), &args); err != nil || slices.Contains(args, nil) {
		return nil, v.usageError("--wake-command takes a JSON array of strings, not '" + flag + "'")
	}
	command := make([]string, len(args))
	for i, a := range args {
		command[i] = *a
	}
	for _, p := range []string{mcpserver.SessionPlaceholder, mcpserver.NoticePlaceholder} {
		if !slices.ContainsFunc(command, func(a string) bool { return strings.Contains(a, p) }) {
			return nil, v.usageError(fmt.Sprintf("--wake-command has no %s in its arguments: %s", p, flag))
		}
	}
	return command, nil
}

// forAgent is connectFn with its error for a SHIT_DAEMON daemon that doesn't run worded for the agent,
// whose tool call fails with it: such a daemon is started by hand, with
// the server's own executable exe rather than whichever shit is on PATH, which may be another version.
func forAgent(connectFn func(context.Context) (*api.ClientWithResponses, error), exe string) func(context.Context) (*api.ClientWithResponses, error) {
	return func(ctx context.Context) (*api.ClientWithResponses, error) {
		c, err := connectFn(ctx)
		if nr := (*daemonclient.NotRunningError)(nil); errors.As(err, &nr) {
			return nil, fmt.Errorf("no S.H.I.T. daemon runs at %s, which SHIT_DAEMON selects: it is a daemon started by hand, so this tool doesn't start it. "+
				"Start it with `%s daemon run --config <its config file>`, which runs in the foreground, or ask the user to, then call this tool again once it runs",
				nr.Socket, exe)
		}
		return c, err
	}
}

func nonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }
