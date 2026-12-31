package reviews

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

func (d *device) docImage(t *testing.T, handle, link string) *appv1.Response {
	t.Helper()
	return d.call(t, "GetDocImage", &appv1.GetDocImageRequest{Review: handle, Link: link})
}

// wantNoImage checks that the guest is refused the image at link, with the one answer every link that gives none has.
func (d *device) wantNoImage(t *testing.T, handle, link string) {
	t.Helper()
	want := &appv1.Error{Code: appv1.ErrorCode_ERROR_CODE_NOT_FOUND, Message: "no such image"}
	if res := d.docImage(t, handle, link); !proto.Equal(res.GetError(), want) || res.GetResult() != nil {
		t.Errorf("GetDocImage(%q) = %v, want error %v", link, res, want)
	}
}

// writeAt writes a file at name, relative to the folder that holds the working directory and the outside one.
func (h *harness) writeAt(t *testing.T, name, content string) {
	t.Helper()
	h.write(t, filepath.Join("..", name), content)
}

func (h *harness) symlink(t *testing.T, target, name string) {
	t.Helper()
	if err := os.Symlink(target, h.path(name)); err != nil {
		t.Fatal(err)
	}
}

// embedding is a doc that embeds the links, each as an <img>, which keeps them as they are.
func embedding(links ...string) string {
	var doc strings.Builder
	for _, l := range links {
		doc.WriteString(`<img src="` + l + "\">\n\n")
	}
	return doc.String()
}

func TestAGuestGetsTheImagesTheDocEmbeds(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	const vector = `<svg xmlns="http://www.w3.org/2000/svg"/>`
	h.write(t, "docs/my pic.PNG", pngImage+"spaced")
	h.write(t, "art/logo.svg", vector)
	h.symlink(t, "../art/logo.svg", "docs/logo")
	h.write(t, "docs/spec.md", "![a](diagram.png) ![b](<my pic.PNG>) ![c](art/logo.svg) <img src=\"logo\">\n\n"+embedding(h.path("docs/diagram.png"), "~/work/docs/diagram.png", "%2e%2e/docs/diagram.png?raw=1#top"))
	sh := h.share(t, "docs/spec.md")
	guest := h.guest(t, sh.Handle)
	for link, want := range map[string]*appv1.GetDocImageResponse{
		"diagram.png":                       {MediaType: "image/png", Content: []byte(pngImage)},
		"my%20pic.PNG":                      {MediaType: "image/png", Content: []byte(pngImage + "spaced")},
		"art/logo.svg":                      {MediaType: "image/svg+xml", Content: []byte(vector)},
		"logo":                              {MediaType: "image/svg+xml", Content: []byte(vector)},
		"~/work/docs/diagram.png":           {MediaType: "image/png", Content: []byte(pngImage)},
		h.path("docs/diagram.png"):          {MediaType: "image/png", Content: []byte(pngImage)},
		"%2e%2e/docs/diagram.png?raw=1#top": {MediaType: "image/png", Content: []byte(pngImage)},
	} {
		if got := result(t, guest.docImage(t, sh.Handle, link), &appv1.GetDocImageResponse{}); !proto.Equal(got, want) {
			t.Errorf("GetDocImage(%q) = %v, want %v", link, got, want)
		}
	}
	// What the page encodes names the same file, but isn't how the doc has it.
	guest.wantNoImage(t, sh.Handle, "my pic.PNG")
}

