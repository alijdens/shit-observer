package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/release/bundles"
)

// What npm packages carry inside their own files with nothing there to say so (web/shippedPackages.ts finds the rest),
// by the package's name and version: an upgrade fails until someone looks at what the new version carries. Its
// development dependencies and its bundler's configuration are where to look. A library that nothing gives a version for
// has none here.
//
// Nothing finds a package that should be here and isn't, when it doesn't declare what it carries as a dependency.
var carried = map[string]map[string][]library{
	"@upsetjs/venn.js": {"2.0.0": {{name: "fmin", version: "0.0.4"}}},
	"cytoscape":        {"3.35.0": {{name: "gl-matrix"}, {name: "heap"}, {name: "lodash", licence: "MIT"}}},
	"d3-array": {
		"2.12.1": nil, // It imports internmap, in files that don't ship.
		"3.2.5":  {{name: "internmap", version: "2.0.3"}},
	},
	// Java libraries that GWT compiles into it, at the versions in its build.gradle.
	"elkjs": {"0.12.2": {
		{name: "emfgwt", version: "2.12.4", url: "https://github.com/Axellience/emfgwt"},
		{name: "Guava", version: "31.1", url: "https://github.com/google/guava"},
		{name: "GWT", version: "2.13.0", url: "https://github.com/gwtproject/gwt"},
		{name: "org.eclipse.xtext.xbase.lib", version: "2.36.0", url: "https://github.com/eclipse-xtext/xtext"},
	}},
	"roughjs": {"4.6.6": {
		{name: "hachure-fill", version: "0.5.2"},
		{name: "path-data-parser", version: "0.1.0"},
		{name: "points-on-curve", version: "0.2.0"},
		{name: "points-on-path", version: "0.2.1"},
	}},
}

// Dependencies of packages that ship which don't ship themselves, nor inside those packages.
var notShipping = []string{
	// Types alone.
	"@chevrotain/types", "@iconify/types", "micromark-util-types",
	// For Node or a command line.
	"@antfu/install-pkg", "commander", "import-meta-resolve",
	// In a development build, or in the one for Node, and not in the browser's.
	"character-entities", "debug", "dequal", "micromark-util-symbol",
	// For what the app doesn't use.
	"@chevrotain/cst-dts-gen", "cookie", "micromark-extension-gfm-tagfilter", "micromark-util-encode", "set-cookie-parser",
	// It only gathers the d3-* packages, which are listed.
	"d3",
}

// carriedBy returns what a package that ships carries, by hand.
func carriedBy(l library, carried map[string]map[string][]library) ([]library, error) {
	versions, listed := carried[l.name]
	libraries, looked := versions[l.version]
	if listed && !looked {
		return nil, fmt.Errorf("%s ships, and what this version carries inside its files isn't known: look, and add it to carried (release/notices/carried.go)", l.title())
	}
	return libraries, nil
}

// unlisted returns the dependencies of the package in dir that neither ship nor are known not to.
func unlisted(dir string, ships map[string]bool) ([]string, error) {
	b, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return nil, err
	}
	var p struct {
		Name         string
		Dependencies map[string]string
	}
	if err := json.Unmarshal(b, &p); err != nil {
		return nil, fmt.Errorf("%s: %w", dir, err)
	}
	if slices.Contains(bundles.BuildTools, p.Name) {
		return nil, nil
	}
	var out []string
	for name := range p.Dependencies {
		if !ships[name] && !strings.HasPrefix(name, "@types/") && !slices.Contains(notShipping, name) {
			out = append(out, name)
		}
	}
	slices.Sort(out)
	return out, nil
}
