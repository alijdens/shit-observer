package loopback

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"html/template"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// The owner answers an access request at the machine on the approval page, plain HTML the daemon serves
// on loopback, so its link leads nowhere on another device. It is
// the one page that answers a request, so it takes an answer from its own form alone.

// AccessPattern is the approval page of the access request with an id, at webserver.AccessURL.
const AccessPattern = "/access/{id}"

// Access is what the approval page reads and answers requests with. A *reviews.Service is one.
type Access interface {
	// Access returns the request with id, waiting or ended, or an error wrapping reviews.ErrNoAccessRequest.
	Access(id string) (reviews.AccessRequest, error)
	ApproveAccessAlways(ctx context.Context, ref reviews.AccessRef, always reviews.Always) (reviews.Approval, error)
	DenyAccess(ctx context.Context, ref reviews.AccessRef) (reviews.AccessRequest, error)
}

// AccessPage serves the approval pages.
type AccessPage struct {
	access Access
	// configFile is the config file an always choice saves its change in.
	configFile func() (string, error)
	// home is the owner's home folder, written ~ in the paths shown; empty when unknown.
	home string
}

// NewAccessPage returns the approval pages of a's requests, whose always choices name configFile.
func NewAccessPage(a Access, configFile func() (string, error)) *AccessPage {
	home, _ := os.UserHomeDir()
	return &AccessPage{access: a, configFile: configFile, home: home}
}

// The page's own style, and no script: it works without JavaScript, and loads nothing from elsewhere.
// The colours are the app's (web/src/tokens.css).
const accessStyle = `:root{color-scheme:light dark;--paper:#fbfaf7;--surface:#fff;--line:#e6e2d8;--ink:#1b1a17;--muted:#6b675e;--marker:#ffe45c;--danger:#b42318;--code-bg:#f6f4ee}
@media (prefers-color-scheme:dark){:root{--paper:#16150f;--surface:#1f1e18;--line:#34322a;--ink:#edeae0;--muted:#a39e90;--danger:#f97066;--code-bg:#26241d}}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.5 system-ui,sans-serif}
main{max-width:36rem;margin:0 auto;padding:32px 16px}
h1{font-size:1.25rem;margin:0 0 4px;overflow-wrap:anywhere}
code{font-family:ui-monospace,monospace;background:var(--code-bg);padding:0 4px;border-radius:4px;overflow-wrap:anywhere}
p{margin:0 0 12px}.muted{color:var(--muted)}.error{color:var(--danger)}
fieldset{border:1px solid var(--line);border-radius:12px;background:var(--surface);margin:16px 0;padding:4px 16px}
legend{font-weight:600;padding:0 4px}
label{display:flex;align-items:flex-start;gap:12px;padding:12px 0;border-top:1px solid var(--line);cursor:pointer}
label:first-of-type{border-top:0}input{margin:4px 0 0;flex:none;accent-color:var(--ink)}
small{display:block;color:var(--muted);font-size:.875rem;overflow-wrap:anywhere}
.buttons{display:flex;gap:12px}
button{font:inherit;font-weight:600;padding:8px 24px;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:var(--ink);cursor:pointer}
button[value=approve]{background:var(--marker);border-color:var(--marker);color:#1b1a17}`

// accessPolicy allows the page's own style and form, nothing else, and no framing: a page framed by
// another site could be clicked through to an approval.
var accessPolicy = func() string {
	sum := sha256.Sum256([]byte(accessStyle))
	return "default-src 'none'; style-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'; " +
		"form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
}()

