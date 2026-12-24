package reviews

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// editDoc has characters of two UTF-16 code units and of several bytes before its block, so a range in
// code units isn't one in bytes.
const editDoc = "# Café 😀\n\nThe café opens at nine.\n\nThe agent's paragraph."

// editReq is the owner's edit of block, the first occurrence in base, made on version base.
func editReq(handle string, version uint64, base, block, newText string) *appv1.EditDocRequest {
	s := strings.Index(base, block)
	r := placement.RangeOf(base, s, s+len(block))
	return &appv1.EditDocRequest{
		Review:      handle,
		BaseVersion: version,
		Range:       &appv1.SourceRange{Start: uint64(r.Start), End: uint64(r.End)},
		OldText:     block,
		NewText:     newText,
	}
}

func (h *harness) file(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(h.path(name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func (h *harness) edits(t *testing.T, handle string) []store.DocEdit {
	t.Helper()
	es, err := h.st.DocEdits(context.Background(), handle)
	if err != nil {
		t.Fatal(err)
	}
	return es
}

func TestEditDocMergesOntoTheLatestVersion(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d, browser := h.connectNamed(t, "Chrome on Android")
	d.subscribe(t, sh.Handle, nil)
	th := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, Quote: "agent's"})
	// The agent's change, which nothing watched: the edit records it first, then merges onto it.
	agents := "# Café 😀 ☕\n\nThe café opens at nine.\n\nThe agent's new paragraph."
	h.write(t, "docs/spec.md", agents)

	res, evs := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))

	merged := "# Café 😀 ☕\n\nThe café opens at ten.\n\nThe agent's new paragraph."
	if got := h.file(t, "docs/spec.md"); got != merged {
		t.Fatalf("file %q, want %q", got, merged)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "file: "+agents, "owner: "+merged)
	r, err := h.st.Review(context.Background(), sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	want := &appv1.EditDocResponse{Outcome: &appv1.EditDocResponse_Saved{Saved: &appv1.EditSaved{Version: 3}}, Revision: uint64(r.Revision)}
	if got := result(t, res, &appv1.EditDocResponse{}); !proto.Equal(got, want) {
		t.Fatalf("EditDoc = %v, want %v", got, want)
	}

	if len(evs) != 3 {
		t.Fatalf("events %v, want the agent's version, the owner's and the unread edit", evs)
	}
	wantUnreadEdits(t, "the save", evs, &appv1.UnreadEdits{Count: 1})
	owner := oneEvent(t, evs[1:2], uint64(r.Revision)-1, &appv1.DocChanged{}).GetVersion()
	wantInfo := &appv1.DocVersionInfo{Number: 3, Author: appv1.Author_AUTHOR_OWNER, Device: &appv1.Device{Id: browser.ID, Description: "Chrome on Android"}}
	if info := owner.GetInfo(); info.GetNumber() != 3 || info.GetAuthor() != wantInfo.Author || !proto.Equal(info.GetDevice(), wantInfo.Device) || string(owner.GetContent()) != merged {
		t.Errorf("DocChanged %v, want version 3 by %v", owner, wantInfo)
	}
	if ps := owner.GetPlacements(); len(ps) != 1 || ps[0].GetThread() != th.GetThread() || ps[0].GetVersion() != 3 {
		t.Errorf("placements %v, want thread %d's in version 3", ps, th.GetThread())
	}

	s := strings.Index(merged, "The café opens at ten.")
	at := placement.RangeOf(merged, s, s+len("The café opens at ten."))
	es := h.edits(t, sh.Handle)
	if len(es) != 1 {
		t.Fatalf("edits %+v, want one", es)
	}
	e := es[0]
	if e.Before != 2 || e.After != 3 || e.Start != int64(at.Start) || e.End != int64(at.End) || e.NewBytes != int64(len("The café opens at ten.")) || e.Device.ID != browser.ID {
		t.Errorf("edit %+v, want 2 to 3 at %v by %s", e, at, browser.ID)
	}
}

// New text added between blocks, as the margin's "+" sends it: an empty range, and new blocks with their blank
// lines, written and recorded as typed, onto a change meanwhile to the block before it.
func TestEditDocInsertsNewBlocks(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	agents := strings.Replace(editDoc, "nine", "eight", 1)
	h.write(t, "docs/spec.md", agents)
	const newText = "\n\nA new *paragraph*.\n\n- a new item\n  - nested\n\n```mermaid\ngraph TD\n  A --> B\n```"
	s := strings.Index(editDoc, "\n\nThe agent's")
	at := placement.RangeOf(editDoc, s, s)

	res, _ := d.command(t, "e1", "EditDoc", &appv1.EditDocRequest{
		Review:      sh.Handle,
		BaseVersion: 1,
		Range:       &appv1.SourceRange{Start: uint64(at.Start), End: uint64(at.End)},
		NewText:     newText,
	})

	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 3 {
		t.Fatalf("EditDoc = %v, want saved as version 3", res)
	}
	s = strings.Index(agents, "\n\nThe agent's")
	want := agents[:s] + newText + agents[s:]
	if got := h.file(t, "docs/spec.md"); got != want {
		t.Errorf("file %q, want %q", got, want)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "file: "+agents, "owner: "+want)
}

