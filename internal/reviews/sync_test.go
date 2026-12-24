package reviews

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// device is a paired browser's end of a connection to the harness's registry.
type device struct {
	*channel.Session
	n int
	// served is what the registry's Serve of the connection returned, once it ends.
	served chan error
}

func (h *harness) connect(t *testing.T) *device {
	t.Helper()
	d, err := h.connectAs(t, channeltest.Pair(t, h.st))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// connectAs opens a connection from dev, and sends the first message, after which the registry
// registers it.
func (h *harness) connectAs(t *testing.T, dev channeltest.Browser) (*device, error) {
	t.Helper()
	devT, instT := channeltest.Pipe()
	served := make(chan error, 1)
	go func() { served <- h.reg.Serve(instT) }()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, dev.ECDH, h.instance)
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { s.Close() })
	d := &device{Session: s, served: served}
	// The registry registers the connection on its first message; the instance refuses an unpaired
	// device only then, its handshake having nothing to answer.
	if _, err := d.tryCall("ListDocVersions", &appv1.ListDocVersionsRequest{}); err != nil {
		return nil, err
	}
	return d, nil
}

// call sends a query and returns its response, failing if an event comes first.
func (d *device) call(t *testing.T, method string, params proto.Message) *appv1.Response {
	t.Helper()
	res, err := d.tryCall(method, params)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func (d *device) tryCall(method string, params proto.Message) (*appv1.Response, error) {
	d.n++
	p, err := anypb.New(params)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := d.Send(ctx, &appv1.Request{Id: fmt.Sprint(d.n), Method: method, Params: p}); err != nil {
		return nil, err
	}
	a, err := d.Receive(ctx)
	if err != nil {
		return nil, err
	}
	var res appv1.Response
	if err := a.UnmarshalTo(&res); err != nil {
		return nil, fmt.Errorf("got %s, want a response: %w", a.GetTypeUrl(), err)
	}
	return &res, nil
}

func (d *device) receive(t *testing.T, into proto.Message) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := d.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.UnmarshalTo(into); err != nil {
		t.Fatalf("got %s, want %T", a.GetTypeUrl(), into)
	}
}

// event returns the next event the device receives, and its payload in into.
func (d *device) event(t *testing.T, into proto.Message) *appv1.Event {
	t.Helper()
	var ev appv1.Event
	d.receive(t, &ev)
	if err := ev.GetPayload().UnmarshalTo(into); err != nil {
		t.Fatalf("event %s, want %T", ev.GetPayload().GetTypeUrl(), into)
	}
	return &ev
}

// noEvent checks that no event is waiting: events are sent before whatever caused them returns, so a
// query sent now is answered first.
func (d *device) noEvent(t *testing.T) {
	t.Helper()
	d.call(t, "ListDocVersions", &appv1.ListDocVersionsRequest{})
}

func result[M proto.Message](t *testing.T, res *appv1.Response, into M) M {
	t.Helper()
	if err := res.GetResult().UnmarshalTo(into); err != nil {
		t.Fatalf("response %v: %v", res, err)
	}
	return into
}

func (d *device) subscribe(t *testing.T, handle string, since *uint64) *appv1.SubscribeReviewResponse {
	t.Helper()
	return result(t, d.call(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handle, SinceRevision: since}), &appv1.SubscribeReviewResponse{})
}

func (d *device) snapshot(t *testing.T, handle string) *appv1.ReviewSnapshot {
	t.Helper()
	snap := d.subscribe(t, handle, nil).GetSnapshot()
	if snap == nil {
		t.Fatal("no snapshot")
	}
	return snap
}

func wantVersion(t *testing.T, v *appv1.DocVersion, number uint64, content string) {
	t.Helper()
	if v.GetInfo().GetNumber() != number || string(v.GetContent()) != content || len(v.GetInfo().GetHash()) != 64 || v.GetInfo().GetRecordedAt() == nil {
		t.Fatalf("version = %v, want number %d with %q, its hash and time", v, number, content)
	}
}

func wantError(t *testing.T, res *appv1.Response, code appv1.ErrorCode) {
	t.Helper()
	if res.GetError().GetCode() != code {
		t.Fatalf("response %v, want error %s", res, code)
	}
}

