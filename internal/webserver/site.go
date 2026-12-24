package webserver

import (
	"bufio"
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// headersFile lists the headers a static site's paths need, in the format static hosts read: a path, or
// a prefix ending in *, then the headers for it, indented, one per line. `make site` writes it.
const headersFile = "_headers"

type headerRule struct {
	pattern string
	header  http.Header
}

func (r headerRule) matches(p string) bool {
	if prefix, ok := strings.CutSuffix(r.pattern, "*"); ok {
		return strings.HasPrefix(p, prefix)
	}
	return p == r.pattern
}

func parseHeaders(text string) ([]headerRule, error) {
	var rules []headerRule
	sc := bufio.NewScanner(strings.NewReader(text))
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimRight(sc.Text(), " \t\r")
		trimmed := strings.TrimLeft(line, " \t")
		switch {
		case trimmed == "" || strings.HasPrefix(trimmed, "#"):
		case trimmed == line:
			if !strings.HasPrefix(line, "/") || strings.Contains(strings.TrimSuffix(line, "*"), "*") {
				return nil, fmt.Errorf("%s line %d: %q isn't a path or a prefix ending in *", headersFile, n, line)
			}
			rules = append(rules, headerRule{pattern: line, header: http.Header{}})
		default:
			name, value, ok := strings.Cut(trimmed, ":")
			name, value = strings.TrimSpace(name), strings.TrimSpace(value)
			if !ok || name == "" || strings.ContainsAny(name, " \t") {
				return nil, fmt.Errorf("%s line %d: %q isn't a header", headersFile, n, trimmed)
			}
			if len(rules) == 0 {
				return nil, fmt.Errorf("%s line %d: a header before any path", headersFile, n)
			}
			rules[len(rules)-1].header.Add(name, value)
		}
	}
	return rules, sc.Err()
}

// siteHandler serves a static site as a static host does: GET and HEAD only, a path ending in / as its
// index.html, any other path as the file it names or 404, each with the headers site's _headers file
// lists for it. The headers file itself isn't served.
func siteHandler(site fs.FS) (http.Handler, error) {
	if _, err := fs.Stat(site, "index.html"); err != nil {
		return nil, fmt.Errorf("site: %w", err)
	}
	b, err := fs.ReadFile(site, headersFile)
	if err != nil {
		return nil, fmt.Errorf("site: %w", err)
	}
	rules, err := parseHeaders(string(b))
	if err != nil {
		return nil, fmt.Errorf("site: %w", err)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		p := path.Clean(r.URL.Path)
		name := strings.TrimPrefix(p, "/")
		if strings.HasSuffix(r.URL.Path, "/") {
			p = strings.TrimSuffix(p, "/") + "/"
			name = strings.TrimPrefix(p+"index.html", "/")
		}
		info, err := fs.Stat(site, name)
		if name == headersFile || err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		for _, rule := range rules {
			if rule.matches(p) {
				for k, v := range rule.header {
					w.Header()[k] = v
				}
			}
		}
		http.ServeFileFS(w, r, site, name)
	}), nil
}