func TestAGuestGetsNoOtherFile(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, ".private/pic.png", pngImage)
	h.writeAt(t, "outside/pic.png", pngImage)
	h.write(t, "docs/fake.png", "text")
	h.write(t, "docs/image.txt", pngImage)
	h.write(t, "docs/big.png", pngImage+strings.Repeat("\x00", files.MaxImageSize))
	h.write(t, "docs/old.png", pngImage)
	h.write(t, "docs/named.png", pngImage)
	h.symlink(t, "../.private/pic.png", "docs/asks.png")
	h.symlink(t, filepath.Join(h.outside, "pic.png"), "docs/leaves.png")
	h.symlink(t, "loop.png", "docs/loop.png")
	embedded := []string{
		"gone.png",
		// Ask.
		"../.private/pic.png", "../.private/gone.png", "asks.png", "leaves.png", "../AGENTS.md",
		"../../outside/pic.png", filepath.Join(h.outside, "pic.png"), "~/outside/pic.png", "~/outside/gone.png",
		"%2e%2e/.private/pic.png", "..%2f.private%2fpic.png", "%2e%2e%2f%2e%2e%2foutside%2fpic.png", "%7e/outside/pic.png", "..%252f.private%252fpic.png",
		// No image.
		"fake.png", "image.txt", "other.md", "spec.md", "sub", "../data.bin", "loop.png", "a%00.png", "#top", "https://example.com/a.png",
		"big.png",
	}
	notEmbedded := "Words: named.png [n](named.png) `![n](named.png)` <!-- ![n](named.png) -->\n\n"
	h.write(t, "docs/spec.md", embedding("old.png"))
	sh := h.share(t, "docs/spec.md")
	h.write(t, "docs/spec.md", notEmbedded+embedding(embedded...))
	if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.CreateThread(ctx, sh.Handle, store.Anchor{Version: 2, Quote: "Words"}, "![n](named.png)"); err != nil {
		t.Fatal(err)
	}
	// The owner opened some of them in this review: that opens them to nobody else.
	owner := h.connect(t)
	for _, link := range []string{"../.private/pic.png", "~/outside/pic.png"} {
		if _, err := h.svc.ApproveAccess(ctx, AccessByID(owner.waiting(t, sh.Handle, link).GetId())); err != nil {
			t.Fatal(err)
		}
		if got := flatten(owner.open(t, sh.Handle, link)); got.kind != "image" {
			t.Fatalf("OpenFile(%q) once approved = %+v, want the image", link, got)
		}
	}

	owner = h.connect(t)
	owner.snapshot(t, sh.Handle)
	guest := h.guest(t, sh.Handle)
	lastUsed := func() time.Time {
		t.Helper()
		r, err := h.st.Review(ctx, sh.Handle)
		if err != nil {
			t.Fatal(err)
		}
		return r.LastUsedAt
	}
	before, reviewFiles := lastUsed(), h.reviewFiles(t, sh.Handle)
	h.clock.Advance(time.Hour)
	changed, err := h.svc.changed(sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	for _, link := range slices.Concat(embedded, []string{"old.png", "named.png", "diagram.png", "../docs/named.png", ""}) {
		guest.wantNoImage(t, sh.Handle, link)
	}

	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 0 {
		t.Errorf("requests waiting: %+v, want none", got)
	}
	if got := h.reviewFiles(t, sh.Handle); !slices.Equal(got, reviewFiles) {
		t.Errorf("the review's files = %q, want %q", got, reviewFiles)
	}
	if got := lastUsed(); !got.Equal(before) {
		t.Errorf("the review was last used %v, want %v", got, before)
	}
	select {
	case <-changed:
		t.Error("the agent's waits woke")
	default:
	}
	owner.noEvent(t)
}

// A file that joined the review stays open to the owner once the settings ask about it, and not to a guest.
func TestAGuestGetsNoImageTheSettingsAskAboutSinceItJoined(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/later.png", "text, which joins the review as an image doesn't")
	h.write(t, "docs/spec.md", embedding("later.png"))
	sh := h.share(t, "docs/spec.md")
	owner, guest := h.connect(t), h.guest(t, sh.Handle)
	if got := flatten(owner.open(t, sh.Handle, "later.png")); got.kind != "text" {
		t.Fatalf("OpenFile(later.png) = %+v, want the text", got)
	}
	h.write(t, "docs/later.png", pngImage)
	result(t, guest.docImage(t, sh.Handle, "later.png"), &appv1.GetDocImageResponse{})

	rules := config.DefaultFiles()
	rules.Ask = append(rules.Ask, "later.png")
	h.svc.fileRules = func() config.Files { return rules }
	if got := flatten(owner.open(t, sh.Handle, "later.png")); got.kind != "image" {
		t.Fatalf("OpenFile(later.png) once it asks = %+v, want the image, from a file that joined", got)
	}
	guest.wantNoImage(t, sh.Handle, "later.png")
}

func TestAGuestGetsNoImageOfAReviewItIsntIn(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/spec.md", embedding("diagram.png"))
	h.write(t, "docs/other.md", embedding("diagram.png"))
	a, b := h.share(t, "docs/spec.md").Handle, h.share(t, "docs/other.md").Handle
	guest := h.guest(t, a)
	h.guest(t, b)
	result(t, guest.docImage(t, a, "diagram.png"), &appv1.GetDocImageResponse{})
	theirs, none := guest.docImage(t, b, "diagram.png").GetError(), guest.docImage(t, "none", "diagram.png").GetError()
	if theirs.GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND || strings.ReplaceAll(theirs.GetMessage(), b, "none") != none.GetMessage() {
		t.Errorf("another review answers %v, want as one that doesn't exist: %v", theirs, none)
	}
}
