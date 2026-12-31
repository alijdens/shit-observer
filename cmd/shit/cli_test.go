package main

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/version"
)

// dispatchTo runs args among cmds, as shit does among its commands.
func dispatchTo(stdout io.Writer, cmds []command, args []string) error {
	return dispatch(context.Background(), stdout, "shit", command{name: "shit", sub: cmds}, args)
}

// declared is a declared command with one of each kind of argument and flag, which hands the values it
// is run with to got. It returns a usage error of its own when --a and --b are both given.
func declared(got *values) command {
	return command{
		name: "do",
		args: []argDecl{{name: "review"}, {name: "thread", optional: true}},
		flags: []flagDecl{
			boolFlag("yes", false, "go on"),
			boolFlag("a", false, "a"),
			boolFlag("b", true, "b"),
			stringFlag("dir", "path", "here", "where"),
		},
		run: func(_ context.Context, _ io.Writer, v values) error {
			*got = v
			if v.flagBool("a") && !v.flagBool("b") {
				return v.usageError("--a takes --b")
			}
			return nil
		},
	}
}

func TestParse(t *testing.T) {
	for _, tc := range []struct {
		args           []string
		review, thread string
		yes, b         bool
		dir            string
	}{
		{args: []string{"r1"}, review: "r1", b: true, dir: "here"},
		{args: []string{"r1", "3"}, review: "r1", thread: "3", b: true, dir: "here"},
		{args: []string{"--yes", "--b=false", "--dir", "/x", "r1", "3"}, review: "r1", thread: "3", yes: true, dir: "/x"},
		{args: []string{"--dir=", "r1"}, review: "r1", b: true},
		// Flags come before positionals.
		{args: []string{"r1", "--yes"}, review: "r1", thread: "--yes", b: true, dir: "here"},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			var v values
			if err := dispatchTo(io.Discard, []command{declared(&v)}, append([]string{"do"}, tc.args...)); err != nil {
				t.Fatal(err)
			}
			got := []any{v.arg("review"), v.arg("thread"), v.flagBool("yes"), v.flagBool("b"), v.flagString("dir")}
			want := []any{tc.review, tc.thread, tc.yes, tc.b, tc.dir}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("review, thread, yes, b, dir = %q, want %q", got, want)
			}
		})
	}
}

func TestParseUsageErrors(t *testing.T) {
	const usage = "\n\nusage: shit do [--yes] [--a] [--b] [--dir <path>] <review> [<thread>]"
	for _, tc := range []struct {
		args []string
		want string
	}{
		{nil, "missing argument <review>" + usage},
		{[]string{"r1", "3", "4"}, `unexpected argument "4"` + usage},
		{[]string{"--all", "r1"}, "flag provided but not defined: -all" + usage},
		{[]string{"--yes=maybe", "r1"}, `invalid boolean value "maybe" for -yes: parse error` + usage},
		{[]string{"--dir"}, "flag needs an argument: -dir" + usage},
		{[]string{"--a", "--b=false", "r1"}, "--a takes --b" + usage},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			var v values
			err := dispatchTo(io.Discard, []command{declared(&v)}, append([]string{"do"}, tc.args...))
			var u usageError
			if !errors.As(err, &u) || err.Error() != tc.want {
				t.Fatalf("do %q = %v, want the usage error %q", tc.args, err, tc.want)
			}
		})
	}
}

// A command with subcommands runs itself when its first argument names none.
func TestCommandWithSubcommands(t *testing.T) {
	var ran string
	runs := func(name string) func(context.Context, io.Writer, values) error {
		return func(context.Context, io.Writer, values) error {
			ran = name
			return nil
		}
	}
	cmds := []command{{name: "do", run: runs("do"), flags: []flagDecl{boolFlag("all", false, "all")},
		sub: []command{{name: "more", run: runs("more")}}}}
	for _, tc := range []struct {
		args []string
		ran  string
	}{
		{[]string{"do"}, "do"},
		{[]string{"do", "--all"}, "do"},
		{[]string{"do", "more"}, "more"},
	} {
		ran = ""
		if err := dispatchTo(io.Discard, cmds, tc.args); err != nil || ran != tc.ran {
			t.Errorf("%q ran %q, %v; want %q", tc.args, ran, err, tc.ran)
		}
	}
	err := dispatchTo(io.Discard, cmds, []string{"do", "less"})
	if u := (usageError{}); !errors.As(err, &u) || !strings.HasPrefix(err.Error(), `unknown command "less"`) {
		t.Errorf("do less = %v, want an unknown command", err)
	}
}

