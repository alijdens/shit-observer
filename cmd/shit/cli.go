package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
)

// A command's declaration: what it takes and how it's used, from which the dispatcher parses its
// arguments, and help is generated. A small layer of our own
// over the flag package, so: no aliases, no environment binding, no flags inherited by subcommands.

// argDecl is a positional argument. Required ones come before optional ones.
type argDecl struct {
	name        string
	description string
	optional    bool
}

// flagDecl is a flag; the type of its default is the flag's type.
type flagDecl struct {
	name        string
	description string
	def         any
	// value names a string flag's value in the usage line: --config <file>.
	value string
}

func boolFlag(name string, def bool, description string) flagDecl {
	return flagDecl{name: name, description: description, def: def}
}

func stringFlag(name, value, def, description string) flagDecl {
	return flagDecl{name: name, description: description, def: def, value: value}
}

// example is a command line, and what it does.
type example struct {
	line string
	does string
}

// values are a declared command's parsed arguments and flags, read by their declared names.
type values struct {
	usage string
	args  map[string]string
	flags map[string]any
	// given holds the flags the command line set, to any value.
	given map[string]bool
}

// arg is the positional argument name, empty when it is optional and wasn't given.
func (v values) arg(name string) string {
	a, ok := v.args[name]
	if !ok {
		panic(fmt.Sprintf("argument %q isn't declared", name))
	}
	return a
}

func (v values) flagBool(name string) bool {
	b, ok := v.flags[name].(bool)
	if !ok {
		panic(fmt.Sprintf("bool flag %q isn't declared", name))
	}
	return b
}

func (v values) flagString(name string) string {
	s, ok := v.flags[name].(string)
	if !ok {
		panic(fmt.Sprintf("string flag %q isn't declared", name))
	}
	return s
}

// usageError is a usage error for a rule the declaration can't express, such as two flags that exclude
// each other.
func (v values) usageError(reason string) error {
	return usageError{reason + "\n\n" + v.usage}
}

// usageLine is c's usage, at path: flags, then positionals, as the flag package parses them.
func usageLine(path string, c command) string {
	var b strings.Builder
	fmt.Fprintf(&b, "usage: %s", path)
	for _, f := range c.flags {
		if f.value != "" {
			fmt.Fprintf(&b, " [--%s <%s>]", f.name, f.value)
		} else {
			fmt.Fprintf(&b, " [--%s]", f.name)
		}
	}
	for _, a := range c.args {
		if a.optional {
			fmt.Fprintf(&b, " [<%s>]", a.name)
		} else {
			fmt.Fprintf(&b, " <%s>", a.name)
		}
	}
	return b.String()
}

// helpFooter ends every list of commands.
const helpFooter = "Run `shit help <command>` for a command's usage, flags and examples.\n"

// groupUsage is the usage of the command at path, c, by its subcommands.
func groupUsage(path string, c command) string {
	var b strings.Builder
	fmt.Fprintf(&b, "usage: %s <command>\n\n", path)
	writeCommands(&b, c.sub)
	return b.String()
}

func writeCommands(b *strings.Builder, cmds []command) {
	width := 0
	for _, c := range cmds {
		width = max(width, len(c.name))
	}
	b.WriteString("commands:\n")
	for _, c := range cmds {
		fmt.Fprintf(b, "  %-*s  %s\n", width, c.name, c.summary)
	}
	b.WriteString(helpFooter)
}

// help is the help of the command at path, c: its summary, usage, description, arguments, flags and
// examples, then its subcommands. A command that only has subcommands lists them.
func help(path string, c command) string {
	var b strings.Builder
	if c.run == nil {
		fmt.Fprintf(&b, "usage: %s <command>\n\n", path)
		if c.summary != "" {
			fmt.Fprintf(&b, "%s\n\n", c.summary)
		}
		if len(c.examples) > 0 {
			writeExamples(&b, c.examples)
			b.WriteString("\n")
		}
		writeCommands(&b, c.sub)
		return b.String()
	}
	fmt.Fprintf(&b, "%s\n\n%s\n", usageLine(path, c), c.summary)
	if c.description != "" {
		fmt.Fprintf(&b, "\n%s\n", c.description)
	}
	if len(c.args) > 0 {
		b.WriteString("\narguments:\n")
		for _, a := range c.args {
			optional := ""
			if a.optional {
				optional = " (optional)"
			}
			fmt.Fprintf(&b, "  <%s>%s\n      %s\n", a.name, optional, a.description)
		}
	}
	if len(c.flags) > 0 {
		b.WriteString("\nflags:\n")
		for _, f := range c.flags {
			value := ""
			if f.value != "" {
				value = " <" + f.value + ">"
			}
			fmt.Fprintf(&b, "  --%s%s (%T, default %#v)\n      %s\n", f.name, value, f.def, f.def, f.description)
		}
	}
	b.WriteString("\n")
	writeExamples(&b, c.examples)
	if c.sub != nil {
		b.WriteString("\n")
		writeCommands(&b, c.sub)
	}
	return b.String()
}

func writeExamples(b *strings.Builder, examples []example) {
	b.WriteString("examples:\n")
	for _, e := range examples {
		fmt.Fprintf(b, "  %s\n      %s\n", e.line, e.does)
	}
}

// errHelp is parse's error for -h and --help, which ask for the command's help.
var errHelp = errors.New("help requested")

// parse parses args by c's declaration. Anything that doesn't fit it is a usage error.
func parse(path string, c command, args []string) (values, error) {
	v := values{usage: usageLine(path, c), args: map[string]string{}, flags: map[string]any{}, given: map[string]bool{}}
	fs := flag.NewFlagSet(path, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	parsed := map[string]any{}
	for _, f := range c.flags {
		switch def := f.def.(type) {
		case bool:
			parsed[f.name] = fs.Bool(f.name, def, "")
		case string:
			parsed[f.name] = fs.String(f.name, def, "")
		default:
			panic(fmt.Sprintf("flag %q has a default of type %T", f.name, f.def))
		}
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return v, errHelp
		}
		return v, v.usageError(err.Error())
	}
	rest := fs.Args()
	for i, a := range c.args {
		switch {
		case i < len(rest):
			v.args[a.name] = rest[i]
		case a.optional:
			v.args[a.name] = ""
		default:
			return v, v.usageError(fmt.Sprintf("missing argument <%s>", a.name))
		}
	}
	if len(rest) > len(c.args) {
		return v, v.usageError(fmt.Sprintf("unexpected argument %q", rest[len(c.args)]))
	}
	for name, p := range parsed {
		switch p := p.(type) {
		case *bool:
			v.flags[name] = *p
		case *string:
			v.flags[name] = *p
		}
	}
	fs.Visit(func(f *flag.Flag) { v.given[f.Name] = true })
	return v, nil
}
