package reviews

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

// openLinkedDoc sends OpenLinkedDoc through a router the service registered on, as a device's query.
func (h *harness) openLinkedDoc(t *testing.T, review, path string) *appv1.Response {
	t.Helper()
	r := appapi.NewRouter()
	h.svc.RegisterAPI(r)
	params, err := anypb.New(&appv1.OpenLinkedDocRequest{Review: review, Path: path})
	if err != nil {
		t.Fatal(err)
	}
	m, err := anypb.New(&appv1.Request{Id: "1", Method: "OpenLinkedDoc", Params: params})
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.Serve(context.Background(), nil, m, "")
	if err != nil {
		t.Fatal(err)
	}
	return out.(*appv1.Response)
}

func linkedDoc(t *testing.T, res *appv1.Response) *appv1.OpenLinkedDocResponse {
	t.Helper()
	var out appv1.OpenLinkedDocResponse
	if err := res.GetResult().UnmarshalTo(&out); err != nil {
		t.Fatalf("response %v: %v", res, err)
	}
	return &out
}

func TestOpenLinkedDocResolvesFromTheSharedDoc(t *testing.T) {
	h := newHarness(t)
	h.write(t, "README.md", "# Readme")
	h.write(t, "docs/raw.md", "\xff\xfe not UTF-8")
	if err := os.Symlink("other.md", h.path("docs/alias.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".", h.path("docs/here")); err != nil {
		t.Fatal(err)
	}
	sh := h.share(t, "docs/spec.md")
	tests := []struct {
		path, wantPath, want string
		sharedDoc            bool
	}{
		{path: "other.md", wantPath: "docs/other.md", want: "# Other"},
		{path: "./sub/../other.md", wantPath: "docs/other.md", want: "# Other"},
		{path: "../README.md", wantPath: "README.md", want: "# Readme"},
		{path: "alias.md", wantPath: "docs/other.md", want: "# Other"},
		{path: "here/other.md", wantPath: "docs/other.md", want: "# Other"},
		{path: "spec.md", wantPath: "docs/spec.md", want: "# Spec", sharedDoc: true},
		{path: "here/spec.md", wantPath: "docs/spec.md", want: "# Spec", sharedDoc: true},
		{path: "raw.md", wantPath: "docs/raw.md", want: "\xff\xfe not UTF-8"},
	}
	for _, tt := range tests {
		t.Run(tt.path, func(t *testing.T) {
			doc := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, tt.path)).GetDoc()
			if doc.GetPath() != tt.wantPath || !bytes.Equal(doc.GetContent(), []byte(tt.want)) || doc.GetSharedDoc() != tt.sharedDoc {
				t.Errorf("OpenLinkedDoc = %v, want %q %q shared doc %v", doc, tt.wantPath, tt.want, tt.sharedDoc)
			}
		})
	}
}

func TestOpenLinkedDocRefuses(t *testing.T) {
	h := newHarness(t)
	h.write(t, "docs/big.md", strings.Repeat("x", files.MaxSize+1))
	h.write(t, "docs/locked.md", "# Locked")
	if err := os.Chmod(h.path("docs/locked.md"), 0); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(h.path("docs/dir.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(h.outside, "closed"), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(filepath.Join(h.outside, "closed"), 0o755) })
	for link, target := range map[string]string{
		"docs/leak.md":      filepath.Join(h.outside, "secret.md"),
		"docs/leak-gone.md": filepath.Join(h.outside, "gone.md"),
		"docs/closed.md":    filepath.Join(h.outside, "closed", "secret.md"),
		"docs/out":          h.outside,
		"docs/notes.md":     "../notes.txt",
		"docs/loop.md":      "loop.md",
	} {
		if err := os.Symlink(target, h.path(link)); err != nil {
			t.Fatal(err)
		}
	}
	sh := h.share(t, "docs/spec.md")
	tests := []struct {
		name, path string
		want       appv1.LinkedDocRefusal_Reason
	}{
		{"dot dot to the system", strings.Repeat("../", 20) + "etc/passwd", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"absolute inside", h.path("docs/other.md"), appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"symlinked file", "leak.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"symlinked missing file", "leak-gone.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"symlinked file in a closed directory", "closed.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"symlinked directory", "out/secret.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"markdown name of another file", "notes.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"symlink loop", "loop.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"missing", "gone.md", appv1.LinkedDocRefusal_REASON_MISSING},
		{"directory", "dir.md", appv1.LinkedDocRefusal_REASON_NOT_REGULAR},
		{"too large", "big.md", appv1.LinkedDocRefusal_REASON_TOO_LARGE},
		{"unreadable", "locked.md", appv1.LinkedDocRefusal_REASON_UNREADABLE},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if (tt.path == "locked.md" || tt.path == "closed.md") && os.Geteuid() == 0 {
				t.Skip("root reads a file whatever its mode")
			}
			res := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, tt.path))
			refusal := res.GetRefusal()
			if refusal.GetReason() != tt.want || refusal.GetMessage() == "" || res.GetDoc() != nil {
				t.Fatalf("OpenLinkedDoc = %v, want refusal %s", res, tt.want)
			}
			if !filepath.IsAbs(tt.path) && strings.Contains(refusal.GetMessage(), h.outside) {
				t.Errorf("refusal %q names the outside directory", refusal.GetMessage())
			}
			// What the real file is stays out of the answer: a missing file's message, for the name asked.
			if want := filepath.Join("docs", tt.path) + ": " + files.ErrMissing.Error(); tt.want == appv1.LinkedDocRefusal_REASON_MISSING && refusal.GetMessage() != want {
				t.Errorf("refusal %q, want %q", refusal.GetMessage(), want)
			}
		})
	}
}

