package reviews

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/appapi"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// writeDoc is a test command that writes the review's shared doc: it replaces the file with the
// request's new text and records it as the owner's version.
type writeDoc struct {
	// inside, when set, runs once the version is recorded, in the command's transaction, which fails
	// with its error.
	inside func() error
	runs   atomic.Int32
}

func (h *harness) writeDocCommand(t *testing.T) *writeDoc {
	t.Helper()
	w := &writeDoc{}
	commandWritingDoc(h.svc, h.router, "TestWriteDoc", (*appv1.EditDocRequest).GetReview, func(ctx context.Context, call appapi.Call, req *appv1.EditDocRequest) (*appv1.EditDocResponse, error) {
		w.runs.Add(1)
		r, err := h.st.Review(ctx, req.GetReview())
		if err != nil {
			return nil, err
		}
		if err := replaceFile(filepath.Join(r.RootDir, r.DocPath), req.GetNewText()); err != nil {
			return nil, err
		}
		if _, err := h.svc.recordWritten(ctx, req.GetReview(), []byte(req.GetNewText()), store.OwnerAuthor(connDevice(call))); err != nil {
			return nil, err
		}
		if w.inside != nil {
			if err := w.inside(); err != nil {
				return nil, err
			}
		}
		return &appv1.EditDocResponse{}, nil
	})
	return w
}

// replaceFile writes content to a temporary file and renames it over path, so a read never sees it
// half-written.
func replaceFile(path, content string) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func writeDocRequest(handle, text string) *appv1.EditDocRequest {
	return &appv1.EditDocRequest{Review: handle, NewText: text}
}

// authoredVersions lists the review's doc versions, each as "author: content".
func (h *harness) authoredVersions(t *testing.T, handle string) []string {
	t.Helper()
	ctx := context.Background()
	vs, err := h.st.DocVersions(ctx, handle, store.SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, v := range vs {
		full, err := h.st.DocVersion(ctx, handle, store.SharedDoc, v.Number)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, fmt.Sprintf("%s: %s", v.Author.Kind, full.Content))
	}
	return out
}

func wantVersions(t *testing.T, h *harness, handle string, want ...string) {
	t.Helper()
	if got := h.authoredVersions(t, handle); !slices.Equal(got, want) {
		t.Fatalf("versions %q, want %q", got, want)
	}
}

// tick sends the watch a poll without waiting for it to be done.
func (h *harness) tick(t *testing.T) {
	t.Helper()
	select {
	case h.ticks <- time.Time{}:
	case <-time.After(waitTimeout):
		t.Fatal("no watch polling")
	}
}

func waitOn(t *testing.T, c <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(waitTimeout):
		t.Fatalf("%s: timed out", what)
	}
}

func (h *harness) recordingFree(t *testing.T) {
	t.Helper()
	if !h.svc.recording.TryLock() {
		t.Fatal("the recording lock is still held")
	}
	h.svc.recording.Unlock()
}

func TestCommandWritingDoc(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	cmd := h.writeDocCommand(t)
	var held bool
	cmd.inside = func() error {
		if held = !h.svc.recording.TryLock(); !held {
			h.svc.recording.Unlock()
		}
		return nil
	}
	// The agent's change, which nothing watched: the command records it first, as the file's.
	h.write(t, "docs/spec.md", "# Spec\n\nThe agent's.")
	res, _ := d.command(t, "w1", "TestWriteDoc", writeDocRequest(sh.Handle, "# Spec\n\nThe owner's."))
	if res.GetError() != nil {
		t.Fatalf("response %v, want a result", res)
	}
	if !held {
		t.Error("the command ran without the recording lock")
	}
	h.recordingFree(t)
	wantVersions(t, h, sh.Handle, "file: # Spec", "file: # Spec\n\nThe agent's.", "owner: # Spec\n\nThe owner's.")
}

