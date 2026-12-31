package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/integrations/antigravity"
	"github.com/alijdens/shit-observer/integrations/claudecode"
	"github.com/alijdens/shit-observer/integrations/codex"
	"github.com/alijdens/shit-observer/integrations/opencode"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
)

// harnesses are the harnesses `shit setup` sets up.
var harnesses = []integrations.Harness{claudecode.Harness{}, opencode.Harness{}, antigravity.Harness{}, codex.Harness{}}

func harnessNames() string {
	var names []string
	for _, h := range harnesses {
		names = append(names, h.Name())
	}
	return strings.Join(names, ", ")
}

const setupDescription = `Sets S.H.I.T. up in a coding agent's harness: the daemon installs its integration, which runs the shit
on your PATH, or the executable of a daemon run with --config. Once per harness and scope, or per project
at a scope tied to one; a daemon of a new version updates the integration itself.

The first setup also asks whether to use the hosted relay, and saves the answer as the config's relay
key. Without a terminal it asks nothing and changes nothing: pass --relay.

With a relay, and no name set for you in the reviews you share, it takes the one git has
(git config --global user.name), or asks for one on a terminal.`

// The relay choices, as --relay and the prompt name them.
const (
	relayHosted = "hosted"
	relayNone   = "none"
)

// relayChoice explains the choice setup asks for: to the owner at a prompt, and to the user through the
// agent that runs setup without a terminal.
const relayChoice = `  hosted  The hosted relay (app.shit.observer) opens reviews from a phone or any other device, and reaches
          an agent on a remote machine or in a cloud sandbox. The channel is end-to-end encrypted, so the
          relay sees only ciphertext.
  none    Reviews open in a browser on this machine only.
`

// relayValue is the config's relay key for a choice.
func relayValue(choice string) string {
	if choice == relayHosted {
		return config.HostedRelay
	}
	return config.NoRelay
}

// runSetup asks the daemon to set the harness up, as the integration comes from the daemon's executable
// and reaches it.
func runSetup(ctx context.Context, stdout io.Writer, v values) error {
	harness := v.arg("harness")
	if !slices.ContainsFunc(harnesses, func(h integrations.Harness) bool { return h.Name() == harness }) {
		return v.usageError(fmt.Sprintf("unknown harness %q", harness))
	}
	choice := v.flagString("relay")
	if choice != "" && choice != relayHosted && choice != relayNone {
		return v.usageError(fmt.Sprintf("--relay is %s or %s, not %q", relayHosted, relayNone, choice))
	}
	wd, err := os.Getwd()
	if err != nil {
		return err
	}
	c, err := connect(ctx)
	if err != nil {
		return err
	}
	c, relay, err := chooseRelay(ctx, stdout, c, harness, choice)
	if err != nil {
		return err
	}
	// No timeout: the harness's tooling may take a while.
	req := api.SetupHarnessJSONRequestBody{Dir: wd}
	if scope := v.flagString("scope"); scope != "" {
		req.Scope = &scope
	}
	res, err := c.SetupHarnessWithResponse(ctx, harness, req)
	if err != nil {
		return err
	}
	var r *api.HarnessSetup
	switch {
	case res.JSON200 != nil:
		r = (*api.HarnessSetup)(res.JSON200)
	case res.JSON404 != nil:
		return v.usageError(res.JSON404.Message)
	case res.JSON422 != nil:
		return fmt.Errorf("setup: %s", res.JSON422.Message)
	default:
		return fmt.Errorf("setup: %s %s", res.Status(), res.Body)
	}
	if r.Changed {
		_, err = fmt.Fprintf(stdout, "Set up the %s integration (%s), version %s: restart your %[1]s sessions to use it.\n", r.Title, describe(r.Target), r.Version)
	} else {
		_, err = fmt.Fprintf(stdout, "The %s integration (%s) is set up already, at version %s.\n", r.Title, describe(r.Target), r.Version)
	}
	if err != nil {
		return err
	}
	for _, n := range r.Notes {
		if _, err := fmt.Fprintln(stdout, n); err != nil {
			return err
		}
	}
	for _, rs := range r.Refreshed {
		if _, err := fmt.Fprintf(stdout, "Also %s.\n", refreshed(rs, r.Version)); err != nil {
			return err
		}
	}
	if relay == config.NoRelay {
		return nil
	}
	return nameOwner(ctx, stdout, c)
}

// describe names a setup to the user, such as "shit@shit, user scope".
func describe(t api.IntegrationTarget) string {
	if t.Project == nil {
		return fmt.Sprintf("%s, %s scope", t.Plugin, t.Scope)
	}
	return fmt.Sprintf("%s, %s scope in %s", t.Plugin, t.Scope, *t.Project)
}