// A path outside the root as written, or not ending in .md, is refused from its text alone: the same
// whether the file exists or not, and before the root is opened.
func TestOpenLinkedDocDecidesByTheTextFirst(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	tests := []struct {
		name, path, message string
		want                appv1.LinkedDocRefusal_Reason
	}{
		{"climbing out to a file", "../../outside/secret.md", "../outside/secret.md: outside the review's directory", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"climbing out to no file", "../../outside/gone.md", "../outside/gone.md: outside the review's directory", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"climbing out and back in", "../../work/docs/other.md", "../work/docs/other.md: outside the review's directory", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"absolute to a file", filepath.Join(h.outside, "secret.md"), filepath.Join(h.outside, "secret.md") + ": outside the review's directory", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"absolute to no file", filepath.Join(h.outside, "gone.md"), filepath.Join(h.outside, "gone.md") + ": outside the review's directory", appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
		{"not markdown, a file", "../notes.txt", "notes.txt: not a markdown (.md) file", appv1.LinkedDocRefusal_REASON_NOT_MARKDOWN},
		{"not markdown, no file", "../gone.txt", "gone.txt: not a markdown (.md) file", appv1.LinkedDocRefusal_REASON_NOT_MARKDOWN},
	}
	check := func(t *testing.T) {
		t.Helper()
		for _, tt := range tests {
			refusal := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, tt.path)).GetRefusal()
			if refusal.GetReason() != tt.want || refusal.GetMessage() != tt.message {
				t.Errorf("%s: OpenLinkedDoc refused with %s %q, want %s %q", tt.name, refusal.GetReason(), refusal.GetMessage(), tt.want, tt.message)
			}
		}
	}
	check(t)

	if os.Geteuid() == 0 {
		t.Skip("root opens a directory whatever its mode")
	}
	if err := os.Chmod(h.work, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(h.work, 0o755) })
	if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "other.md")).GetRefusal().GetReason(); got != appv1.LinkedDocRefusal_REASON_MISSING {
		t.Fatalf("OpenLinkedDoc of a doc in a root that can't be opened = %s, want MISSING", got)
	}
	check(t)
}

// A file OpenFile would ask about is refused, the same whether or not it exists, and nobody hears of it:
// a page that calls OpenLinkedDoc can't show an access request.
func TestOpenLinkedDocRefusesWhatAsks(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/draft-plan.md", "# Draft")
	if err := os.Symlink("../.private/notes.md", h.path("docs/plain.md")); err != nil {
		t.Fatal(err)
	}
	rules := config.DefaultFiles()
	rules.Ask = append(rules.Ask, "draft-*")
	h.svc.fileRules = func() config.Files { return rules }
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	snap := d.snapshot(t, sh.Handle)
	for name, path := range map[string]string{
		"by its name":                  "../AGENTS.md",
		"by a dot folder":              "../.private/notes.md",
		"by the owner's pattern":       "draft-plan.md",
		"by its real path":             "plain.md",
		"missing, by its name":         "AGENTS.md",
		"missing, by a dot folder":     "../.private/gone.md",
		"missing, by the pattern":      "draft-gone.md",
		"missing, with its own folder": "../.gone/notes.md",
	} {
		t.Run(name, func(t *testing.T) {
			res := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, path))
			refusal := res.GetRefusal()
			if refusal.GetReason() != appv1.LinkedDocRefusal_REASON_NEEDS_APPROVAL || refusal.GetMessage() != "it needs your approval; reload the page to ask for it" {
				t.Errorf("OpenLinkedDoc(%q) = %v, want it needing approval", path, res)
			}
		})
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 0 {
		t.Errorf("waiting after OpenLinkedDoc: %+v, want none", got)
	}
	if s := d.snapshot(t, sh.Handle); s.GetRevision() != snap.GetRevision() {
		t.Errorf("revision %d after OpenLinkedDoc, want %d", s.GetRevision(), snap.GetRevision())
	}
}

