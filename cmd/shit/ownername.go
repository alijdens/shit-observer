package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
)

// gitTimeout is how long setup waits for git to say the owner's name. Tests change it.
var gitTimeout = 2 * time.Second

// nameOwner gives the owner a name for the reviews they share when they have none: git's, else the one they
// type on a terminal; without one, it tells the agent that runs setup to ask them.
// Only sharing needs the name, so not getting one is said and never fails setup.
func nameOwner(ctx context.Context, stdout io.Writer, c *api.ClientWithResponses) error {
	res, err := c.GetConfigWithResponse(ctx)
	if err == nil && res.JSON200 == nil {
		err = errors.New(res.Status())
	}
	if err != nil {
		_, err = fmt.Fprintf(stdout, "Couldn't tell whether you have a name for the reviews you share: %v\n", err)
		return err
	}
	if res.JSON200.OwnerNameSet {
		return nil
	}
	name := gitName(ctx)
	if name == "" {
		in, ok := terminal()
		if !ok {
			_, err := fmt.Fprintf(stdout, "The user has no name set for the reviews they share. Ask them what name they want others to see there, then run `%s`.\n", setNameCommand())
			return err
		}
		if name, err = askName(stdout, in); err != nil {
			return err
		}
		if name == "" {
			_, err := fmt.Fprintf(stdout, "No name set. Set one with `%s`.\n", setNameCommand())
			return err
		}
	}
	if err := saveName(ctx, c, name); err != nil {
		_, err = fmt.Fprintf(stdout, "Couldn't save your name for the reviews you share: %v\n", err)
		return err
	}
	_, err = fmt.Fprintf(stdout, "Your name in reviews you share: %s (change it with %s)\n", name, setNameCommand())
	return err
}

// setNameCommand is the command that sets the owner's name, for whoever reads it to fill in.
func setNameCommand() string {
	return cmdline.Self() + " config set " + config.OwnerName + ` "..."`
}

func saveName(ctx context.Context, c *api.ClientWithResponses, name string) error {
	// Quoted, so quotes that are the name's own stay.
	value, err := config.Literal(name)
	if err != nil {
		return err
	}
	res, err := c.SetSettingWithResponse(ctx, config.OwnerName, api.SetSettingRequest{Value: value})
	switch {
	case err != nil:
		return err
	case res.JSON422 != nil:
		return errors.New(res.JSON422.Message)
	case res.JSON200 == nil:
		return errors.New(res.Status())
	}
	return nil
}

// gitName is the name the user gave git for all their repositories, or empty when git doesn't say one in
// time, or says one the setting doesn't take.
func gitName(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "config", "--global", "user.name")
	// A process git left behind may hold its output open after it is killed.
	cmd.WaitDelay = 100 * time.Millisecond
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	name, err := config.PersonName(string(out))
	if err != nil {
		return ""
	}
	return name
}

// askName asks the owner on their terminal for the name others see, until they give one the setting takes or
// none.
func askName(stdout io.Writer, in io.Reader) (string, error) {
	r := bufio.NewReader(in)
	for {
		if _, err := fmt.Fprint(stdout, "What name do you want others to see in the reviews you share? (Enter to skip): "); err != nil {
			return "", err
		}
		// A terminal closed without an answer reads as an empty one.
		line, _ := r.ReadString('\n')
		name, err := config.PersonName(line)
		if err == nil {
			return name, nil
		}
		if _, err := fmt.Fprintf(stdout, "Type another: %v.\n", err); err != nil {
			return "", err
		}
	}
}
