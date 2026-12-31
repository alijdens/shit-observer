package reviews

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// A review's state syncs by snapshot and revisions: every change is an
// event, stored with the review's next revision and sent to the connections subscribed to the review
// once it commits, so a device that missed some resumes from the last revision it had.

// change runs fn in a store transaction, or within the one ctx carries, such as a device command's. The
// events fn emits are sent once that transaction commits, and the store runs what follows commits in
// the order they committed, so events leave in revision order: a device drops an event older than one
// it has.
func (s *Service) change(ctx context.Context, fn func(ctx context.Context, st *store.Store) error) error {
	st := s.db()
	return st.Tx(ctx, func(ctx context.Context) error { return fn(ctx, st) })
}

// emit adds payload as the review's next event, stored as stored (payload when nil), and sends it to
// the devices subscribed to the review, and what a guest gets of it to the guests following it, once the store
// transaction ctx carries commits.
func (s *Service) emit(ctx context.Context, st *store.Store, handle string, payload, stored proto.Message) error {
	if stored == nil {
		stored = payload
	}
	a, err := anypb.New(stored)
	if err != nil {
		return err
	}
	b, err := proto.Marshal(a)
	if err != nil {
		return err
	}
	rev, err := st.AppendReviewEvent(ctx, handle, b)
	if err != nil {
		return err
	}
	st.OnCommit(ctx, func() { s.notify(handle) })
	if err := s.bus.Emit(ctx, appapi.Review(handle), uint64(rev), payload); err != nil {
		return err
	}
	return s.emitToGuests(ctx, st, handle, uint64(rev), payload)
}

// Activity is what the owner hears about while the review is on no screen: the agent's reply in a
// thread, a thread the agent opened, or a new version of the doc read from its file, whoever wrote it;
// not one the owner's edit made. Someone asking to join is
// one too, since they wait for the owner.
type Activity struct {
	Handle string
	// Thread is the thread the agent replied in or opened, and Text its comment; both are zero for the
	// doc.
	Thread int64
	Text   string
	// Opened says the agent opened Thread with Text.
	Opened bool
	// Asked says someone started waiting for the owner to let them in; Thread and Text are zero.
	Asked bool
}

// OnActivity has fn called with each Activity once the change it comes from commits. fn runs in the
// request that made the change, so it must not block.
func (s *Service) OnActivity(fn func(Activity)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onActivity = append(s.onActivity, fn)
}

// active tells the OnActivity functions about a once the store transaction ctx carries commits.
func (s *Service) active(ctx context.Context, st *store.Store, a Activity) {
	s.mu.Lock()
	fns := slices.Clone(s.onActivity)
	s.mu.Unlock()
	st.OnCommit(ctx, func() {
		for _, fn := range fns {
			fn(a)
		}
	})
}

var errRecordingInTx = errors.New("recording a doc version takes the recording lock, then a transaction: it can't run inside one")

// sharedDoc is the review's shared doc as a file of it. Its messages don't name it by path.
var sharedDoc = store.ReviewFile{Ordinal: store.SharedDoc}

// recordDoc records the file of the review read returns as its latest version and emits its change,
// unless it is the latest version already; a file that can't be read is recorded as unavailable. A
// deleted review records nothing.
func (s *Service) recordDoc(ctx context.Context, handle string, file store.ReviewFile, read func() DocEvent) error {
	// Taking the lock inside a transaction would hold the store's only connection while waiting for
	// whoever holds the lock, who waits for the connection.
	st := s.db()
	if st.InTx(ctx) {
		return errRecordingInTx
	}
	s.recording.Lock()
	defer s.recording.Unlock()
	return s.recordLocked(ctx, handle, file, read())
}