func (h *harness) versions(t *testing.T, handle string) []uint64 {
	t.Helper()
	vs, err := h.st.DocVersions(context.Background(), handle, store.SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	var out []uint64
	for _, v := range vs {
		out = append(out, uint64(v.Number))
	}
	return out
}

func (h *harness) waitStopped(t *testing.T, what string) {
	t.Helper()
	select {
	case <-h.stopped:
	case <-time.After(waitTimeout):
		t.Fatalf("watch still polling %s", what)
	}
}

func TestSubscribeReviewReturnsASnapshot(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	snap := d.snapshot(t, sh.Handle)
	if snap.GetRevision() != 0 || snap.GetDocPath() != "docs/spec.md" || snap.GetListening() || snap.GetEnded() || snap.GetUnavailable() != nil {
		t.Errorf("snapshot = %v, want revision 0 of docs/spec.md, not listening, open", snap)
	}
	wantVersion(t, snap.GetDoc(), 1, "# Spec")
}

func TestSubscribeReviewRefusesUnknownReviewsAndUntrustedDevices(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	wantError(t, d.call(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: "unknown"}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	// A browser not paired with the instance never gets a connection to subscribe on.
	if _, err := h.connectAs(t, channeltest.NewBrowser(t)); err == nil {
		t.Error("an unpaired browser connected")
	}
	if err := os.WriteFile(h.path("docs/spec.md"), []byte("# Changed"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Nothing watched the doc for it.
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1}) {
		t.Errorf("versions = %v, want only the shared one", got)
	}
}

// In a delivery's transaction, subscribing would record the doc while holding the store's connection,
// and the delivery would keep the whole snapshot as its reply.
func TestSubscribeReviewInADeliveryEndsTheConnectionAndStoresNothing(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	params, err := anypb.New(&appv1.SubscribeReviewRequest{Review: sh.Handle})
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: "sub", Method: "SubscribeReview", Params: params})
	if err != nil {
		t.Fatal(err)
	}
	dev := channeltest.Pair(t, h.st)
	// Handled once, the id would be acknowledged on the second connection.
	for i := range 2 {
		d, err := h.connectAs(t, dev)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		if err := d.Send(ctx, &channelv1.Delivery{Id: "sub", Message: req}); err != nil {
			t.Fatal(err)
		}
		if m, err := d.Receive(ctx); err == nil {
			t.Fatalf("connection %d: got %s, want the connection to end", i+1, m.GetTypeUrl())
		}
		select {
		case err := <-d.served:
			if !errors.Is(err, channel.ErrRejected) {
				t.Errorf("connection %d ended with %v, want a rejected message", i+1, err)
			}
		case <-ctx.Done():
			t.Fatalf("connection %d didn't end", i+1)
		}
	}
}

func TestRecordingADocVersionRefusesToRunInATransaction(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.write(t, "docs/spec.md", "# Changed")
	ctx := context.Background()
	err := h.st.Tx(ctx, func(ctx context.Context) error { return h.svc.RecordDocVersion(ctx, sh.Handle) })
	if !errors.Is(err, errRecordingInTx) {
		t.Errorf("recording in a transaction: %v, want %v", err, errRecordingInTx)
	}
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1}) {
		t.Errorf("versions = %v, want only the shared one", got)
	}
}

func TestDocChangesBecomeEvents(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	h.write(t, "docs/spec.md", "# Spec v2")
	h.settle(t)
	var dc appv1.DocChanged
	ev := d.event(t, &dc)
	if ev.GetRevision() != 1 || ev.GetScope().GetReview() != sh.Handle {
		t.Errorf("event %v, want revision 1 of the review", ev)
	}
	wantVersion(t, dc.GetVersion(), 2, "# Spec v2")

	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	if ev := d.event(t, &dc); ev.GetRevision() != 2 || dc.GetUnavailable().GetReason() == "" {
		t.Fatalf("event after delete = %v %v, want the unavailable form at revision 2", ev, &dc)
	}
	// The snapshot keeps the last version readable, saying the doc is gone.
	other := h.connect(t)
	snap := other.snapshot(t, sh.Handle)
	if snap.GetUnavailable().GetReason() != dc.GetUnavailable().GetReason() || snap.GetRevision() != 2 {
		t.Errorf("snapshot = %v, want unavailable at revision 2", snap)
	}
	wantVersion(t, snap.GetDoc(), 2, "# Spec v2")

	// Back as it was: the same version, no longer unavailable.
	h.write(t, "docs/spec.md", "# Spec v2")
	h.settle(t)
	d.event(t, &dc)
	wantVersion(t, dc.GetVersion(), 2, "# Spec v2")
	other.event(t, &appv1.DocChanged{})

	// Of another size: the watch can't tell a rewrite of the same size within the file system's
	// timestamp granularity.
	h.write(t, "docs/spec.md", "# Spec three")
	h.settle(t)
	d.event(t, &dc)
	wantVersion(t, dc.GetVersion(), 3, "# Spec three")
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2, 3}) {
		t.Errorf("versions = %v, want 1 2 3", got)
	}
}

