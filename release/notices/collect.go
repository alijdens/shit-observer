package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/release/bundles"
)

// The platforms of a release (RELEASE_PLATFORMS in the Makefile): some modules are only in one's build.
var platforms = []string{"linux/amd64", "linux/arm64", "darwin/amd64", "darwin/arm64"}

func goLibraries() ([]library, error) {
	root, err := goCommand(nil, "env", "GOROOT")
	if err != nil {
		return nil, err
	}
	texts, licences, err := readTexts("Go", strings.TrimSpace(root))
	if err != nil {
		return nil, err
	}
	libraries := []library{{name: "Go's standard library and runtime", url: "https://go.dev", licence: expressionOf(licences), texts: texts}}

	type module struct{ Path, Version, Dir string }
	dirs := map[module]map[string]bool{} // Those of the packages that ship, up to the module's own.
	for _, platform := range platforms {
		goos, goarch, _ := strings.Cut(platform, "/")
		out, err := goCommand([]string{"CGO_ENABLED=0", "GOOS=" + goos, "GOARCH=" + goarch},
			"list", "-deps", "-f", `{{with .Module}}{{if not .Main}}{{.Path}}{{"\t"}}{{.Version}}{{"\t"}}{{.Dir}}{{"\t"}}{{$.Dir}}{{end}}{{end}}`,
			"./cmd/shit", "./cmd/shit-relay")
		if err != nil {
			return nil, err
		}
		for line := range strings.Lines(out) {
			f := strings.Split(strings.TrimSpace(line), "\t")
			if len(f) != 4 {
				continue
			}
			m := module{f[0], f[1], f[2]}
			if dirs[m] == nil {
				dirs[m] = map[string]bool{}
			}
			for dir := f[3]; len(dir) >= len(m.Dir); dir = filepath.Dir(dir) {
				dirs[m][dir] = true
			}
		}
	}
	for m, in := range dirs {
		l := library{name: m.Path, version: m.Version, url: "https://pkg.go.dev/" + m.Path + "@" + m.Version}
		var licences []string
		for _, dir := range slices.Sorted(maps.Keys(in)) {
			texts, found, err := readTexts(m.Path, dir)
			if err != nil {
				return nil, err
			}
			l.texts, licences = append(l.texts, texts...), append(licences, found...)
		}
		l.licence = expressionOf(licences)
		libraries = append(libraries, l)
	}
	return checked(libraries)
}

func goCommand(env []string, args ...string) (string, error) {
	cmd := exec.Command("go", args...)
	cmd.Env = append(os.Environ(), env...)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("go %s: %w", args[0], err)
	}
	return string(out), nil
}

// shipped is a bundle's list (web/shippedPackages.ts).
type shipped struct {
	Packages []string
	Inlined  []string
	Comments map[string][]string
}

func npmLibraries() ([]library, error) {
	all := shipped{Comments: map[string][]string{}}
	for _, bundle := range bundles.Names {
		b, err := os.ReadFile("web/shipped/" + bundle + ".json")
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("%w: remove web/dist, web/dist-demo and site/dist, and `make web site` writes it", err)
		}
		if err != nil {
			return nil, err
		}
		var s shipped
		if err := json.Unmarshal(b, &s); err != nil {
			return nil, err
		}
		all.Packages, all.Inlined = append(all.Packages, s.Packages...), append(all.Inlined, s.Inlined...)
		for dir, comments := range s.Comments {
			all.Comments[dir] = append(all.Comments[dir], comments...)
		}
	}
	return npmFrom("web", all, "release/notices/texts", carried)
}