// recordLocked is recordDoc with the recording lock held, recording ev.
func (s *Service) recordLocked(ctx context.Context, handle string, file store.ReviewFile, ev DocEvent) error {
	if errors.Is(ev.Err, files.ErrChanged) {
		// Caught mid-swap: the watch reads it again.
		return nil
	}
	st := s.db()
	err := st.Tx(ctx, func(ctx context.Context) error {
		if ev.Err != nil {
			changed, err := st.SetDocUnavailable(ctx, handle, file.Ordinal, ev.Err.Error())
			if err != nil || !changed {
				return err
			}
			gone := &appv1.DocUnavailable{Reason: ev.Err.Error()}
			if file.Ordinal != store.SharedDoc {
				return s.emit(ctx, st, handle, &appv1.FileChanged{Path: file.Path, Change: &appv1.FileChanged_Unavailable{Unavailable: gone}}, nil)
			}
			return s.emit(ctx, st, handle, &appv1.DocChanged{Change: &appv1.DocChanged_Unavailable{Unavailable: gone}}, nil)
		}
		_, err := s.recordVersion(ctx, st, handle, file, ev.Content, store.FileAuthor)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	return err
}

// recordVersion records content as the latest version of a file of the review, made by author, and emits
// its change, unless it is the latest version already and the file was readable, in the store
// transaction ctx carries. It returns the latest version.
func (s *Service) recordVersion(ctx context.Context, st *store.Store, handle string, file store.ReviewFile, content []byte, author store.VersionAuthor) (store.DocVersion, error) {
	v, isNew, err := st.RecordDocVersion(ctx, handle, file.Ordinal, content, author)
	if err != nil {
		return v, err
	}
	back, err := st.SetDocUnavailable(ctx, handle, file.Ordinal, "")
	if err != nil || (!isNew && !back) {
		return v, err
	}
	if isNew {
		if err := s.placeAll(ctx, st, handle, file.Ordinal, v.Number); err != nil {
			return v, err
		}
		// The owner's own edit isn't the agent's activity, and the activity owners hear about is the
		// shared doc's.
		if v.Author.Kind != store.ByOwner && file.Ordinal == store.SharedDoc {
			s.active(ctx, st, Activity{Handle: handle})
		}
	}
	full, err := s.docVersion(ctx, st, handle, file.Ordinal, v)
	if err != nil {
		return v, err
	}
	// The stored event needs only the number: a resumed subscription folds doc changes into the latest
	// version, read whole then.
	short := &appv1.DocVersion{Info: full.GetInfo()}
	if file.Ordinal != store.SharedDoc {
		return v, s.emit(ctx, st, handle, fileChanged(file.Path, full), fileChanged(file.Path, short))
	}
	return v, s.emit(ctx, st, handle, docChanged(full), docChanged(short))
}

// A command that writes a review's shared doc runs under the recording lock, so the watch records
// nothing between the file as the command found it and what it wrote.

// commandWritingDoc registers h as method's endpoint, a command that writes the shared doc of the review
// review(req) names. A delivery of it not handled yet runs under the recording lock, once the file is
// recorded as it is now (writingDoc), and h records the version it writes with recordWritten.
func commandWritingDoc[Req, Res proto.Message](s *Service, r *appapi.Router, method string, review func(Req) string, h func(context.Context, appapi.Call, Req) (Res, error)) {
	appapi.GuardedCommand(r, method, func(ctx context.Context, req Req, handle func(context.Context) error) error {
		return s.writingDoc(ctx, review(req), handle)
	}, h)
}

// docWriteKey is the context key of the docWrite a command that writes a review's shared doc runs with.
type docWriteKey struct{}

// docWrite is a delivery, run by writingDoc, that writes a review's shared doc.
type docWrite struct {
	handle string
	// written is the content the delivery recorded as a version, nil until it does.
	written []byte
}

// writingDoc runs handle, the transaction of a delivery that writes the review's shared doc, under the
// recording lock, taken before the store's connection as in recordDoc: it records the file as it is
// now, runs handle, and once handle committed a version it wrote, makes it what the watch last read
// before letting go of the lock. An unknown review records nothing: the command refuses it.
func (s *Service) writingDoc(ctx context.Context, handle string, run func(context.Context) error) error {
	st := s.db()
	if st.InTx(ctx) {
		return errRecordingInTx
	}
	s.recording.Lock()
	defer s.recording.Unlock()
	r, err := st.Review(ctx, handle)
	switch {
	case err == nil:
		if err := s.recordLocked(ctx, handle, sharedDoc, s.read(r)); err != nil {
			return err
		}
	case !errors.Is(err, store.ErrNotFound):
		return err
	}
	w := &docWrite{handle: handle}
	if err := run(context.WithValue(ctx, docWriteKey{}, w)); err != nil {
		return err
	}
	if w.written != nil {
		s.wrote(handle, w.written)
	}
	return nil
}

var errNotWritingDoc = errors.New("recording a version inside a command takes a command that writes the review's doc")

// recordWritten records content, which a command registered with commandWritingDoc wrote to the review's
// shared doc, as the review's latest version, made by author, and emits its DocChanged, in the command's
// transaction ctx carries. It returns the latest version.
func (s *Service) recordWritten(ctx context.Context, handle string, content []byte, author store.VersionAuthor) (store.DocVersion, error) {
	w, _ := ctx.Value(docWriteKey{}).(*docWrite)
	if w == nil || w.handle != handle {
		return store.DocVersion{}, errNotWritingDoc
	}
	var v store.DocVersion
	if err := s.change(ctx, func(ctx context.Context, st *store.Store) (err error) {
		v, err = s.recordVersion(ctx, st, handle, sharedDoc, content, author)
		return err
	}); err != nil {
		return v, err
	}
	w.written = content
	return v, nil
}

// RecordDocVersion records the shared doc as it is now as the review's latest version, unless it is
// already, as when its agent replies or resolves a thread. It returns
// store.ErrNotFound for an unknown review.
func (s *Service) RecordDocVersion(ctx context.Context, handle string) error {
	r, err := s.db().Review(ctx, handle)
	if err != nil {
		return err
	}
	return s.recordDoc(ctx, handle, sharedDoc, func() DocEvent { return s.read(r) })
}

// SetListening records whether an agent is waiting for comments on the review, and emits
// ListeningChanged when that changed. It returns store.ErrNotFound for an unknown review.
func (s *Service) SetListening(ctx context.Context, handle string, listening bool) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		changed, err := st.SetListening(ctx, handle, listening)
		if err != nil || !changed {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.ListeningChanged{Listening: listening}, nil)
	})
}