// refreshed says what a refresh to version did to a setup, in a phrase.
func refreshed(r api.RefreshedSetup, version string) string {
	it := fmt.Sprintf("the %s integration (%s)", r.Title, describe(r.Target))
	switch r.Outcome {
	case api.RefreshedSetupOutcomeSkipped:
		return fmt.Sprintf("left %s at its version: it runs %s, which isn't this daemon's executable", it, r.Command)
	case api.RefreshedSetupOutcomeRemoved:
		return fmt.Sprintf("forgot %s, which isn't installed any more: run `%s setup %s` to set it up again", it, cmdline.Self(), r.Harness)
	case api.RefreshedSetupOutcomeFailed:
		msg := ""
		if r.Error != nil {
			msg = *r.Error
		}
		return fmt.Sprintf("failed to update %s to version %s, tried again at the next start or setup: %s", it, version, msg)
	default:
		return fmt.Sprintf("updated %s to version %s: restart your %s sessions to use it", it, version, r.Title)
	}
}

// chooseRelay saves the relay choice in the daemon's config when it needs saving, and restarts the default
// daemon so it uses it: the choice given with --relay, else the owner's answer when the config has no relay
// key. Without a terminal to ask on, it changes nothing and tells the agent running setup what to do. It
// returns the client of the daemon that runs then, and the relay key its config has.
func chooseRelay(ctx context.Context, stdout io.Writer, c *api.ClientWithResponses, harness, choice string) (*api.ClientWithResponses, string, error) {
	res, err := c.GetConfigWithResponse(ctx)
	if err != nil {
		return nil, "", err
	}
	if res.JSON200 == nil {
		return nil, "", fmt.Errorf("config: %s", res.Status())
	}
	cfg := res.JSON200
	running := config.NoRelay
	if cfg.Relay != nil {
		running = cfg.Relay.Url
	}
	if choice == "" {
		if cfg.RelaySet {
			return c, running, nil
		}
		in, ok := terminal()
		if !ok {
			return nil, "", fmt.Errorf(`the relay isn't chosen yet and there is no terminal to ask on, so nothing changed.
Explain this choice to the user:
%s
Recommend the hosted relay, the default, then run `+"`%[3]s setup --relay hosted %[2]s` or `%[3]s setup --relay none %[2]s`", relayChoice, harness, cmdline.Self())
		}
		if choice, err = askRelay(stdout, in); err != nil {
			return nil, "", err
		}
	}
	want := relayValue(choice)
	if cfg.RelaySet && running == want {
		return c, want, nil
	}
	put, err := c.SetRelayWithResponse(ctx, api.SetRelayRequest{Relay: want})
	switch {
	case err != nil:
		return nil, "", err
	case put.JSON422 != nil:
		return nil, "", fmt.Errorf("setup: %s", put.JSON422.Message)
	case put.JSON200 == nil:
		return nil, "", fmt.Errorf("setup: %s %s", put.Status(), put.Body)
	}
	if _, err := fmt.Fprintf(stdout, "Saved relay = %q in %s.\n", want, put.JSON200.File); err != nil {
		return nil, "", err
	}
	if running == want {
		return c, want, nil
	}
	sock, other := daemonSocket()
	if other {
		_, err := fmt.Fprintf(stdout, "The daemon at %s (SHIT_DAEMON) uses it from its next start: `%s daemon run --config <file>`.\n", sock, cmdline.Quote(cmdline.Executable()))
		return c, want, err
	}
	if _, err := daemonclient.Stop(ctx, sock); err != nil {
		return nil, "", fmt.Errorf("restarting the daemon: %w", err)
	}
	if c, err = connect(ctx); err != nil {
		return nil, "", err
	}
	_, err = fmt.Fprintln(stdout, "Restarted the daemon to use it.")
	return c, want, err
}

// askRelay asks the owner on their terminal which transport to use: Enter picks the hosted relay.
func askRelay(stdout io.Writer, in io.Reader) (string, error) {
	r := bufio.NewReader(in)
	if _, err := fmt.Fprintf(stdout, "How do you want to review?\n%s\n", relayChoice); err != nil {
		return "", err
	}
	for {
		if _, err := fmt.Fprintf(stdout, "Use the hosted relay or none? [%s/%s] (%[1]s): ", relayHosted, relayNone); err != nil {
			return "", err
		}
		line, err := r.ReadString('\n')
		if err != nil && line == "" {
			return "", errors.New("no answer, so nothing changed: run `shit setup` again, or pass --relay")
		}
		switch strings.ToLower(strings.TrimSpace(line)) {
		case "", relayHosted:
			return relayHosted, nil
		case relayNone:
			return relayNone, nil
		}
		if _, err := fmt.Fprintf(stdout, "Type %s or %s.\n", relayHosted, relayNone); err != nil {
			return "", err
		}
	}
}