// badArgs replaces the usage error of arguments that don't fit the declaration, but not the help.
func TestBadArgs(t *testing.T) {
	bad := errors.New("bad")
	cmds := []command{{name: "do", args: []argDecl{{name: "a"}}, badArgs: func() error { return bad },
		run: func(context.Context, io.Writer, values) error { return nil }}}
	for _, args := range [][]string{{"do"}, {"do", "a", "b"}, {"do", "--x", "a"}} {
		if err := dispatchTo(io.Discard, cmds, args); err != bad {
			t.Errorf("%q = %v, want badArgs's error", args, err)
		}
	}
	if err := dispatchTo(io.Discard, cmds, []string{"do", "a"}); err != nil {
		t.Errorf("do a = %v", err)
	}
	var out strings.Builder
	if err := dispatchTo(&out, cmds, []string{"do", "-h"}); err != nil || !strings.HasPrefix(out.String(), "usage: shit do <a>\n") {
		t.Errorf("do -h = %v, printing %q; want its help", err, out.String())
	}
}

// A command's help says what it does, then what each argument and flag is, with its type and default,
// then how it's used.
func TestHelpOfACommand(t *testing.T) {
	var v values
	c := declared(&v)
	c.summary = "do something to a review"
	c.description = "Does something to the review,\nor to one of its threads."
	c.examples = []example{{"shit do r1", "do it to r1"}, {"shit do --yes r1 3", "do it to its thread 3, without asking"}}
	c.args[0].description = "the review"
	c.args[1].description = "one of its threads"
	c.sub = []command{{name: "more", summary: "do more"}, {name: "longer", summary: "do it longer"}}
	want := `usage: shit do [--yes] [--a] [--b] [--dir <path>] <review> [<thread>]

do something to a review

Does something to the review,
or to one of its threads.

arguments:
  <review>
      the review
  <thread> (optional)
      one of its threads

flags:
  --yes (bool, default false)
      go on
  --a (bool, default false)
      a
  --b (bool, default true)
      b
  --dir <path> (string, default "here")
      where

examples:
  shit do r1
      do it to r1
  shit do --yes r1 3
      do it to its thread 3, without asking

commands:
  more    do more
  longer  do it longer
Run ` + "`shit help <command>`" + ` for a command's usage, flags and examples.
`
	if got := help("shit do", c); got != want {
		t.Errorf("help =\n%s\nwant\n%s", got, want)
	}
}