func (s *Service) clearListening(ctx context.Context) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		handles, err := st.ClearListening(ctx)
		if err != nil {
			return err
		}
		for _, h := range handles {
			if err := s.emit(ctx, st, h, &appv1.ListeningChanged{}, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

// SetAgentWarning records warning, about the integration of the agent connection, on the connection's
// open reviews, and emits AgentWarningChanged on those it changed; empty when there is none.
func (s *Service) SetAgentWarning(ctx context.Context, conn, warning string) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		handles, err := st.SetAgentWarning(ctx, conn, warning)
		if err != nil {
			return err
		}
		for _, h := range handles {
			if err := s.emit(ctx, st, h, &appv1.AgentWarningChanged{Warning: warning}, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Service) clearAgentWarnings(ctx context.Context) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		handles, err := st.ClearAgentWarnings(ctx)
		if err != nil {
			return err
		}
		for _, h := range handles {
			if err := s.emit(ctx, st, h, &appv1.AgentWarningChanged{}, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

// EndReview records that no agent is connected to the review and emits ReviewEnded. The review stays
// open: its doc watch and pending waits go on, and the next agent operation connects it again.
// Ending an ended review does nothing. It returns
// store.ErrNotFound for an unknown review.
func (s *Service) EndReview(ctx context.Context, handle string) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		ended, err := st.EndReview(ctx, handle)
		if err != nil || !ended {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.ReviewEnded{}, nil)
	})
}

// connect records that an agent is connected to the review again, when it was ended, and emits
// ReviewConnected; every agent operation but sharing and finishing starts with it, so a resumed session
// carries on in its review. The review keeps its agent
// connection, whose end ends it again. It returns store.ErrNotFound for an unknown review.
func (s *Service) connect(ctx context.Context, handle string) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		connected, err := st.ConnectReview(ctx, handle)
		if err != nil || !connected {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.ReviewConnected{}, nil)
	})
}

// DeleteReview deletes the review with all its data and emits ReviewDeleted. It returns
// store.ErrNotFound for an unknown review.
func (s *Service) DeleteReview(ctx context.Context, handle string) error {
	return s.deleteReview(ctx, handle, nil)
}