func TestSubscribeReviewResumes(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, store.WithKeptReviewEvents(4))
	sh := h.share(t, "docs/spec.md")
	record := func(content string) {
		t.Helper()
		h.write(t, "docs/spec.md", content)
		if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil {
			t.Fatal(err)
		}
	}
	listen := func(on bool) {
		t.Helper()
		if err := h.svc.SetListening(ctx, sh.Handle, on); err != nil {
			t.Fatal(err)
		}
	}
	record("# v2") // revision 1
	listen(true)   // 2
	record("# v3") // 3
	listen(false)  // 4
	record("# v4") // 5
	d := h.connect(t)
	rev := func(n uint64) *uint64 { return &n }

	res := d.subscribe(t, sh.Handle, rev(1)).GetEvents()
	if res.GetRevision() != 5 || len(res.GetEvents()) != 3 {
		t.Fatalf("events since 1 = %v, want 3 up to revision 5", res)
	}
	var l appv1.ListeningChanged
	for i, want := range []bool{true, false} {
		ev := res.GetEvents()[i]
		if err := ev.GetPayload().UnmarshalTo(&l); err != nil || l.GetListening() != want || ev.GetRevision() != uint64(i*2+2) || ev.GetScope().GetReview() != sh.Handle {
			t.Errorf("event %d = %v, want ListeningChanged %v at revision %d", i, ev, want, i*2+2)
		}
	}
	// The doc changes fold into one for the latest version, whole, last.
	var dc appv1.DocChanged
	if err := res.GetEvents()[2].GetPayload().UnmarshalTo(&dc); err != nil {
		t.Fatal(err)
	}
	wantVersion(t, dc.GetVersion(), 4, "# v4")

	if res := d.subscribe(t, sh.Handle, rev(5)).GetEvents(); res.GetRevision() != 5 || len(res.GetEvents()) != 0 {
		t.Errorf("events since the current revision = %v, want none", res)
	}
	// Revision 1 is no longer kept; 9 is past the review's.
	for _, since := range []uint64{0, 9} {
		if snap := d.subscribe(t, sh.Handle, rev(since)).GetSnapshot(); snap.GetRevision() != 5 {
			t.Errorf("subscribing since %d = %v, want a snapshot at revision 5", since, snap)
		}
	}

	// A new version, then the doc gone: the version still comes, then the unavailable form.
	record("# v5") // 6
	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil { // 7
		t.Fatal(err)
	}
	// A device that wasn't subscribed meanwhile.
	res = h.connect(t).subscribe(t, sh.Handle, rev(5)).GetEvents()
	if res.GetRevision() != 7 || len(res.GetEvents()) != 2 {
		t.Fatalf("events since 5 = %v, want 2 up to revision 7", res)
	}
	if ev := res.GetEvents()[0]; ev.GetRevision() != 6 || ev.GetPayload().UnmarshalTo(&dc) != nil {
		t.Fatalf("first event = %v, want DocChanged at revision 6", ev)
	}
	wantVersion(t, dc.GetVersion(), 5, "# v5")
	if ev := res.GetEvents()[1]; ev.GetRevision() != 7 || ev.GetPayload().UnmarshalTo(&dc) != nil || dc.GetUnavailable().GetReason() == "" {
		t.Errorf("second event = %v, want DocChanged unavailable at revision 7", ev)
	}
}