// shit help, -h and --help print the same help at every level: the root and a group list their commands,
// a command prints its own help, and one with subcommands lists them after it.
func TestHelp(t *testing.T) {
	for _, tc := range []struct {
		forms [][]string
		want  []string
	}{
		{[][]string{{"help"}, {"-h"}, {"--help"}},
			[]string{"usage: shit <command>\n\ncommands:\n", "\n  version    print the CLI's version", "\n  daemon     manage the daemon\n", "\n" + helpFooter}},
		{[][]string{{"help", "daemon"}, {"daemon", "-h"}, {"daemon", "--help"}, {"daemon", "help"}},
			[]string{"usage: shit daemon <command>\n\nmanage the daemon\n\nexamples:\n  shit daemon status\n", "\n\ncommands:\n", "\n  status  tell whether", "\n  stop    stop the running daemon\n" + helpFooter}},
		{[][]string{{"help", "data", "restore"}, {"data", "restore", "-h"}, {"data", "restore", "--help"}, {"data", "help", "restore"}},
			[]string{"usage: shit data restore [--delete] [--yes]\n\nstop the daemon and restore", "\nflags:\n  --delete (bool, default false)\n",
				"\nexamples:\n  shit data restore\n"}},
		{[][]string{{"help", "devices"}, {"devices", "-h"}, {"devices", "--help"}, {"devices", "help"}},
			[]string{"usage: shit devices\n\nlist the paired browsers", "\nexamples:\n  shit devices\n", "\ncommands:\n  revoke  unpair", helpFooter}},
		{[][]string{{"help", "devices", "revoke"}, {"devices", "revoke", "-h"}, {"devices", "revoke", "--help"}},
			[]string{"usage: shit devices revoke [--all] [<id>]\n", "\narguments:\n  <id> (optional)\n"}},
	} {
		var first string
		for i, args := range tc.forms {
			var out strings.Builder
			if err := run(context.Background(), &out, args); err != nil {
				t.Fatalf("%q = %v", args, err)
			}
			got := out.String()
			if i == 0 {
				first = got
				for _, want := range tc.want {
					if !strings.Contains(got, want) {
						t.Errorf("%q = %q, want it to say %q", args, got, want)
					}
				}
			} else if got != first {
				t.Errorf("%q = %q, want what %q prints", args, got, tc.forms[0])
			}
		}
	}
}

// The help of shit reply and shit comment teaches the links to a thread, a comment and a passage, with an
// example of each.
func TestHelpTeachesLinks(t *testing.T) {
	for _, cmd := range []string{"reply", "comment"} {
		var out strings.Builder
		if err := run(context.Background(), &out, []string{"help", cmd}); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{linksDescription, `[thread 15](shit:thread/15)`, `[your choice](shit:comment/412)`, "link thread 15 in", "link comment 412 in",
			`(shit:passage "at most 3 attempts")`, "link a passage of the doc in", "within one line", `(shit:passage 'the "hot" path')`, "link the passages you changed", "only when you need the owner there"} {
			if !strings.Contains(out.String(), want) {
				t.Errorf("shit help %s = %q, want it to say %q", cmd, out.String(), want)
			}
		}
	}
}

func TestHelpExplainsDiscardingGuestsComments(t *testing.T) {
	flag := "--" + discardGuestComments
	out, err := runOutput(t, t.Context(), "help", "finish")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out, "usage: shit finish ["+flag+"] <review>\n") || !strings.Contains(out, "\nflags:\n  "+flag+" (bool, default false)\n") {
		t.Errorf("shit help finish = %q, want it to explain %s", out, flag)
	}
}

// shit help config explains every setting, each under who changes it: one shit config set takes with its
// example as a command quoted for the shell, which shit help config set lists too, and one only the config
// file changes with the lines to write.
func TestHelpConfigExplainsTheSettings(t *testing.T) {
	var out strings.Builder
	if err := run(context.Background(), &out, []string{"help", "config"}); err != nil {
		t.Fatal(err)
	}
	browsers, rest, ok := strings.Cut(out.String(), "Only the terminal changes these, never a paired browser:")
	terminals, files, ok2 := strings.Cut(rest, "Only the config file changes these:")
	if !ok || !ok2 {
		t.Fatalf("shit help config = %q, want the terminal's and the file's settings apart", out.String())
	}
	for _, group := range []struct {
		text     string
		settings []config.SettingHelp
		command  bool
	}{{browsers, config.BrowserSettingsHelp(), true}, {terminals, config.TerminalSettingsHelp(), true}, {files, config.FileSettingsHelp(), false}} {
		for _, s := range group.settings {
			want := "\n  " + s.Name + " = " + s.Default + " (default)\n      Takes " + s.Takes + ".\n      " +
				strings.ReplaceAll(s.About, "\n", "\n      ") + "\n"
			if s.Example != "" && group.command {
				want += "      Example: shit config set " + s.Name + " "
			}
			if !strings.Contains(group.text, want) {
				t.Errorf("shit help config = %q, want it to say %q", group.text, want)
			}
		}
	}
	if want := "\n          [update]\n          check = false\n"; !strings.Contains(files, want) {
		t.Errorf("shit help config = %q, want it to show the lines %q", files, want)
	}
	var set strings.Builder
	if err := run(context.Background(), &set, []string{"help", "config", "set"}); err != nil {
		t.Fatal(err)
	}
	const line, does = `shit config set files.ask '[".*"]'`, "ask only for dot files and folders, not AGENTS.md and the like\n"
	if want := "\n      Example: " + line + "\n          " + does; !strings.Contains(terminals, want) {
		t.Errorf("shit help config = %q, want it to say %q", terminals, want)
	}
	if want := "\n  " + line + "\n      " + does; !strings.Contains(set.String(), want) {
		t.Errorf("shit help config set = %q, want it to say %q", set.String(), want)
	}
}