// deleteReview is DeleteReview, refusing with check's error, when check is set, within the deletion's
// transaction.
func (s *Service) deleteReview(ctx context.Context, handle string, check func(context.Context, *store.Store, store.Review) error) error {
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		r, err := st.Review(ctx, handle)
		if err != nil {
			return err
		}
		if check != nil {
			if err := check(ctx, st, r); err != nil {
				return err
			}
		}
		// A registry that isn't open has no connection to close, and the share goes with the review.
		if _, err := s.bus.EndShare(ctx, handle); err != nil && !errors.Is(err, connections.ErrNotOpen) {
			return err
		}
		if err := st.DeleteReview(ctx, handle); err != nil {
			return err
		}
		// Not stored: the review's events go with it, and a device that missed this one learns it from
		// a subscription refused as unknown.
		return s.bus.Emit(ctx, appapi.Review(handle), uint64(r.Revision+1), &appv1.ReviewDeleted{})
	})
	if err != nil {
		return err
	}
	s.forget(handle)
	return nil
}

// ReviewsDeleted emits ReviewDeleted for reviews the store's sweeps deleted (store.WithReviewsDeleted), and
// closes the connections of the guests they had.
func (s *Service) ReviewsDeleted(deleted []store.DeletedReview) {
	for _, d := range deleted {
		s.bus.CloseGuests(d.Guests)
		if err := s.bus.Emit(context.Background(), appapi.Review(d.Handle), uint64(d.Revision+1), &appv1.ReviewDeleted{}); err != nil {
			slog.Error("emitting ReviewDeleted", "err", err)
		}
		s.forget(d.Handle)
	}
}

// forget ends what follows a deleted review: its watch, its devices' and guests' subscriptions, the agent's
// waits and its access requests.
func (s *Service) forget(handle string) {
	s.endWatch(handle)
	s.notify(handle)
	s.forgetAccess(handle)
	s.mu.Lock()
	subs, guests := s.devices[handle], s.guests[handle]
	delete(s.devices, handle)
	delete(s.guests, handle)
	s.mu.Unlock()
	for c, gs := range guests {
		close(gs.stop)
		s.bus.UnsubscribeGuest(c, handle, gs.guest)
	}
	for c, ds := range subs {
		close(ds.stop)
		if err := s.bus.Unsubscribe(c, appapi.Review(handle)); err != nil {
			slog.Error("unsubscribing from a deleted review", "err", err)
		}
	}
}

// deviceSub is a connection's subscription to a review, which holds a watch on the review's doc.
type deviceSub struct {
	watch *Subscription
	// stop is closed when the connection unsubscribes, or the review is deleted.
	stop chan struct{}
	// hidden is set while the page reports the review isn't on its screen; a new subscription counts as
	// shown. Guarded by Service.mu.
	hidden bool
}

// Shown reports whether a connection shows the review now: one that follows it and hasn't reported it
// hidden.
func (s *Service) Shown(handle string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.shown(handle)
}