func TestEditDocConflict(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	agents := "# Café 😀 ☕\n\nThe café opens at eight.\n\nThe agent's paragraph."
	h.write(t, "docs/spec.md", agents)

	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))

	s := strings.Index(agents, "The café opens at eight.")
	at := placement.RangeOf(agents, s, s+len("The café opens at eight."))
	conflict := result(t, res, &appv1.EditDocResponse{}).GetConflict()
	want := &appv1.EditConflict{Version: 2, Range: &appv1.SourceRange{Start: uint64(at.Start), End: uint64(at.End)}}
	if !proto.Equal(conflict, want) {
		t.Fatalf("EditDoc = %v, want conflict %v", res, want)
	}
	if got := h.file(t, "docs/spec.md"); got != agents {
		t.Errorf("file %q, want the agent's", got)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "file: "+agents)
	if es := h.edits(t, sh.Handle); len(es) != 0 {
		t.Errorf("edits %+v, want none", es)
	}
}

// An edit the agent already made changes nothing: no version, no edit.
func TestEditDocMadeMeanwhile(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	agents := strings.Replace(editDoc, "nine", "ten", 1)
	h.write(t, "docs/spec.md", agents)

	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))

	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 2 {
		t.Fatalf("EditDoc = %v, want saved as version 2", res)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "file: "+agents)
	if es := h.edits(t, sh.Handle); len(es) != 0 {
		t.Errorf("edits %+v, want none", es)
	}
}

func TestEditDocUpToTheDocSizeLimit(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	const block = "The café opens at nine."
	newText := block + strings.Repeat("x", files.MaxSize-len(editDoc))

	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, block, newText))

	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 2 {
		t.Fatalf("EditDoc = %v, want saved as version 2", res)
	}
	if got := len(h.file(t, "docs/spec.md")); got != files.MaxSize {
		t.Errorf("file of %d bytes, want %d", got, files.MaxSize)
	}
}

