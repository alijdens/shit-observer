// Command notices writes THIRD_PARTY_NOTICES.txt, the licences of the libraries and fonts in shit and shit-relay,
// which a release's archives and its source hold. It fails on a library whose licence isn't accepted (licences.go).
//
// Run it through `make notices`, from the source's root: it reads the list of the npm packages in the web bundles that
// their builds write (web/shippedPackages.ts).
//
// usage: notices [-check]
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"slices"
	"strings"
)

const output = "THIRD_PARTY_NOTICES.txt"

// A library is something others wrote that ships in our binaries.
type library struct {
	name, version string
	url           string
	licence       string   // An SPDX expression: the one it declares, or that of its texts.
	read          []string // The licences its texts are of, for one that declares its own.
	texts         []string
}

func (l library) title() string { return strings.TrimSpace(l.name + " " + l.version) }

func (l *library) setRead(licences []string) {
	l.read = licences
	if l.licence == "" {
		l.licence = expressionOf(licences)
	}
}

func main() {
	check := flag.Bool("check", false, "fail if "+output+" is stale, in place of writing it")
	flag.Parse()
	if err := run(*check); err != nil {
		fmt.Fprintln(os.Stderr, "notices:", err)
		os.Exit(1)
	}
}

func run(check bool) error {
	var libraries []library
	var problems []error
	for _, collect := range []func() ([]library, error){goLibraries, npmLibraries, fonts} {
		found, err := collect()
		libraries = append(libraries, found...)
		problems = append(problems, err)
	}
	if err := errors.Join(problems...); err != nil {
		return err
	}
	want := render(libraries)
	if !check {
		return os.WriteFile(output, []byte(want), 0o644)
	}
	got, err := os.ReadFile(output)
	if err != nil {
		return err
	}
	return compare(string(got), want)
}

func compare(got, want string) error {
	if got == want {
		return nil
	}
	g, w := strings.Split(got, "\n"), strings.Split(want, "\n")
	line := 0
	for line < len(g) && line < len(w) && g[line] == w[line] {
		line++
	}
	return fmt.Errorf("%s is stale from line %d: run `make notices` and commit it", output, line+1)
}

const rule = "================================================================================"

// render writes each different text once, under the libraries that have it.
func render(libraries []library) string {
	slices.SortFunc(libraries, func(a, b library) int {
		return strings.Compare(strings.ToLower(a.title())+"\n"+a.title(), strings.ToLower(b.title())+"\n"+b.title())
	})
	var order []string
	having := map[string][]library{}
	for _, l := range libraries {
		text := strings.Join(l.texts, "\n\n--------\n\n")
		if having[text] == nil {
			order = append(order, text)
		}
		having[text] = append(having[text], l)
	}
	var b strings.Builder
	b.WriteString("The libraries and fonts in shit and shit-relay, the web app they serve included, and their licences.\n" +
		"An older app that shit-relay keeps serving has a file like this one of its own, in its archive in web/kept/archives.\n")
	for _, text := range order {
		b.WriteString("\n" + rule + "\n")
		for _, l := range having[text] {
			fmt.Fprintf(&b, "%s (%s)\n  %s\n", l.title(), describe(l.name, l.licence), l.url)
			if note := notes[l.name]; note != "" {
				fmt.Fprintf(&b, "  %s\n", note)
			}
		}
		b.WriteString(rule + "\n\n" + text + "\n")
	}
	return b.String()
}