// A file the owner approved in the review opens, and so does a file of the review the rules ask about
// since it joined.
func TestOpenLinkedDocOpensWhatTheReviewOpened(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	rules := config.DefaultFiles()
	h.svc.fileRules = func() config.Files { return rules }
	d := h.connect(t)

	// Approved while missing, so it is no file of the review yet and only the approval opens it.
	gone := d.waiting(t, sh.Handle, "../.private/late.md")
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByID(gone.GetId())); err != nil {
		t.Fatal(err)
	}
	if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "../.private/late.md")).GetRefusal().GetReason(); got != appv1.LinkedDocRefusal_REASON_MISSING {
		t.Errorf("OpenLinkedDoc of an approved missing file = %s, want MISSING", got)
	}
	h.write(t, ".private/late.md", "# Late")
	if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "../.private/late.md")).GetDoc(); got.GetPath() != ".private/late.md" || string(got.GetContent()) != "# Late" {
		t.Errorf("OpenLinkedDoc of an approved file = %v, want it", got)
	}

	if got := flatten(d.open(t, sh.Handle, "other.md")); got.kind != "markdown" {
		t.Fatalf("OpenFile(other.md) = %+v, want it", got)
	}
	rules.Ask = append(rules.Ask, "other.md")
	if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "other.md")).GetDoc(); got.GetPath() != "docs/other.md" || string(got.GetContent()) != "# Other" {
		t.Errorf("OpenLinkedDoc of a file of the review = %v, want it", got)
	}
}

// OpenLinkedDoc's own limits stay whatever the rules open: a .md inside the root.
func TestOpenLinkedDocKeepsToTheRoot(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/image.md", pngImage)
	// Too large to open too, which the answer doesn't say of a file that isn't markdown.
	if err := os.Symlink("../big.txt", h.path("docs/notes.md")); err != nil {
		t.Fatal(err)
	}
	sh := h.share(t, "docs/spec.md")
	rules := config.DefaultFiles()
	rules.OpenOutside, rules.Allow = true, []string{h.outside}
	h.svc.fileRules = func() config.Files { return rules }
	for path, want := range map[string]appv1.LinkedDocRefusal_Reason{
		"../../outside/secret.md":             appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT,
		filepath.Join(h.outside, "secret.md"): appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT,
		"../notes.txt":                        appv1.LinkedDocRefusal_REASON_NOT_MARKDOWN,
		"leak.md":                             appv1.LinkedDocRefusal_REASON_MISSING,
		"notes.md":                            appv1.LinkedDocRefusal_REASON_MISSING,
		"image.md":                            appv1.LinkedDocRefusal_REASON_MISSING,
	} {
		if got := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, path)); got.GetRefusal().GetReason() != want {
			t.Errorf("OpenLinkedDoc(%q) = %v, want %s", path, got, want)
		}
	}
}

func TestOpenLinkedDocOfEndedReview(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	if _, err := h.st.EndReview(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	if doc := linkedDoc(t, h.openLinkedDoc(t, sh.Handle, "other.md")).GetDoc(); doc.GetPath() != "docs/other.md" {
		t.Errorf("OpenLinkedDoc of an ended review = %v, want docs/other.md", doc)
	}
}

// The app hides editing on a shit whose snapshot doesn't say so.
func TestSnapshotSaysTheInstanceTakesEdits(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	if !d.snapshot(t, sh.Handle).GetTakesEdits() {
		t.Error("the snapshot doesn't say the instance takes edits")
	}
}

func TestOpenLinkedDocOfUnknownReview(t *testing.T) {
	h := newHarness(t)
	res := h.openLinkedDoc(t, "unknown", "other.md")
	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("OpenLinkedDoc of an unknown review = %v, want NOT_FOUND", res)
	}
}