var accessTemplate = template.Must(template.New("page").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Title}} · S.H.I.T.</title><style>` + accessStyle + `</style></head>
<body><main>
{{if .Form}}<h1><code>{{.Path}}</code></h1>
<p class="muted">{{.Why}} Asked by {{.AskedBy}}{{with .Doc}}, from the review of <code>{{.}}</code>{{end}}.</p>
{{with .Error}}<p class="error" role="alert">{{.}}</p>{{end}}
<form method="post">
<fieldset><legend>Open it in the review</legend>
{{range .Choices}}<label><input type="radio" name="always" value="{{.Value}}"{{if .Checked}} checked{{end}}><span>{{.Label}}{{with .Change}}<small>{{.}}</small>{{end}}</span></label>
{{end}}</fieldset>
<div class="buttons"><button name="answer" value="approve">Approve</button><button name="answer" value="deny">Deny</button></div>
</form>
{{else}}<h1>{{.Title}}</h1>
{{range .Lines}}<p>{{.}}</p>
{{end}}{{end}}</main></body></html>
`))

type accessView struct {
	Title string
	// Form is set for a waiting request's form, with what it shows.
	Form    bool
	Path    string
	Why     string
	AskedBy string
	Doc     string
	Error   string
	Choices []choiceView
	// Lines say how an ended request ended, or why there is none.
	Lines []template.HTML
}

type choiceView struct {
	Value   string
	Label   template.HTML
	Change  template.HTML
	Checked bool
}

// Handler serves AccessPattern for the server at origin, called on each request.
func (p *AccessPage) Handler(origin func() string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", accessPolicy)
		// For browsers that predate frame-ancestors.
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		// Not no-referrer, the app's: with it, the form's own post sends Origin: null.
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Cache-Control", "no-store")
		own := origin()
		u, err := url.Parse(own)
		// DNS rebinding sends another Host.
		if own == "" || err != nil || r.Host != u.Host {
			http.Error(w, "unexpected Host", http.StatusMisdirectedRequest)
			return
		}
		// Refused whatever the browser makes of frame-ancestors.
		switch r.Header.Get("Sec-Fetch-Dest") {
		case "iframe", "frame", "embed", "object", "fencedframe":
			http.Error(w, "the approval page can't be framed", http.StatusForbidden)
			return
		}
		id := r.PathValue("id")
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			p.show(w, id, "")
		case http.MethodPost:
			// Another site's form posts with its own Origin, or none.
			if r.Header.Get("Origin") != own {
				http.Error(w, "cross-origin request refused", http.StatusForbidden)
				return
			}
			p.answer(w, r, id)
		default:
			h.Set("Allow", "GET, HEAD, POST")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
}

// show writes the page of the request with id: its form while it waits, with problem above it, or how it
// ended.
func (p *AccessPage) show(w http.ResponseWriter, id, problem string) {
	req, err := p.access.Access(id)
	if err != nil {
		p.noRequest(w, err)
		return
	}
	if req.State != reviews.AccessWaiting {
		p.ended(w, http.StatusOK, req)
		return
	}
	status := http.StatusOK
	if problem != "" {
		status = http.StatusUnprocessableEntity
	}
	p.write(w, status, p.form(req, problem))
}

func (p *AccessPage) answer(w http.ResponseWriter, r *http.Request, id string) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "unreadable form", http.StatusBadRequest)
		return
	}
	ref := reviews.AccessByID(id)
	switch r.PostForm.Get("answer") {
	case "approve":
		always := reviews.JustThisTime
		if v := r.PostForm.Get("always"); v != "" {
			var ok bool
			if always, ok = reviews.ParseAlways(v); !ok {
				http.Error(w, "unknown choice", http.StatusBadRequest)
				return
			}
		}
		a, err := p.access.ApproveAccessAlways(r.Context(), ref, always)
		if err != nil {
			p.refused(w, id, err)
			return
		}
		p.write(w, http.StatusOK, p.approved(a))
	case "deny":
		req, err := p.access.DenyAccess(r.Context(), ref)
		if err != nil {
			p.refused(w, id, err)
			return
		}
		p.write(w, http.StatusOK, accessView{Title: "Denied", Lines: []template.HTML{
			sentence("%s stays closed. The review says so, and can ask again.", code(p.home, req.Path)),
		}})
	default:
		http.Error(w, "answer approve or deny", http.StatusBadRequest)
	}
}

// refused writes the page for an answer err refused.
func (p *AccessPage) refused(w http.ResponseWriter, id string, err error) {
	var (
		ended    *reviews.AccessEnded
		refused  *reviews.ChoiceRefused
		notSaved *reviews.SettingNotSaved
	)
	switch {
	case errors.As(err, &ended):
		p.ended(w, http.StatusConflict, ended.Request)
	case errors.As(err, &refused), errors.As(err, &notSaved):
		p.show(w, id, err.Error())
	default:
		p.noRequest(w, err)
	}
}

func (p *AccessPage) noRequest(w http.ResponseWriter, err error) {
	if !errors.Is(err, reviews.ErrNoAccessRequest) {
		slog.Error("approval page", "err", err)
		http.Error(w, "the daemon couldn't read the request", http.StatusInternalServerError)
		return
	}
	p.write(w, http.StatusNotFound, accessView{Title: "No such request", Lines: []template.HTML{
		"No file waits for your approval at this address. The request may have ended over an hour ago, or shit restarted since.",
	}})
}

func (p *AccessPage) ended(w http.ResponseWriter, status int, req reviews.AccessRequest) {
	title, line := "Approved already", "%s was approved already: it opens in its review."
	switch req.State {
	case reviews.AccessDenied:
		title, line = "Denied already", "%s was denied already."
	case reviews.AccessExpired:
		title, line = "Expired", "The request for %s expired unanswered. The review offers to ask again."
	}
	p.write(w, status, accessView{Title: title, Lines: []template.HTML{sentence(line, code(p.home, req.Path))}})
}

func (p *AccessPage) approved(a reviews.Approval) accessView {
	lines := []template.HTML{sentence("%s opens in the review%s.", code(p.home, a.Request.Path), fromDoc(a.Request.Doc))}
	if a.Change != nil {
		lines = append(lines, sentence("%s in %s.", p.change(*a.Change, true), code(p.home, a.File)))
	}
	for _, r := range a.Also {
		lines = append(lines, sentence("It also opened %s in the review%s, which another request asked for.", code(p.home, r.Path), fromDoc(r.Doc)))
	}
	return accessView{Title: "Approved", Lines: append(lines, "You can close this tab.")}
}

func (p *AccessPage) form(req reviews.AccessRequest, problem string) accessView {
	v := accessView{Title: "Open " + req.Path + "?", Form: true, Path: req.Path, Why: why(req), AskedBy: askedBy(req.Browsers), Doc: req.Doc, Error: problem}
	v.Choices = []choiceView{{Value: reviews.JustThisTime.String(), Label: "Just this time", Change: "In this review only. The config file doesn't change.", Checked: true}}
	file, _ := p.configFile()
	for _, c := range req.Choices {
		change := p.change(c.Change, false)
		if file != "" {
			change = sentence("%s in %s.", change, code(p.home, file))
		}
		v.Choices = append(v.Choices, choiceView{Value: c.Always.String(), Label: p.label(c, req), Change: change})
	}
	return v
}

// label names choice c of req, as the owner sees it.
func (p *AccessPage) label(c reviews.AccessChoice, req reviews.AccessRequest) template.HTML {
	switch c.Always {
	case reviews.AlwaysFile:
		return "Always allow this file"
	case reviews.AlwaysFolder:
		return sentence("Always allow %s", code(p.home, c.Change.Value))
	case reviews.AlwaysOutside:
		return "Open files outside the project, anywhere on this computer"
	case reviews.AlwaysType:
		return sentence("Open every %s file", code("", c.Change.Value))
	case reviews.AlwaysAsk:
		return sentence("Stop asking for %s", code("", req.Pattern))
	}
	return template.HTML(template.HTMLEscapeString(c.Always.String()))
}

// change says what c changes in the config file, as in "Adds ~/other to files.allow", or in the past
// tense once done.
func (p *AccessPage) change(c reviews.SettingChange, done bool) template.HTML {
	verb := map[reviews.ChangeOp][2]string{reviews.AddTo: {"Adds", "Added"}, reviews.RemoveFrom: {"Removes", "Removed"}, reviews.SetTo: {"Sets", "Set"}}[c.Op]
	tense := verb[0]
	if done {
		tense = verb[1]
	}
	setting := code("", c.Setting)
	switch c.Op {
	case reviews.AddTo:
		return sentence(tense+" %s to %s", code(p.home, c.Value), setting)
	case reviews.RemoveFrom:
		return sentence(tense+" %s from %s", code("", c.Value), setting)
	}
	return sentence(tense+" %s = %s", setting, code("", c.Value))
}

// sentence is format with its %s replaced by parts, which are HTML already.
func sentence(format string, parts ...template.HTML) template.HTML {
	var b strings.Builder
	for i, text := range strings.Split(format, "%s") {
		if i > 0 {
			b.WriteString(string(parts[i-1]))
		}
		b.WriteString(template.HTMLEscapeString(text))
	}
	return template.HTML(b.String())
}

func (p *AccessPage) write(w http.ResponseWriter, status int, v accessView) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	if err := accessTemplate.Execute(w, v); err != nil {
		slog.Error("writing the approval page", "err", err)
	}
}

// code is s as code, with home written ~ in it when home is given.
func code(home, s string) template.HTML {
	if home != "" {
		if rel, err := filepath.Rel(home, s); err == nil && filepath.IsAbs(s) && filepath.IsLocal(rel) {
			s = filepath.Join("~", rel)
		}
	}
	return template.HTML("<code>" + template.HTMLEscapeString(s) + "</code>")
}

func fromDoc(doc string) template.HTML {
	if doc == "" {
		return ""
	}
	return " of " + code("", doc)
}

func why(r reviews.AccessRequest) string {
	switch r.Reason {
	case files.Outside:
		return "Outside the project."
	case files.MatchesAsk:
		return "Matches " + r.Pattern + " in files.ask."
	case files.NotInOpen:
		return "Matches no pattern in files.open."
	}
	return ""
}

func askedBy(browsers []store.DeviceRef) string {
	var named []string
	for _, b := range browsers {
		if b.Description != "" {
			named = append(named, b.Description)
		}
	}
	switch len(named) {
	case 0:
		return "a browser"
	case 1:
		return named[0]
	}
	return strings.Join(named[:len(named)-1], ", ") + " and " + named[len(named)-1]
}