// npmFrom makes the libraries of the packages that ship, installed in web's node_modules, and of those inlined in them,
// which may not be: those the bundles' lists name, and those in carried. The texts of a package that comes without are
// files in textsDir.
func npmFrom(web string, s shipped, textsDir string, carried map[string]map[string][]library) ([]library, error) {
	var problems []error
	libraries := map[string]library{} // By title: a package can be installed twice at one version.
	used := map[string]bool{}
	textOf := func(name, version string) (string, bool) {
		file := textFile(name, version)
		b, err := os.ReadFile(filepath.Join(textsDir, file))
		used[file] = err == nil
		return clean(string(b)), err == nil
	}
	installed := func(dir string) (library, error) {
		l, err := npmPackage(filepath.Join(web, dir))
		if err != nil {
			return l, err
		}
		if len(l.texts) == 0 {
			if text, ok := textOf(l.name, ""); ok {
				l.texts = []string{text}
				l.setRead(recognise(text, false))
			}
		}
		l.texts = append(l.texts, uncredited(l, s.Comments[dir])...)
		return l, nil
	}
	var inside []library
	for _, inlined := range s.Inlined {
		name, version := inlined, ""
		if at := strings.LastIndex(inlined, "@"); at > 0 {
			name, version = inlined[:at], inlined[at+1:]
		}
		inside = append(inside, library{name: name, version: version})
	}
	for _, dir := range s.Packages {
		l, err := installed(dir)
		if err != nil {
			return nil, err
		}
		libraries[l.title()] = l
		in, err := carriedBy(l, carried)
		if err != nil {
			problems = append(problems, err)
		}
		inside = append(inside, in...)
	}
	ships := map[string]bool{}
	for _, l := range slices.Concat(slices.Collect(maps.Values(libraries)), inside) {
		ships[l.name] = true
	}
	for _, dir := range slices.Compact(slices.Sorted(slices.Values(s.Packages))) {
		missing, err := unlisted(filepath.Join(web, dir), ships)
		if err != nil {
			return nil, err
		}
		for _, name := range missing {
			problems = append(problems, fmt.Errorf("%s ships and its dependency %s isn't in the bundles by itself: add it to carried if its code is in the package's files, or else to notShipping (release/notices/carried.go)", strings.TrimPrefix(dir, "node_modules/"), name))
		}
	}
	for _, l := range inside {
		name, version := l.name, l.version
		if l.url == "" {
			l.url = npmURL(name, version)
		}
		if _, ok := libraries[l.title()]; ok {
			continue
		}
		if own, err := installed("node_modules/" + name); err == nil && own.version == version {
			libraries[l.title()] = own
			continue
		}
		text, ok := textOf(name, version)
		if !ok {
			problems = append(problems, fmt.Errorf("%s ships inside another package: add its licence as %s", l.title(), filepath.Join(textsDir, textFile(name, version))))
			continue
		}
		l.texts = []string{text}
		l.setRead(recognise(text, false))
		libraries[l.title()] = l
	}
	files, err := os.ReadDir(textsDir)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		if !used[f.Name()] {
			problems = append(problems, fmt.Errorf("%s is the licence of nothing that ships without one: remove it", filepath.Join(textsDir, f.Name())))
		}
	}
	out, err := checked(slices.Collect(maps.Values(libraries)))
	return out, errors.Join(append(problems, err)...)
}

func textFile(name, version string) string {
	if version != "" {
		name += "-" + version
	}
	return strings.ReplaceAll(name, "/", "+") + ".txt"
}

func npmURL(name, version string) string {
	url := "https://www.npmjs.com/package/" + name
	if version != "" {
		url += "/v/" + version
	}
	return url
}

func npmPackage(dir string) (library, error) {
	b, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return library{}, err
	}
	var p struct{ Name, Version, License string }
	if err := json.Unmarshal(b, &p); err != nil {
		return library{}, fmt.Errorf("%s: %w", dir, err)
	}
	texts, licences, err := readTexts(p.Name, dir)
	if err != nil {
		return library{}, err
	}
	l := library{name: p.Name, version: p.Version, url: npmURL(p.Name, p.Version), licence: p.License, texts: texts}
	if l.name == "vite" {
		// The rest is of the libraries Vite itself runs with, which don't ship.
		licences = nil
		for i, text := range l.texts {
			l.texts[i], _, _ = strings.Cut(text, "\n# Licenses of bundled dependencies")
			l.texts[i] = clean(l.texts[i])
			licences = append(licences, recognise(l.texts[i], false)...)
		}
	}
	l.setRead(licences)
	return l, nil
}

var copyrightLine = regexp.MustCompile(`(?i)copyright.*`)

// uncredited returns the comments with a copyright that the library's own texts don't have.
func uncredited(l library, comments []string) []string {
	var out []string
	own := strings.Join(l.texts, "\n")
	for _, c := range comments {
		if slices.Contains(out, c) {
			continue
		}
		if slices.ContainsFunc(copyrightLine.FindAllString(c, -1), func(line string) bool { return !strings.Contains(own, line) }) {
			out = append(out, clean(c))
		}
	}
	slices.Sort(out)
	return out
}

func fonts() ([]library, error) { return fontsIn("web/src/fonts") }

func fontsIn(dir string) ([]library, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.woff2"))
	if err != nil {
		return nil, err
	}
	more, err := filepath.Glob(filepath.Join(dir, "*", "*.woff2"))
	if err != nil {
		return nil, err
	}
	families := map[string]bool{}
	for _, f := range append(files, more...) {
		family, _, _ := strings.Cut(strings.TrimSuffix(filepath.Base(f), ".woff2"), "-")
		families[family] = true
	}
	var libraries []library
	for _, family := range slices.Sorted(maps.Keys(families)) {
		b, err := os.ReadFile(filepath.Join(dir, family+"-OFL.txt"))
		if err != nil {
			return nil, fmt.Errorf("the font %s ships without its licence: %w", family, err)
		}
		text := clean(string(b))
		url := regexp.MustCompile(`https://github\.com/[\w./-]+`).FindString(text)
		libraries = append(libraries, library{name: family, version: "font", url: url, licence: expressionOf(recognise(text, false)), texts: []string{text}})
	}
	return checked(libraries)
}
