package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/google/licensecheck"
)

// The licences a library that ships may have: they ask for no more than their notice.
var accepted = []string{
	"0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BlueOak-1.0.0", "CC0-1.0", "ISC", "MIT", "MIT-0", "OFL-1.1", "Unlicense",
	publicDomain,
}

const publicDomain = "public domain"

// Other licences, each accepted for one library alone.
var acceptedFor = map[string]string{
	// It asks to say where its source is, which notes does.
	"elkjs": "EPL-2.0",
	// Inside elkjs.
	"emfgwt":                      "EPL-1.0",
	"org.eclipse.xtext.xbase.lib": "EPL-2.0",
}

// What a licence asks to say beside its text.
var notes = map[string]string{
	"elkjs":                       "Its source code is available under the EPL-2.0 at https://github.com/kieler/elkjs, and that of ELK, which it is built from, at https://github.com/eclipse-elk/elk.",
	"emfgwt":                      "The Eclipse Modeling Framework for GWT, inside elkjs. Its source code is available under the EPL-1.0 at https://github.com/Axellience/emfgwt.",
	"org.eclipse.xtext.xbase.lib": "Inside elkjs. Its source code is available under the EPL-2.0 at https://github.com/eclipse-xtext/xtext.",
}

// Texts licensecheck doesn't know, by a phrase of theirs.
var phrases = map[string]string{
	"All of the code and documentation in SQLite has been dedicated to the public": publicDomain,
}

// What the texts of npm packages read as when it isn't what they declare, for those someone read and found right.
var reviewed = map[string]string{
	// It credits the colours it takes from ColorBrewer.
	"d3-scale-chromatic": "Apache-2.0 AND ISC",
	// The EPL-2.0 in markdown.
	"elkjs": unknown,
	// The BSD-2-Clause without the last words of its disclaimer.
	"entities": unknown,
	// The MIT, and a note on what lodash's repo holds beside it.
	"lodash":    "MIT AND " + unknown,
	"lodash-es": "MIT AND " + unknown,
	// The original Markdown's.
	"marked": "BSD-3-Clause AND MIT",
}

// Files of licences for what a library's repo holds and its code doesn't.
var skipped = map[string][]string{
	// The whole module graph's, its tests' included. What ships of it is listed by itself.
	"modernc.org/sqlite": {"LICENSE-3RD-PARTY.md"},
	// The address of a picture.
	"modernc.org/memory": {"LICENSE-LOGO"},
}

var (
	licenceFile = regexp.MustCompile(`(?i)^(un)?(licen[sc]e|copying|copyright)([._-].*)?$`)
	// Files that go with a licence. They hold other texts than licences, so those aren't checked for what they are.
	noticeFile = regexp.MustCompile(`(?i)^(patents|notice|third.?party.?(notices?|licen[sc]es?))([._-].*)?$`)
	source     = regexp.MustCompile(`\.(go|m?[jt]s)$`)
	thirdParty = regexp.MustCompile(`(?i)(3rd|third).?party`)
)

// readTexts returns the texts of the licences and notices in a library's directory, and what the licences are.
func readTexts(name, dir string) (texts, licences []string, err error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil, err
	}
	for _, e := range entries {
		file := e.Name()
		licence := licenceFile.MatchString(file)
		if e.IsDir() || source.MatchString(file) || slices.Contains(skipped[name], file) || !licence && !noticeFile.MatchString(file) {
			continue
		}
		content, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			return nil, nil, err
		}
		text := clean(string(content))
		texts = append(texts, text)
		if licence {
			licences = append(licences, recognise(text, thirdParty.MatchString(file))...)
		}
	}
	return texts, licences, nil
}

func clean(text string) string {
	lines := strings.Split(strings.ReplaceAll(strings.TrimPrefix(text, "\ufeff"), "\r\n", "\n"), "\n")
	for i := range lines {
		lines[i] = strings.TrimRight(lines[i], " \t\f")
	}
	return strings.Trim(strings.Join(lines, "\n"), "\n")
}

const unknown = "unknown"

// recognise names the licences in a text. One that is mostly something else, such as a licence with terms of its own
// added, is unknown, unless the text is a list of others' notices.
func recognise(text string, list bool) []string {
	for phrase, licence := range phrases {
		if strings.Contains(text, phrase) {
			return []string{licence}
		}
	}
	found := licensecheck.Scan([]byte(text))
	var out []string
	for _, m := range found.Match {
		// A link to a licence isn't its text.
		if !m.IsURL {
			out = append(out, m.ID)
		}
	}
	if len(out) == 0 || !list && found.Percent < 75 {
		out = append(out, unknown)
	}
	return out
}

// checkLicence fails unless a library has a text, its licence, an SPDX expression, is accepted, and the text is of it.
func checkLicence(l library) error {
	if len(l.texts) == 0 {
		return fmt.Errorf("%s ships and has no licence text: add its own as %s", l.title(), textFile(l.name, ""))
	}
	if !allows(l.name, l.licence) {
		return fmt.Errorf("%s ships and its licence, %s, isn't one of those accepted (release/notices/licences.go)", l.title(), l.licence)
	}
	if read := expressionOf(l.read); !declares(l.licence, l.read) && reviewed[l.name] != read {
		return fmt.Errorf("%s declares the licence %s and its text reads as %s: if the text is right, add it to reviewed (release/notices/licences.go)", l.title(), l.licence, read)
	}
	return nil
}

// allows evaluates an SPDX expression. One that mixes AND and OR isn't accepted, as it isn't read.
func allows(name, expression string) bool {
	return !slices.ContainsFunc(strings.Split(choice(name, expression), " AND "), func(l string) bool { return !allowsOne(name, l) })
}

func allowsOne(name, licence string) bool {
	return slices.Contains(accepted, licence) || licence != "" && acceptedFor[name] == licence
}

// choice is the licence we take of those an expression offers, or the whole expression when it offers none we accept.
func choice(name, expression string) string {
	expression = bare(expression)
	if strings.Contains(expression, " AND ") {
		return expression
	}
	for _, l := range strings.Split(expression, " OR ") {
		if allowsOne(name, l) {
			return l
		}
	}
	return expression
}

// bare takes off the parentheses around a whole expression.
func bare(expression string) string {
	if inner, ok := strings.CutPrefix(expression, "("); ok {
		if inner, ok = strings.CutSuffix(inner, ")"); ok && !strings.ContainsAny(inner, "()") {
			return inner
		}
	}
	return expression
}

// declares says whether an SPDX expression names each of these licences.
func declares(expression string, licences []string) bool {
	named := regexp.MustCompile(`[\w.+-]+`).FindAllString(expression, -1)
	return !slices.ContainsFunc(licences, func(l string) bool { return !slices.Contains(named, l) })
}

func describe(name, expression string) string {
	expression = bare(expression)
	if taken := choice(name, expression); taken != expression {
		return expression + ", used under " + taken
	}
	return expression
}

// expressionOf is that of a library under all these licences.
func expressionOf(licences []string) string {
	licences = slices.Clone(licences)
	slices.Sort(licences)
	return strings.Join(slices.Compact(licences), " AND ")
}

// checked returns the libraries, or an error naming each one that can't ship as it is.
func checked(libraries []library) ([]library, error) {
	var problems []error
	for _, l := range libraries {
		problems = append(problems, checkLicence(l))
	}
	return libraries, errors.Join(problems...)
}