func TestEditDocRefuses(t *testing.T) {
	const block, newText = "The café opens at nine.", "The café opens at ten."
	tests := []struct {
		name string
		// before changes the doc or the service before the edit is sent.
		before func(t *testing.T, h *harness)
		// req changes the request.
		req  func(req *appv1.EditDocRequest)
		code appv1.ErrorCode
		// msg is in the refusal's message.
		msg string
		// file is the shared doc as the edit leaves it, editDoc when empty.
		file string
	}{
		{
			name: "unknown review",
			req:  func(req *appv1.EditDocRequest) { req.Review = "unknown" },
			code: appv1.ErrorCode_ERROR_CODE_NOT_FOUND,
			msg:  `no review "unknown"`,
		},
		{
			name:   "doc unreadable",
			before: func(t *testing.T, h *harness) { h.failRead <- fmt.Errorf("docs/spec.md: %w", files.ErrUnreadable) },
			code:   appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:    "The doc can't be read: docs/spec.md: can't be read",
		},
		{
			name: "doc deleted",
			before: func(t *testing.T, h *harness) {
				if err := os.Remove(h.path("docs/spec.md")); err != nil {
					t.Fatal(err)
				}
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc can't be read: docs/spec.md: no such file",
			file: "-",
		},
		{
			name: "doc moved",
			before: func(t *testing.T, h *harness) {
				if err := os.Rename(h.path("docs/spec.md"), h.path("docs/moved.md")); err != nil {
					t.Fatal(err)
				}
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc can't be read: docs/spec.md: no such file",
			file: "-",
		},
		{
			name: "doc replaced by a link to a copy",
			before: func(t *testing.T, h *harness) {
				h.write(t, "docs/copy.md", editDoc)
				if err := os.Remove(h.path("docs/spec.md")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("copy.md", h.path("docs/spec.md")); err != nil {
					t.Fatal(err)
				}
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc can't be written: docs/spec.md: not a regular file",
		},
		{
			name: "doc replaced by a link out of the root",
			before: func(t *testing.T, h *harness) {
				if err := os.Remove(h.path("docs/spec.md")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(h.outside, "secret.md"), h.path("docs/spec.md")); err != nil {
					t.Fatal(err)
				}
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc can't be read: docs/spec.md: outside the review's directory",
			file: "secret",
		},
		{
			name: "file changed between the record and the write",
			before: func(t *testing.T, h *harness) {
				h.svc.writeDoc = func(root, rel string, content []byte, was [sha256.Size]byte) error {
					h.write(t, "docs/spec.md", "# The agent's, late")
					return files.Write(root, rel, content, was)
				}
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc changed as the edit was saved",
			file: "# The agent's, late",
		},
		{
			name: "old text not the range's",
			req:  func(req *appv1.EditDocRequest) { req.OldText = "The café opens at noon." },
			code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT,
			msg:  "the old text isn't version 1's text in the range",
		},
		{
			name: "range outside the version",
			req:  func(req *appv1.EditDocRequest) { req.Range.End = uint64(len(editDoc)) },
			code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT,
			msg:  "isn't within version 1",
		},
		{
			name: "unknown version",
			req:  func(req *appv1.EditDocRequest) { req.BaseVersion = 9 },
			code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT,
			msg:  "the review has no version 9",
		},
		{
			name: "result over the doc size limit",
			req: func(req *appv1.EditDocRequest) {
				req.NewText = newText + strings.Repeat(" more", (files.MaxSize-len(editDoc))/5+2)
			},
			code: appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:  "The doc can be at most 1 MiB",
		},
		{
			name:   "new text over the review's device-authored bytes",
			before: func(t *testing.T, h *harness) { h.svc.bounds.DeviceBytes = int64(len(newText)) - 1 },
			code:   appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:    "the doc's edits can take at most",
		},
		{
			name:   "owner versions over their budget",
			before: func(t *testing.T, h *harness) { h.svc.bounds.OwnerVersionBytes = 1 },
			code:   appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
			msg:    "The versions a review's edits make can take at most 1 bytes",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t)
			sh := h.sharedAs(t, editDoc)
			d := h.connect(t)
			d.subscribe(t, sh.Handle, nil)
			if tt.before != nil {
				tt.before(t, h)
			}
			req := editReq(sh.Handle, 1, editDoc, block, newText)
			if tt.req != nil {
				tt.req(req)
			}
			res, evs := d.command(t, "e1", "EditDoc", req)
			if res.GetError().GetCode() != tt.code || !strings.Contains(res.GetError().GetMessage(), tt.msg) {
				t.Fatalf("EditDoc = %v, want %s %q", res, tt.code, tt.msg)
			}
			r, err := h.st.Review(context.Background(), sh.Handle)
			if err != nil {
				t.Fatal(err)
			}
			// An event past the stored revision follows a write the refusal undid.
			for _, ev := range evs {
				if ev.GetRevision() > uint64(r.Revision) {
					t.Errorf("event %v past the review's revision %d", ev, r.Revision)
				}
			}
			want := tt.file
			if want == "" {
				want = editDoc
			}
			got, err := os.ReadFile(filepath.Join(h.work, "docs/spec.md"))
			if want == "-" && !errors.Is(err, os.ErrNotExist) || want != "-" && string(got) != want {
				t.Errorf("file %q (%v), want %q", got, err, want)
			}
			vs, err := h.st.DocVersions(context.Background(), sh.Handle, store.SharedDoc)
			if err != nil {
				t.Fatal(err)
			}
			for _, v := range vs {
				if v.Author.Kind != store.ByFile {
					t.Errorf("version %d is the %s's, want only the file's", v.Number, v.Author.Kind)
				}
			}
			if es := h.edits(t, sh.Handle); len(es) != 0 {
				t.Errorf("edits %+v, want none", es)
			}
		})
	}
}

func TestEditDocResent(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	req := editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten.")
	first, _ := d.command(t, "e1", "EditDoc", req)
	edited := h.file(t, "docs/spec.md")
	// The agent's change after the edit, which a second run would record and merge onto.
	agents := edited + "\n\nThe agent's addition."
	h.write(t, "docs/spec.md", agents)
	again, _ := d.command(t, "e1", "EditDoc", req)
	if first.GetError() != nil || !proto.Equal(first, again) {
		t.Fatalf("resent: %v after %v; want the first response", again, first)
	}
	if got := h.file(t, "docs/spec.md"); got != agents {
		t.Errorf("file %q, want the agent's %q", got, agents)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "owner: "+edited)
	if es := h.edits(t, sh.Handle); len(es) != 1 {
		t.Errorf("edits %+v, want one", es)
	}
}

func TestEditDocOfEndedReview(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	if _, err := h.st.EndReview(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))
	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 2 {
		t.Fatalf("EditDoc of an ended review = %v, want saved as version 2", res)
	}
}

func TestOwnerVersionsAreNoActivity(t *testing.T) {
	h := newHarness(t)
	acts := h.activity()
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))
	if res.GetError() != nil {
		t.Fatalf("EditDoc = %v, want it saved", res)
	}
	wantActivity(t, acts, "the owner's edit")
	h.record(t, sh.Handle, editDoc)
	wantActivity(t, acts, "the file's version after it", Activity{Handle: sh.Handle})
}