func TestDocVersionsAreServedAcrossRestarts(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.write(t, "docs/spec.md", "# Spec v2")
	if err := h.svc.RecordDocVersion(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	h.stop()
	h.start(t, h.dbPath)

	d := h.connect(t)
	list := result(t, d.call(t, "ListDocVersions", &appv1.ListDocVersionsRequest{Review: sh.Handle}), &appv1.ListDocVersionsResponse{}).GetVersions()
	if len(list) != 2 || list[0].GetNumber() != 1 || list[1].GetNumber() != 2 || list[0].GetHash() == list[1].GetHash() {
		t.Errorf("versions = %v, want 1 and 2", list)
	}
	v := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 1}), &appv1.GetDocVersionResponse{}).GetVersion()
	wantVersion(t, v, 1, "# Spec")
	wantError(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 3}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	wantError(t, d.call(t, "ListDocVersions", &appv1.ListDocVersionsRequest{Review: "unknown"}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
}

func TestDocIsRecordedOnlyWhileWatched(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")

	// Changes while watched give one version each.
	sub := h.watch(t, sh.Handle)
	// Of different sizes, as in TestDocChangesBecomeEvents.
	for _, c := range []string{"# Spec v2", "# Spec three"} {
		h.write(t, "docs/spec.md", c)
		h.settle(t)
	}
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2, 3}) {
		t.Fatalf("versions while watched = %v, want 1 2 3", got)
	}
	sub.Close()
	h.waitStopped(t, "without subscribers")

	// Several changes while unwatched give one version when the next watch starts.
	h.write(t, "docs/spec.md", "# Spec v4")
	h.write(t, "docs/spec.md", "# Spec v5")
	sub = h.watch(t, sh.Handle)
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2, 3, 4}) {
		t.Fatalf("versions after the next watch = %v, want 1 to 4", got)
	}
	if v, _ := h.st.DocVersion(ctx, sh.Handle, store.SharedDoc, 4); string(v.Content) != "# Spec v5" {
		t.Errorf("version 4 = %q, want the last change", v.Content)
	}
	sub.Close()
	h.waitStopped(t, "without subscribers")

	// An unchanged file at the next watch gives none.
	sub = h.watch(t, sh.Handle)
	if got := h.versions(t, sh.Handle); len(got) != 4 {
		t.Fatalf("versions after a watch of an unchanged doc = %v, want 4", got)
	}

	// The watch goes on once the review ended.
	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	h.write(t, "docs/spec.md", "# After")
	h.settle(t)
	if ev := next(t, sub); string(ev.Content) != "# After" {
		t.Errorf("event after the review ended = %+v, want the edit", ev)
	}
	if got := h.versions(t, sh.Handle); len(got) != 5 {
		t.Errorf("versions after the review ended = %v, want 5", got)
	}
	sub.Close()
}

func TestRecordDocVersion(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	h.write(t, "docs/spec.md", "# Replied")
	if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	var dc appv1.DocChanged
	d.event(t, &dc)
	wantVersion(t, dc.GetVersion(), 2, "# Replied")
	// Unchanged: nothing.
	if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	d.noEvent(t)
	if err := h.svc.RecordDocVersion(ctx, "unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("RecordDocVersion of an unknown review = %v, want ErrNotFound", err)
	}
}

func TestListeningChanged(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	if err := h.svc.SetListening(ctx, sh.Handle, true); err != nil {
		t.Fatal(err)
	}
	var l appv1.ListeningChanged
	if ev := d.event(t, &l); !l.GetListening() || ev.GetRevision() != 1 {
		t.Errorf("event %v %v, want listening at revision 1", ev, &l)
	}
	if err := h.svc.SetListening(ctx, sh.Handle, true); err != nil {
		t.Fatal(err)
	}
	d.noEvent(t)
	if snap := h.connect(t).snapshot(t, sh.Handle); !snap.GetListening() {
		t.Error("snapshot not listening")
	}

	// No agent waits once the daemon restarts.
	h.stop()
	h.start(t, h.dbPath)
	d = h.connect(t)
	snap := d.snapshot(t, sh.Handle)
	if snap.GetListening() || snap.GetRevision() != 2 {
		t.Errorf("snapshot after a restart = %v, want not listening at revision 2", snap)
	}
}