// OnShown has fn called with a review's handle each time it becomes shown: no connection showed it,
// and one does now. fn runs in the request that made it shown, so it must not block.
func (s *Service) OnShown(fn func(handle string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onShown = append(s.onShown, fn)
}

// shown is Shown with s.mu held. A connection that ended shows nothing, even before hold lets go of its
// subscriptions.
func (s *Service) shown(handle string) bool {
	for c, ds := range s.devices[handle] {
		select {
		case <-c.Done():
		default:
			if !ds.hidden {
				return true
			}
		}
	}
	return false
}

// becameShown tells the OnShown functions that the review became shown, when was is false and it shows
// now. s.mu is held.
func (s *Service) becameShown(handle string, was bool) func() {
	if was || !s.shown(handle) {
		return func() {}
	}
	fns := slices.Clone(s.onShown)
	return func() {
		for _, fn := range fns {
			fn(handle)
		}
	}
}

// setVisible records whether c's page shows the review, ignoring a review c doesn't follow.
func (s *Service) setVisible(c *connections.Conn, handle string, visible bool) {
	s.mu.Lock()
	ds, ok := s.devices[handle][c]
	if !ok {
		s.mu.Unlock()
		return
	}
	was := s.shown(handle)
	ds.hidden = !visible
	notify := s.becameShown(handle, was)
	s.mu.Unlock()
	notify()
}

// subscribe sends c the review's events, and has it watch the review's doc, until unsubscribe or the
// connection ends. Subscribing again does nothing.
func (s *Service) subscribe(ctx context.Context, c *connections.Conn, r store.Review) error {
	s.mu.Lock()
	_, ok := s.devices[r.Handle][c]
	s.mu.Unlock()
	if ok {
		return nil
	}
	w, err := s.WatchDoc(ctx, r.Handle)
	if err != nil {
		return err
	}
	ds := &deviceSub{watch: w, stop: make(chan struct{})}
	if err := s.bus.Subscribe(c, appapi.Review(r.Handle)); err != nil {
		ds.watch.Close()
		return err
	}
	s.mu.Lock()
	was := s.shown(r.Handle)
	if s.devices[r.Handle] == nil {
		s.devices[r.Handle] = map[*connections.Conn]*deviceSub{}
	}
	s.devices[r.Handle][c] = ds
	notify := s.becameShown(r.Handle, was)
	s.mu.Unlock()
	notify()
	go s.hold(c.Done(), ds.watch, ds.stop, func() {
		if s.devices[r.Handle][c] == ds {
			drop(s.devices, r.Handle, c)
		}
	})
	return nil
}

// hold keeps the watch of a connection that follows a review until the connection is done or stop closes. It
// then runs forget, which drops the subscription if it is still the connection's, with s.mu held.
func (s *Service) hold(done <-chan struct{}, watch *Subscription, stop <-chan struct{}, forget func()) {
	events := watch.Events()
	for held := true; held; {
		select {
		case _, ok := <-events:
			if !ok {
				// The service stopped or the review is gone; the connection still gets its events.
				events = nil
			}
		case <-done:
			held = false
		case <-stop:
			held = false
		}
	}
	watch.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	forget()
}

// drop removes c's subscription to the review from subs, whose lock is held.
func drop[C comparable, S any](subs map[string]map[C]S, handle string, c C) {
	delete(subs[handle], c)
	if len(subs[handle]) == 0 {
		delete(subs, handle)
	}
}

// unsubscribe undoes subscribe.
func (s *Service) unsubscribe(c *connections.Conn, handle string) error {
	s.mu.Lock()
	ds, ok := s.devices[handle][c]
	drop(s.devices, handle, c)
	s.mu.Unlock()
	if ok {
		close(ds.stop)
	}
	return s.bus.Unsubscribe(c, appapi.Review(handle))
}

// state is the review's snapshot, or with since the events after it when they are all kept.
func (s *Service) state(ctx context.Context, handle string, since *uint64) (*appv1.SubscribeReviewResponse, error) {
	st := s.db()
	var res *appv1.SubscribeReviewResponse
	// One transaction, so the state and its revision match.
	err := st.Tx(ctx, func(ctx context.Context) error {
		missed, err := s.missed(ctx, st, handle, since)
		if err != nil {
			return err
		}
		if missed != nil {
			missed.AccessRequests = accessMessages(s.WaitingAccess(handle))
			missed.TakesShares = s.sharing != nil
			missed.Sharing, err = s.sharingNow(ctx, st, handle)
			res = &appv1.SubscribeReviewResponse{State: &appv1.SubscribeReviewResponse_Events{Events: missed}}
			return err
		}
		snap, err := s.snapshot(ctx, st, handle)
		res = &appv1.SubscribeReviewResponse{State: &appv1.SubscribeReviewResponse_Snapshot{Snapshot: snap}}
		return err
	})
	return res, err
}

// missed is the review's events after revision since, folded, and its revision after them; nil without since, or
// when they aren't all kept.
func (s *Service) missed(ctx context.Context, st *store.Store, handle string, since *uint64) (*appv1.ReviewEvents, error) {
	if since == nil || int64(*since) < 0 {
		return nil, nil
	}
	evs, ok, err := st.ReviewEventsSince(ctx, handle, int64(*since))
	if err != nil || !ok {
		return nil, err
	}
	events, err := s.fold(ctx, st, handle, evs)
	if err != nil {
		return nil, err
	}
	return &appv1.ReviewEvents{Revision: *since + uint64(len(evs)), Events: events}, nil
}

// OwnerNameChanged tells the devices and guests of every review the owner's name as it is now. Only a review
// with some gets the event: any other device gets the name with the state it subscribes for, which is read after
// it counts as the review's.
func (s *Service) OwnerNameChanged(ctx context.Context) error {
	s.mu.Lock()
	handles := slices.Collect(maps.Keys(s.devices))
	for handle := range s.guests {
		if s.devices[handle] == nil {
			handles = append(handles, handle)
		}
	}
	s.mu.Unlock()
	var errs []error
	for _, handle := range handles {
		err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
			// Read in the transaction, so the last event of two changes has the last name.
			return s.emit(ctx, st, handle, &appv1.OwnerNameChanged{Name: s.ownerName()}, nil)
		})
		// A review deleted meanwhile has no devices to tell.
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (s *Service) snapshot(ctx context.Context, st *store.Store, handle string) (*appv1.ReviewSnapshot, error) {
	r, err := st.Review(ctx, handle)
	if err != nil {
		return nil, err
	}
	snap, err := s.docSnapshot(ctx, st, r, st.Threads)
	if err != nil {
		return nil, err
	}
	snap.AccessRequests = accessMessages(s.WaitingAccess(handle))
	snap.TakesShares = s.sharing != nil
	if snap.Sharing, err = s.sharingNow(ctx, st, handle); err != nil {
		return nil, err
	}
	if snap.UnreadEdits, err = unreadEditsMessage(ctx, st, handle); err != nil {
		return nil, err
	}
	snap.Files, err = s.otherFiles(ctx, st, handle)
	return snap, err
}

// docSnapshot is the part of r's snapshot about the review itself and its shared doc, whose threads it reads
// with list: all that a guest's is made from.
func (s *Service) docSnapshot(ctx context.Context, st *store.Store, r store.Review, list listThreads) (*appv1.ReviewSnapshot, error) {
	snap := &appv1.ReviewSnapshot{
		Revision:     uint64(r.Revision),
		DocPath:      ShownDoc(r),
		Listening:    r.Listening,
		Ended:        r.Ended(),
		AgentWarning: r.AgentWarning,
		AgentName:    r.AgentName,
		Bounds:       s.bounds.message(),
		StaysOpen:    true,
		TakesEdits:   true,
	}
	if r.DocUnavailable != "" {
		snap.Unavailable = &appv1.DocUnavailable{Reason: r.DocUnavailable}
	}
	ths, err := threadsBy(ctx, st, r.Handle, store.SharedDoc, list)
	if err != nil {
		return nil, err
	}
	for _, th := range ths {
		snap.Threads = append(snap.Threads, threadMessage(th))
	}
	v, err := st.LatestDocVersion(ctx, r.Handle, store.SharedDoc)
	if errors.Is(err, store.ErrNotFound) {
		return snap, nil
	}
	if err != nil {
		return nil, err
	}
	snap.Doc, err = s.docVersion(ctx, st, r.Handle, store.SharedDoc, v)
	return snap, err
}

// otherFiles are the review's files other than the shared doc, as its snapshot carries them.
func (s *Service) otherFiles(ctx context.Context, st *store.Store, handle string) ([]*appv1.ReviewFile, error) {
	rfs, err := st.ReviewFiles(ctx, handle)
	if err != nil {
		return nil, err
	}
	var out []*appv1.ReviewFile
	for _, f := range rfs[1:] {
		m := &appv1.ReviewFile{Path: f.Path}
		if f.Unavailable != "" {
			m.Unavailable = &appv1.DocUnavailable{Reason: f.Unavailable}
		}
		vs, err := st.DocVersions(ctx, handle, f.Ordinal)
		if err != nil {
			return nil, err
		}
		if len(vs) > 0 {
			m.Version = versionInfo(vs[len(vs)-1])
		}
		ths, err := threads(ctx, st, handle, f.Ordinal)
		if err != nil {
			return nil, err
		}
		for _, th := range ths {
			m.Threads = append(m.Threads, threadMessage(th))
		}
		passages, err := st.Passages(ctx, handle, f.Ordinal)
		if err != nil {
			return nil, err
		}
		m.Passages = passageMessages(passages)
		out = append(out, m)
	}
	return out, nil
}

// folded is a file's changes among the events a resuming device gets.
type folded struct {
	file store.ReviewFile
	// last is its last change, and version its last version and that version's number.
	last, version *appv1.Event
	number        uint64
}

// fold turns stored events into the events a resuming device gets: each file's changes among them become
// one change for its latest version, which carries every placement of the file's threads in it and so
// supersedes those of thread events before it. When the file became unreadable after that version, the
// unavailable form follows it, so the device shows that version under it, as a snapshot would. They come
// after the other events, the other files' in the order they first changed, and the shared doc's last.
func (s *Service) fold(ctx context.Context, st *store.Store, handle string, evs []store.ReviewEvent) ([]*appv1.Event, error) {
	var (
		out   []*appv1.Event
		doc   = &folded{file: sharedDoc}
		files []*folded
	)
	byPath := map[string]*folded{}
	for _, e := range evs {
		var a anypb.Any
		if err := proto.Unmarshal(e.Payload, &a); err != nil {
			return nil, err
		}
		ev := &appv1.Event{Scope: appapi.Review(handle), Revision: uint64(e.Revision), Payload: &a}
		var (
			f       *folded
			version *appv1.DocVersion
		)
		switch {
		case a.MessageIs(&appv1.DocChanged{}):
			var change appv1.DocChanged
			if err := a.UnmarshalTo(&change); err != nil {
				return nil, err
			}
			f, version = doc, change.GetVersion()
		case a.MessageIs(&appv1.FileChanged{}):
			var change appv1.FileChanged
			if err := a.UnmarshalTo(&change); err != nil {
				return nil, err
			}
			if f = byPath[change.GetPath()]; f == nil {
				f = &folded{file: store.ReviewFile{Path: change.GetPath()}}
				byPath[change.GetPath()] = f
				files = append(files, f)
			}
			version = change.GetVersion()
		default:
			out = append(out, ev)
			continue
		}
		f.last = ev
		if n := version.GetInfo().GetNumber(); n > 0 {
			f.version, f.number = ev, n
		}
	}
	for _, f := range append(files, doc) {
		if f.version != nil {
			if f.file.Path != "" {
				var err error
				if f.file, err = fileAt(ctx, st, handle, f.file.Path); err != nil {
					return nil, err
				}
			}
			v, err := st.DocVersion(ctx, handle, f.file.Ordinal, int64(f.number))
			if err != nil {
				return nil, err
			}
			full, err := s.docVersion(ctx, st, handle, f.file.Ordinal, v)
			if err != nil {
				return nil, err
			}
			var change proto.Message = docChanged(full)
			if f.file.Ordinal != store.SharedDoc {
				change = fileChanged(f.file.Path, full)
			}
			if f.version.Payload, err = anypb.New(change); err != nil {
				return nil, err
			}
			out = append(out, f.version)
		}
		if f.last != nil && f.last != f.version {
			out = append(out, f.last)
		}
	}
	return out, nil
}

// docVersion is v, a version of a file of the review, with its content, the placements of the file's
// threads in it and, when it is the latest, the file's passages.
func (s *Service) docVersion(ctx context.Context, st *store.Store, handle string, file int64, v store.DocVersion) (*appv1.DocVersion, error) {
	ps, err := st.Placements(ctx, handle, file, v.Number)
	if err != nil {
		return nil, err
	}
	passages, err := st.Passages(ctx, handle, file)
	if err != nil {
		return nil, err
	}
	passages = slices.DeleteFunc(passages, func(p store.Passage) bool { return p.Version != v.Number })
	out := &appv1.DocVersion{Info: versionInfo(v), Content: v.Content, Passages: passageMessages(passages)}
	for _, p := range ps {
		out.Placements = append(out.Placements, placementMessage(p))
	}
	return out, nil
}

var placementStates = map[store.PlacementState]appv1.PlacementState{
	store.Unchanged: appv1.PlacementState_PLACEMENT_STATE_UNCHANGED,
	store.Edited:    appv1.PlacementState_PLACEMENT_STATE_EDITED,
	store.Rewritten: appv1.PlacementState_PLACEMENT_STATE_REWRITTEN,
	store.Moved:     appv1.PlacementState_PLACEMENT_STATE_MOVED,
	store.Detached:  appv1.PlacementState_PLACEMENT_STATE_DETACHED,
}

func versionInfo(v store.DocVersion) *appv1.DocVersionInfo {
	info := &appv1.DocVersionInfo{Number: uint64(v.Number), Hash: v.Hash, RecordedAt: timestamppb.New(v.RecordedAt)}
	if v.Author.Kind == store.ByOwner {
		info.Author, info.Device = appv1.Author_AUTHOR_OWNER, deviceMessage(v.Author.Device)
	}
	return info
}

func docChanged(v *appv1.DocVersion) *appv1.DocChanged {
	return &appv1.DocChanged{Change: &appv1.DocChanged_Version{Version: v}}
}

func fileChanged(path string, v *appv1.DocVersion) *appv1.FileChanged {
	return &appv1.FileChanged{Path: path, Change: &appv1.FileChanged_Version{Version: v}}
}