func TestRecordWrittenOutsideCommandWritingDoc(t *testing.T) {
	h := newHarness(t)
	sh, other := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	// No command, then a command that writes the other review's doc.
	for _, ctx := range []context.Context{context.Background(), context.WithValue(context.Background(), docWriteKey{}, &docWrite{handle: other.Handle})} {
		_, err := h.svc.recordWritten(ctx, sh.Handle, []byte("# Mine"), store.FileAuthor)
		if !errors.Is(err, errNotWritingDoc) {
			t.Fatalf("recordWritten = %v, want %v", err, errNotWritingDoc)
		}
	}
	wantVersions(t, h, sh.Handle, "file: # Spec")
	wantVersions(t, h, other.Handle, "file: # Other")
}

func TestCommandWritingDocWithWatch(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.watch(t, sh.Handle)
	d := h.connect(t)
	h.writeDocCommand(t)
	// The watch polls all along, recording what it reads while the agent and the commands write.
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			select {
			case h.ticks <- time.Time{}:
			case <-stop:
				return
			}
			<-h.polled
		}
	}()
	want := []string{"file: # Spec"}
	for i := range 30 {
		agent, owner := fmt.Sprintf("# Spec\n\nThe agent's %d.", i), fmt.Sprintf("# Spec\n\nThe owner's %d.", i)
		if err := replaceFile(h.path("docs/spec.md"), agent); err != nil {
			t.Fatal(err)
		}
		res, _ := d.command(t, fmt.Sprint("w", i), "TestWriteDoc", writeDocRequest(sh.Handle, owner))
		if res.GetError() != nil {
			t.Fatalf("response %v, want a result", res)
		}
		want = append(want, "file: "+agent, "owner: "+owner)
	}
	close(stop)
	waitOn(t, stopped, "the watch's last poll")
	h.settle(t)
	wantVersions(t, h, sh.Handle, want...)
}

func TestCommandWritingDocAfterStaleRead(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.watch(t, sh.Handle)
	d := h.connect(t)
	h.writeDocCommand(t)
	h.write(t, "docs/spec.md", "# Spec\n\nThe agent's.")
	for range settlePolls {
		h.poll(t)
	}
	// The watch reads the agent's text, and holds it while the command records it, then writes and
	// records the owner's.
	paused := make(chan struct{})
	h.pauseRead <- paused
	h.tick(t)
	waitOn(t, paused, "the watch's read")
	res, _ := d.command(t, "w1", "TestWriteDoc", writeDocRequest(sh.Handle, "# Spec\n\nThe owner's."))
	if res.GetError() != nil {
		t.Fatalf("response %v, want a result", res)
	}
	paused <- struct{}{}
	waitOn(t, h.polled, "the watch's poll")
	h.settle(t)
	wantVersions(t, h, sh.Handle, "file: # Spec", "file: # Spec\n\nThe agent's.", "owner: # Spec\n\nThe owner's.")
}

func TestCommandWritingDocFails(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.watch(t, sh.Handle)
	d := h.connect(t)
	cmd := h.writeDocCommand(t)
	cmd.inside = func() error { return errors.New("failing") }
	d.sendCommand(t, "w1", "TestWriteDoc", writeDocRequest(sh.Handle, "# Spec\n\nThe owner's."))
	// The delivery is left unhandled, ending the connection, and its version undone.
	select {
	case <-d.served:
	case <-time.After(waitTimeout):
		t.Fatal("the connection didn't end")
	}
	h.recordingFree(t)
	wantVersions(t, h, sh.Handle, "file: # Spec")
	// What the command wrote is the file's, which the watch records.
	h.settle(t)
	wantVersions(t, h, sh.Handle, "file: # Spec", "file: # Spec\n\nThe owner's.")
}

func TestCommandWritingDocResent(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	cmd := h.writeDocCommand(t)
	first, _ := d.command(t, "w1", "TestWriteDoc", writeDocRequest(sh.Handle, "# Spec\n\nThe owner's."))
	// The agent's change, which a command writing the doc would record.
	h.write(t, "docs/spec.md", "# Spec\n\nThe agent's.")
	again, _ := d.command(t, "w1", "TestWriteDoc", writeDocRequest(sh.Handle, "# Spec\n\nThe owner's."))
	if !proto.Equal(first, again) || cmd.runs.Load() != 1 {
		t.Fatalf("resent: %v after %v, %d runs; want the first response and one run", again, first, cmd.runs.Load())
	}
	wantVersions(t, h, sh.Handle, "file: # Spec", "owner: # Spec\n\nThe owner's.")
}