// The warning about a connection's integration goes on its open reviews alone, and holds until a
// daemon restarts.
func TestAgentWarningChanged(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	ended := h.share(t, "docs/spec.md")
	if err := h.svc.EndReview(ctx, ended.Handle); err != nil {
		t.Fatal(err)
	}
	other, err := h.svc.Share(ctx, Share{WorkingDir: h.work, Path: "docs/spec.md", AgentConnection: "conn-2"})
	if err != nil {
		t.Fatal(err)
	}
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	const warning = "the S.H.I.T. plugin in this session is from 1.0.0"
	if err := h.svc.SetAgentWarning(ctx, "conn-1", warning); err != nil {
		t.Fatal(err)
	}
	var w appv1.AgentWarningChanged
	if ev := d.event(t, &w); w.GetWarning() != warning || ev.GetRevision() != 1 {
		t.Errorf("event %v %v, want the warning at revision 1", ev, &w)
	}
	if err := h.svc.SetAgentWarning(ctx, "conn-1", warning); err != nil {
		t.Fatal(err)
	}
	d.noEvent(t)
	for handle, want := range map[string]string{sh.Handle: warning, ended.Handle: "", other.Handle: ""} {
		if got := h.connect(t).snapshot(t, handle).GetAgentWarning(); got != want {
			t.Errorf("snapshot of %s has warning %q, want %q", handle, got, want)
		}
	}

	h.stop()
	h.start(t, h.dbPath)
	snap := h.connect(t).snapshot(t, sh.Handle)
	if snap.GetAgentWarning() != "" || snap.GetRevision() != 2 {
		t.Errorf("snapshot after a restart = %v, want no warning at revision 2", snap)
	}
}

func TestReviewEnded(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	if ev := d.event(t, &appv1.ReviewEnded{}); ev.GetRevision() != 1 {
		t.Errorf("ReviewEnded at revision %d, want 1", ev.GetRevision())
	}
	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	d.noEvent(t)

	// An ended review stays open: a device that subscribes watches its doc as for any other.
	snap := h.connect(t).snapshot(t, sh.Handle)
	if !snap.GetEnded() || !snap.GetStaysOpen() {
		t.Errorf("snapshot = %v, want ended, staying open", snap)
	}
	wantVersion(t, snap.GetDoc(), 1, "# Spec")
	h.write(t, "docs/spec.md", "# After")
	h.settle(t)
	var changed appv1.DocChanged
	d.event(t, &changed)
	wantVersion(t, changed.GetVersion(), 2, "# After")
}

func TestReviewDeleted(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	deleted, swept := h.share(t, "docs/spec.md"), h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, deleted.Handle)
	d.snapshot(t, swept.Handle)
	if err := h.svc.SetListening(ctx, deleted.Handle, true); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ListeningChanged{})

	if err := h.svc.DeleteReview(ctx, deleted.Handle); err != nil {
		t.Fatal(err)
	}
	if ev := d.event(t, &appv1.ReviewDeleted{}); ev.GetRevision() != 2 || ev.GetScope().GetReview() != deleted.Handle {
		t.Errorf("ReviewDeleted %v, want revision 2 of the deleted review", ev)
	}
	wantError(t, d.call(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: deleted.Handle}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	// Deleted unused, by the sweep.
	h.clock.Advance(store.UnusedReviewLifetime + time.Millisecond)
	if _, err := h.st.DeleteUnusedReviews(ctx); err != nil {
		t.Fatal(err)
	}
	if ev := d.event(t, &appv1.ReviewDeleted{}); ev.GetRevision() != 1 || ev.GetScope().GetReview() != swept.Handle {
		t.Errorf("ReviewDeleted %v, want revision 1 of the swept review", ev)
	}
	for range 2 {
		h.waitStopped(t, "after the review was deleted")
	}
}

func TestUnsubscribeReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	// Subscribing again holds no second watch.
	d.snapshot(t, sh.Handle)
	result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}), &appv1.UnsubscribeReviewResponse{})
	h.waitStopped(t, "after unsubscribing")
	if err := h.svc.SetListening(ctx, sh.Handle, true); err != nil {
		t.Fatal(err)
	}
	d.noEvent(t)
	wantError(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: "unknown"}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	// A connection that ends lets go of its watch.
	d.snapshot(t, sh.Handle)
	d.Close()
	h.waitStopped(t, "after the connection ended")
}

func TestRequestsMarkTheReviewUsed(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	for _, req := range []struct {
		method string
		params proto.Message
	}{
		{"SubscribeReview", &appv1.SubscribeReviewRequest{Review: sh.Handle}},
		{"ListDocVersions", &appv1.ListDocVersionsRequest{Review: sh.Handle}},
		{"GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 1}},
		{"UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}},
	} {
		h.clock.Advance(time.Hour)
		if res := d.call(t, req.method, req.params); res.GetError() != nil {
			t.Fatalf("%s: %v", req.method, res.GetError())
		}
		if r, _ := h.st.Review(context.Background(), sh.Handle); !r.LastUsedAt.Equal(h.clock.Now()) {
			t.Errorf("%s: last used %v, want now", req.method, r.LastUsedAt)
		}
	}
}