// openFile sends OpenFile through a router the service registered on, as a device's query.
func (h *harness) openFile(t *testing.T, review, from, link string) *appv1.Response {
	t.Helper()
	r := appapi.NewRouter()
	h.svc.RegisterAPI(r)
	params, err := anypb.New(&appv1.OpenFileRequest{Review: review, From: from, Link: link})
	if err != nil {
		t.Fatal(err)
	}
	m, err := anypb.New(&appv1.Request{Id: "1", Method: "OpenFile", Params: params})
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.Serve(context.Background(), nil, m, "")
	if err != nil {
		t.Fatal(err)
	}
	return out.(*appv1.Response)
}

func openedFile(t *testing.T, res *appv1.Response) *appv1.OpenFileResponse {
	t.Helper()
	var out appv1.OpenFileResponse
	if err := res.GetResult().UnmarshalTo(&out); err != nil {
		t.Fatalf("response %v: %v", res, err)
	}
	return &out
}

// answered is what an OpenFile answer says, flattened to compare: its kind, the path shown, and the
// rest of what its kind carries.
type answered struct {
	kind, path string
	// content is the file's, for a file.
	content   string
	sharedDoc bool
	line      uint32
	fragment  string
	media     string
	reason    appv1.OpenFileRefusal_Reason
}

func flatten(res *appv1.OpenFileResponse) answered {
	switch o := res.GetOutcome().(type) {
	case *appv1.OpenFileResponse_Markdown:
		m := o.Markdown
		return answered{kind: "markdown", path: m.GetPath(), content: string(m.GetContent()), sharedDoc: m.GetSharedDoc(), line: m.GetLine(), fragment: m.GetFragment()}
	case *appv1.OpenFileResponse_Text:
		return answered{kind: "text", path: o.Text.GetPath(), content: o.Text.GetContent(), line: o.Text.GetLine()}
	case *appv1.OpenFileResponse_Image:
		return answered{kind: "image", path: o.Image.GetPath(), content: string(o.Image.GetContent()), media: o.Image.GetMediaType()}
	case *appv1.OpenFileResponse_Refusal:
		return answered{kind: "refusal", path: o.Refusal.GetPath(), reason: o.Refusal.GetReason()}
	case *appv1.OpenFileResponse_Waiting:
		return answered{kind: "waiting", path: o.Waiting.GetPath()}
	}
	return answered{}
}

const pngImage = "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"