// Help for a command that doesn't exist fails with the commands there are.
func TestHelpOfAnUnknownCommand(t *testing.T) {
	// Else it's the restart warning (TestDeclaredUsageErrorInHarness).
	t.Setenv(integrations.HarnessEnv, "")
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"help", "nosuchcommand"}, "unknown command \"nosuchcommand\"\n\nusage: shit <command>\n\ncommands:\n  version "},
		{[]string{"help", "daemon", "go"}, "unknown command \"go\"\n\nusage: shit daemon <command>\n\ncommands:\n  run "},
		{[]string{"help", "version", "now"}, `unknown command "now": shit version has no subcommands`},
		{[]string{"help", "help"}, `unknown command "help"`},
	} {
		var out strings.Builder
		err := run(context.Background(), &out, tc.args)
		if u := (usageError{}); !errors.As(err, &u) || !strings.HasPrefix(err.Error(), tc.want) || out.Len() > 0 {
			t.Errorf("%q = %v, printing %q; want a usage error starting with %q", tc.args, err, out.String(), tc.want)
		}
	}
}

// An integration's declared command this shit can't parse gets the restart warning, as an undeclared
// one's does (skew_test.go).
func TestDeclaredUsageErrorInHarness(t *testing.T) {
	t.Setenv(integrations.HarnessEnv, "claude-code")
	err := run(context.Background(), io.Discard, []string{"version", "--unknown"})
	if want := agents.RestartWarning("", version.Version, "claude-code", "shit"); err == nil || err.Error() != want {
		t.Errorf("version --unknown = %v, want the restart warning", err)
	}
}

// Every command's help has a summary and an example, and every one that runs says in it what its
// arguments and flags are for, and takes its required arguments first.
func TestDeclarations(t *testing.T) {
	var walk func(path string, cmds []command)
	walk = func(path string, cmds []command) {
		for _, c := range cmds {
			p := path + " " + c.name
			walk(p, c.sub)
			if c.summary == "" || !strings.Contains(help(p, c), "\n\n"+c.summary+"\n") {
				t.Errorf("%s's help has no summary", p)
			}
			if len(c.examples) == 0 || !strings.Contains(help(p, c), "\nexamples:\n  "+c.examples[0].line+"\n") {
				t.Errorf("%s's help has no example", p)
			}
			if c.run == nil {
				if c.sub == nil {
					t.Errorf("%s neither runs nor has subcommands", p)
				}
				continue
			}
			// They would be taken for subcommands.
			if c.sub != nil && len(c.args) > 0 {
				t.Errorf("%s has subcommands and arguments", p)
			}
			for i, a := range c.args {
				if a.description == "" {
					t.Errorf("%s: argument <%s> has no description", p, a.name)
				}
				if i > 0 && c.args[i-1].optional && !a.optional {
					t.Errorf("%s: required argument <%s> comes after an optional one", p, a.name)
				}
			}
			for _, f := range c.flags {
				if f.description == "" {
					t.Errorf("%s: flag --%s has no description", p, f.name)
				}
			}
		}
	}
	walk("shit", commands)
}
