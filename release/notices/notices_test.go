package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const mit = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`

func TestAcceptedLicences(t *testing.T) {
	for _, tt := range []struct {
		library, licence string
		want             bool
		shown            string
	}{
		{"x", "MIT", true, "MIT"},
		{"x", "(MIT AND ISC)", true, "MIT AND ISC"},
		{"x", "MIT AND GPL-3.0", false, "MIT AND GPL-3.0"},
		{"x", "(MPL-2.0 OR Apache-2.0)", true, "MPL-2.0 OR Apache-2.0, used under Apache-2.0"},
		{"x", "MPL-2.0 OR GPL-3.0", false, "MPL-2.0 OR GPL-3.0"},
		{"x", "(MIT OR GPL-3.0) AND GPL-3.0", false, "(MIT OR GPL-3.0) AND GPL-3.0"},
		{"x", "GPL-3.0 AND (0BSD OR MIT OR ISC)", false, "GPL-3.0 AND (0BSD OR MIT OR ISC)"},
		{"elkjs", "EPL-2.0 OR GPL-3.0-or-later", true, "EPL-2.0 OR GPL-3.0-or-later, used under EPL-2.0"},
		{"x", "EPL-2.0", false, "EPL-2.0"},
		{"x", unknown, false, unknown},
		{"x", "", false, ""},
	} {
		if got := allows(tt.library, tt.licence); got != tt.want {
			t.Errorf("allows(%q, %q) = %v", tt.library, tt.licence, got)
		}
		if got := describe(tt.library, tt.licence); got != tt.shown {
			t.Errorf("describe(%q, %q) = %q, want %q", tt.library, tt.licence, got, tt.shown)
		}
	}
}

func TestRecognise(t *testing.T) {
	terms := strings.Repeat("Whoever uses this software in a product must first ask its author for leave to do it. ", 12)
	for _, tt := range []struct {
		name, text string
		list       bool
		want       string
	}{
		{"a licence", "Copyright 2020 A\n\n" + mit, false, "MIT"},
		{"one with terms added", mit + "\n\n" + terms, false, "MIT AND " + unknown},
		{"a list of notices", mit + "\n\n" + terms, true, "MIT"},
		{"one that links another", mit + "\n\nIts docs: https://creativecommons.org/licenses/by/4.0/", false, "MIT"},
		{"a link alone", "https://opensource.org/licenses/MIT", false, unknown},
		{"none", "All rights reserved.", false, unknown},
	} {
		if got := expressionOf(recognise(tt.text, tt.list)); got != tt.want {
			t.Errorf("%s: recognised as %q, want %q", tt.name, got, tt.want)
		}
	}
}

func tree(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, content := range files {
		p := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestNpmLibraries(t *testing.T) {
	root := tree(t, map[string]string{
		"web/node_modules/a/package.json":  `{"name":"a","version":"1.0.0","license":"MIT"}`,
		"web/node_modules/a/LICENSE":       "Copyright A\n\n" + mit,
		"web/node_modules/a/license.js":    "code",
		"web/node_modules/b/package.json":  `{"name":"b","version":"2.0.0"}`,
		"web/node_modules/in/package.json": `{"name":"in","version":"3.0.1","license":"MIT"}`,
		"web/node_modules/in/LICENSE":      "Copyright In 3.0.1\n\n" + mit,
		"texts/b.txt":                      "Copyright B\n\n" + mit,
		"texts/in-3.0.0.txt":               "Copyright In 3.0.0\n\n" + mit,
	})
	found, err := npmFrom(filepath.Join(root, "web"), shipped{
		Packages: []string{"node_modules/a", "node_modules/b", "node_modules/a"},
		// a is already there, and in is installed at another version than the one that ships.
		Inlined:  []string{"a@1.0.0", "in@3.0.0"},
		Comments: map[string][]string{"node_modules/a": {"Copyright A", "Copyright 2001 Someone Else"}},
	}, filepath.Join(root, "texts"), nil)
	if err != nil {
		t.Fatal(err)
	}
	got := render(found)
	for _, want := range []string{
		"a 1.0.0 (MIT)\n", "b 2.0.0 (MIT)\n", "in 3.0.0 (MIT)\n",
		"Copyright A\n", "\n--------\n\nCopyright 2001 Someone Else\n", "Copyright B\n", "Copyright In 3.0.0\n",
	} {
		if n := strings.Count(got, want); n != 1 {
			t.Errorf("the notices hold %q %d times, want once", want, n)
		}
	}
	if strings.Contains(got, "code") {
		t.Error("the notices hold a source file")
	}
}

func TestNpmProblemsNameTheLibrary(t *testing.T) {
	root := tree(t, map[string]string{
		"web/node_modules/gpl/package.json":  `{"name":"gpl","version":"1.0.0","license":"GPL-3.0"}`,
		"web/node_modules/gpl/LICENSE":       "the GPL",
		"web/node_modules/bare/package.json": `{"name":"bare","version":"1.0.0","license":"MIT"}`,
		"web/node_modules/not/package.json":  `{"name":"not","version":"1.0.0","license":"MIT"}`,
		"web/node_modules/not/LICENSE":       "All rights reserved.",
		"texts/gone.txt":                     mit,
	})
	_, err := npmFrom(filepath.Join(root, "web"), shipped{
		Packages: []string{"node_modules/gpl", "node_modules/bare", "node_modules/not"},
		Inlined:  []string{"@s/in@1.0.0"},
	}, filepath.Join(root, "texts"), nil)
	if err == nil {
		t.Fatal("no error")
	}
	for _, want := range []string{
		"gpl 1.0.0 ships and its licence, GPL-3.0, isn't one of those accepted",
		"bare 1.0.0 ships and has no licence text",
		"not 1.0.0 declares the licence MIT and its text reads as unknown",
		"@s/in 1.0.0 ships inside another package: add its licence as " + filepath.Join(root, "texts", "@s+in-1.0.0.txt"),
		"gone.txt is the licence of nothing that ships",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the error is %q, want it to hold %q", err, want)
		}
	}
}

func TestLibrariesCarriedWithoutASign(t *testing.T) {
	carrier := func(version, dependencies string) string {
		return tree(t, map[string]string{
			"web/node_modules/carrier/package.json": `{"name":"carrier","version":"` + version + `","license":"MIT","dependencies":{` + dependencies + `}}`,
			"web/node_modules/carrier/LICENSE":      "Copyright Carrier\n\n" + mit,
			"texts/in.txt":                          "Copyright In\n\n" + mit,
		})
	}
	for _, tt := range []struct {
		name, version, dependencies, want string
	}{
		{"what it carries is listed", "1.0.0", `"in":"^1","@types/x":"^1","debug":"^4"`, ""},
		{"a dependency is nowhere", "1.0.0", `"other":"^1"`, "carrier ships and its dependency other isn't in the bundles by itself"},
		{"an upgrade", "1.0.1", "", "carrier 1.0.1 ships, and what this version carries inside its files isn't known"},
	} {
		root := carrier(tt.version, tt.dependencies)
		found, err := npmFrom(filepath.Join(root, "web"), shipped{Packages: []string{"node_modules/carrier"}},
			filepath.Join(root, "texts"), map[string]map[string][]library{"carrier": {"1.0.0": {{name: "in"}}}})
		if tt.want != "" {
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Errorf("%s: the error is %v, want it to hold %q", tt.name, err, tt.want)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", tt.name, err)
		} else if got := render(found); !strings.Contains(got, "in (MIT)\n") || !strings.Contains(got, "Copyright In\n") {
			t.Errorf("%s: the notices lack it:\n%s", tt.name, got)
		}
	}
}

func TestAFontNeedsItsLicence(t *testing.T) {
	root := tree(t, map[string]string{"frame/Made-400.woff2": ""})
	if _, err := fontsIn(root); err == nil || !strings.Contains(err.Error(), "the font Made ships without its licence") {
		t.Errorf("fontsIn = %v", err)
	}
}

func TestStaleNotices(t *testing.T) {
	if err := compare("a\nb\n", "a\nb\n"); err != nil {
		t.Errorf("compare of the same = %v", err)
	}
	for _, got := range []string{"a\nx\n", "a"} {
		if err := compare(got, "a\nb\n"); err == nil || !strings.Contains(err.Error(), "stale from line 2") {
			t.Errorf("compare(%q) = %v, want stale from line 2", got, err)
		}
	}
}