// fileTree adds to the harness's tree the files the OpenFile tests open, and sets HOME to the folder
// that holds both the working directory and the outside one.
func (h *harness) fileTree(t *testing.T) {
	t.Helper()
	t.Setenv("HOME", filepath.Dir(h.outside))
	h.write(t, "README.md", "# Readme")
	h.write(t, "main.go", "package main\n")
	h.write(t, "AGENTS.md", "# Agents")
	h.write(t, "docs/my doc.md", "# Spaced")
	h.write(t, "docs/diagram.png", pngImage)
	h.write(t, "notes/a.md", "# A")
	h.write(t, "notes/b.md", "# B")
	h.write(t, ".private/notes.md", "# Private")
	h.write(t, ".private/other.md", "# Private other")
	h.write(t, "data.bin", "\x00\x01\x02")
	h.write(t, "big.txt", strings.Repeat("a", files.MaxSize+1))
	if err := os.Mkdir(h.path("docs/sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		"docs/alias.md": "other.md",
		"docs/leak.md":  filepath.Join(h.outside, "secret.md"),
		"out.md":        filepath.Join(h.outside, "secret.md"),
		"loop.md":       "loop.md",
	} {
		if err := os.Symlink(target, h.path(link)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOpenFileResolvesTheLink(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	tests := []struct {
		name, from, link string
		want             answered
	}{
		{"relative from the file it's in", "docs/spec.md", "other.md", answered{kind: "markdown", path: "docs/other.md", content: "# Other"}},
		{"relative from another file", "notes/a.md", "b.md", answered{kind: "markdown", path: "notes/b.md", content: "# B"}},
		{"climbing up", "docs/spec.md", "../README.md", answered{kind: "markdown", path: "README.md", content: "# Readme"}},
		{"from the root when not from the file", "docs/spec.md", "main.go", answered{kind: "text", path: "main.go", content: "package main\n"}},
		{"from the root, a file not from it", "notes/a.md", "docs/other.md", answered{kind: "markdown", path: "docs/other.md", content: "# Other"}},
		{"the shared doc", "docs/other.md", "spec.md", answered{kind: "markdown", path: "docs/spec.md", content: "# Spec", sharedDoc: true}},
		{"no from stands for the shared doc", "", "other.md", answered{kind: "markdown", path: "docs/other.md", content: "# Other"}},
		// Its folder counts whatever the decision on it, and the file the link names is decided alone.
		{"from a file that asks, one beside it", ".private/notes.md", "other.md", answered{kind: "waiting", path: ".private/other.md"}},
		{"absolute inside the project", "docs/spec.md", h.path("main.go"), answered{kind: "text", path: "main.go", content: "package main\n"}},
		{"home inside the project", "docs/spec.md", "~/work/README.md", answered{kind: "markdown", path: "README.md", content: "# Readme"}},
		{"from in home", "~/work/notes/a.md", "b.md", answered{kind: "markdown", path: "notes/b.md", content: "# B"}},
		{"from absolute", h.path("notes/a.md"), "b.md", answered{kind: "markdown", path: "notes/b.md", content: "# B"}},
		{"shown before symlinks", "docs/spec.md", "alias.md", answered{kind: "markdown", path: "docs/alias.md", content: "# Other"}},
		{"percent-encoded", "docs/spec.md", "my%20doc.md", answered{kind: "markdown", path: "docs/my doc.md", content: "# Spaced"}},
		{"a % of its own", "docs/spec.md", "100%.md", answered{kind: "refusal", path: "docs/100%.md", reason: appv1.OpenFileRefusal_REASON_MISSING}},
		{"a line", "docs/spec.md", "main.go:42", answered{kind: "text", path: "main.go", content: "package main\n", line: 42}},
		{"a line fragment", "docs/spec.md", "../main.go#L7", answered{kind: "text", path: "main.go", content: "package main\n", line: 7}},
		{"a range of lines", "docs/spec.md", "../main.go#L7-L9", answered{kind: "text", path: "main.go", content: "package main\n", line: 7}},
		{"a fragment", "docs/spec.md", "other.md#the-plan", answered{kind: "markdown", path: "docs/other.md", content: "# Other", fragment: "the-plan"}},
		{"a query", "docs/spec.md", "other.md?plain=1#a%20b", answered{kind: "markdown", path: "docs/other.md", content: "# Other", fragment: "a b"}},
		{"an image", "docs/spec.md", "diagram.png", answered{kind: "image", path: "docs/diagram.png", content: pngImage, media: "image/png"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := flatten(openedFile(t, h.openFile(t, sh.Handle, tt.from, tt.link))); got != tt.want {
				t.Errorf("OpenFile(%q, %q) = %+v, want %+v", tt.from, tt.link, got, tt.want)
			}
		})
	}
}

func TestOpenFileRefuses(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	h.write(t, "docs/locked.txt", "locked")
	if err := os.Chmod(h.path("docs/locked.txt"), 0); err != nil {
		t.Fatal(err)
	}
	missing := appv1.OpenFileRefusal_REASON_MISSING
	tests := []struct {
		name, link, path string
		want             appv1.OpenFileRefusal_Reason
	}{
		{"missing", "gone.md", "docs/gone.md", missing},
		{"missing from the root too", "notes/gone.md", "docs/notes/gone.md", missing},
		{"a folder", "sub", "docs/sub", appv1.OpenFileRefusal_REASON_FOLDER},
		{"too large", "../big.txt", "big.txt", appv1.OpenFileRefusal_REASON_TOO_LARGE},
		{"binary", "../data.bin", "data.bin", appv1.OpenFileRefusal_REASON_BINARY},
		{"unreadable", "locked.txt", "docs/locked.txt", appv1.OpenFileRefusal_REASON_UNREADABLE},
		{"a symlink loop", "../loop.md", "loop.md", appv1.OpenFileRefusal_REASON_UNREADABLE},
		// The root's file asks, so the answer stays about the first.
		{"from the root, a file that asks", "out.md", "docs/out.md", missing},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.name == "unreadable" && os.Geteuid() == 0 {
				t.Skip("root reads a file whatever its mode")
			}
			refusal := openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", tt.link)).GetRefusal()
			if refusal.GetReason() != tt.want || refusal.GetPath() != tt.path || !strings.HasPrefix(refusal.GetMessage(), tt.path+": ") {
				t.Fatalf("OpenFile(%q) = %v, want refusal %s of %s", tt.link, refusal, tt.want, tt.path)
			}
			if !filepath.IsAbs(tt.link) && strings.Contains(refusal.GetMessage(), h.outside) {
				t.Errorf("refusal %q names the outside directory", refusal.GetMessage())
			}
		})
	}
}

// A file that asks waits for the owner, whether or not it exists, and before the root is tried.
func TestOpenFileWaitsForTheOwner(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	ask, outside := appv1.AccessRequest_REASON_MATCHES_ASK, appv1.AccessRequest_REASON_OUTSIDE
	tests := []struct {
		name, link, path string
		reason           appv1.AccessRequest_Reason
		pattern          string
	}{
		{"matches ask, here", "../AGENTS.md", "AGENTS.md", ask, "AGENTS.md"},
		{"matches ask, from the file", "AGENTS.md", "docs/AGENTS.md", ask, "AGENTS.md"},
		{"a dot folder", "../.private/notes.md", ".private/notes.md", ask, ".*"},
		{"a dot folder, missing", "../.private/gone.md", ".private/gone.md", ask, ".*"},
		{"outside, climbing", "../../outside/secret.md", "~/outside/secret.md", outside, ""},
		{"outside, missing", "../../outside/gone.md", "~/outside/gone.md", outside, ""},
		{"outside, absolute", filepath.Join(h.outside, "secret.md"), "~/outside/secret.md", outside, ""},
		{"outside, home", "~/outside/secret.md", "~/outside/secret.md", outside, ""},
		{"outside, from the system", "/etc/passwd", "/etc/passwd", outside, ""},
		// Never the real path of a file that asks.
		{"a symlink out", "leak.md", "docs/leak.md", outside, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", tt.link)).GetWaiting()
			if w.GetPath() != tt.path || w.GetReason() != tt.reason || w.GetPattern() != tt.pattern {
				t.Fatalf("OpenFile(%q) = %v, want waiting for %s, %s %q", tt.link, w, tt.path, tt.reason, tt.pattern)
			}
			// Denied, so the browser's next request isn't past its limit.
			if _, err := h.svc.DenyAccess(context.Background(), AccessByID(w.GetId())); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The settings in use decide, read at each request.
func TestOpenFileFollowsTheRules(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	rules := config.DefaultFiles()
	h.svc.fileRules = func() config.Files { return rules }
	open := func() answered {
		return flatten(openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", "~/outside/secret.md")))
	}
	if got := open(); got.kind != "waiting" {
		t.Fatalf("OpenFile outside the project = %+v, want it waiting", got)
	}
	rules.Allow = []string{h.outside}
	want := answered{kind: "markdown", path: "~/outside/secret.md", content: "secret"}
	if got := open(); got != want {
		t.Errorf("OpenFile in an allowed folder = %+v, want %+v", got, want)
	}
	rules.Allow, rules.Ask = nil, []string{"*.go"}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "../main.go"))); got.kind != "waiting" {
		t.Errorf("OpenFile of a file that matches ask = %+v, want it waiting", got)
	}
}

// The agent shared the shared doc, so a link to it opens it where the rules would ask.
func TestOpenFileOpensTheSharedDocThatWouldAsk(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, ".private/notes.md")
	want := answered{kind: "markdown", path: ".private/notes.md", content: "# Private", sharedDoc: true}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "notes.md"))); got != want {
		t.Errorf("OpenFile of the shared doc = %+v, want %+v", got, want)
	}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "other.md"))); got.kind != "waiting" {
		t.Errorf("OpenFile of a file beside it = %+v, want it waiting", got)
	}
}

func TestOpenFileOfEndedReview(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	if _, err := h.st.EndReview(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", "other.md"))); got.path != "docs/other.md" {
		t.Errorf("OpenFile of an ended review = %+v, want docs/other.md", got)
	}
}

func TestOpenFileErrors(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	if res := h.openFile(t, "unknown", "", "other.md"); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("OpenFile of an unknown review = %v, want NOT_FOUND", res)
	}
	for _, link := range []string{"", "#section", "?q"} {
		if res := h.openFile(t, sh.Handle, "", link); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("OpenFile of %q = %v, want INVALID_ARGUMENT", link, res)
		}
	}
}
