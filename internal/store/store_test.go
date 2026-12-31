package store

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sync"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// TestFiles names the database and its copies, each with its -wal and -shm, and the instance key with one
// being written, and nothing else in the data dir.
func TestFiles(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"data.lock", "instance.key", ".instance-key-123", "shit.db", "shit.db-shm", "shit.db-wal",
		"shit.db.replaced-20261201-101010.bak", "shit.db.replaced-20261201-101010.bak-wal", "shit.db.schema-2.bak",
		"shit.db.schema-3.bak.tmp-1", "shit.dbx", "integrations"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	names := func(paths []string, err error) []string {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, p := range paths {
			out = append(out, filepath.Base(p))
		}
		slices.Sort(out)
		return out
	}
	want := []string{"shit.db", "shit.db-shm", "shit.db-wal", "shit.db.replaced-20261201-101010.bak",
		"shit.db.replaced-20261201-101010.bak-wal", "shit.db.schema-2.bak", "shit.db.schema-3.bak.tmp-1"}
	if got := names(Files(dir)); !slices.Equal(got, want) {
		t.Errorf("Files = %q, want %q", got, want)
	}
	if got, want := names(KeyFiles(dir)), []string{".instance-key-123", "instance.key"}; !slices.Equal(got, want) {
		t.Errorf("KeyFiles = %q, want %q", got, want)
	}
	if got := names(Files(filepath.Join(dir, "missing"))); len(got) != 0 {
		t.Errorf("Files of a missing dir = %q, want none", got)
	}
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func newClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)}
}

func open(t *testing.T, path string, clock *fakeClock) *Store {
	t.Helper()
	s, err := Open(context.Background(), path, WithClock(clock.Now))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func newStore(t *testing.T) (*Store, *fakeClock) {
	t.Helper()
	clock := newClock()
	return open(t, filepath.Join(t.TempDir(), "shit.db"), clock), clock
}

func createReview(t *testing.T, s *Store) Review {
	t.Helper()
	r, err := s.CreateReview(context.Background(), NewReview{RootDir: "/work", DocPath: "docs/spec.md", AgentConnection: "conn-1"})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func createThread(t *testing.T, s *Store, handle, text string) Thread {
	t.Helper()
	th, err := s.CreateThread(context.Background(), handle, SharedDoc, Anchor{Version: 1, Start: 10, End: 19, Quote: "**Redis**"}, Owner, text)
	if err != nil {
		t.Fatal(err)
	}
	return th
}

func commentIDs(cs []Comment) []int64 {
	ids := make([]int64, len(cs))
	for i, c := range cs {
		ids[i] = c.ID
	}
	return ids
}

func TestOpenKeepsDatabasePrivate(t *testing.T) {
	ctx := context.Background()
	dir := filepath.Join(t.TempDir(), "data", "shit")
	path := filepath.Join(dir, "shit.db")
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, dir, 0o700)
	assertMode(t, path, 0o600)

	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, dir, 0o700)
	assertMode(t, path, 0o600)
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Errorf("%s mode = %04o, want %04o", path, got, want)
	}
}

func TestOwnerCommentWaitsUntilPickedUpAcrossReopen(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	path := filepath.Join(t.TempDir(), "shit.db")
	s := open(t, path, clock)
	r := createReview(t, s)
	th := createThread(t, s, r.Handle, "why Redis?")
	if _, err := s.AddComment(ctx, r.Handle, th.ID, Agent, "it was there already"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s = open(t, path, clock)
	pending, err := s.CommentsNotPickedUp(ctx, r.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 1 || pending[0].Text != "why Redis?" || pending[0].Author != Owner {
		t.Fatalf("not picked up after reopening = %+v, want the owner's comment only", pending)
	}

	clock.Advance(time.Minute)
	marked, err := s.MarkPickedUp(ctx, r.Handle, commentIDs(pending))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(marked, commentIDs(pending)) {
		t.Errorf("marked = %v, want %v", marked, commentIDs(pending))
	}
	if again, err := s.MarkPickedUp(ctx, r.Handle, commentIDs(pending)); err != nil || len(again) != 0 {
		t.Errorf("marking again = %v, %v; want nothing newly marked", again, err)
	}
	if pending, err := s.CommentsNotPickedUp(ctx, r.Handle); err != nil || len(pending) != 0 {
		t.Errorf("not picked up after marking = %+v, %v; want none", pending, err)
	}
	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if got := threads[0].Comments[0].PickedUpAt; !got.Equal(clock.Now()) {
		t.Errorf("picked up at %v, want %v", got, clock.Now())
	}
}

func TestAThreadTheAgentOpensIsTheAgentsAndNeverWaitsToBePickedUp(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	th, err := s.CreateThread(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 10, End: 19, Quote: "**Redis**"}, Agent, "Postgres instead?")
	if err != nil {
		t.Fatal(err)
	}
	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	for _, got := range []Thread{th, threads[0]} {
		if got.Kind != CommentThread || len(got.Comments) != 1 || got.Comments[0].Author != Agent {
			t.Errorf("thread %+v, want a comment thread with the agent's first comment", got)
		}
	}
	if pending, err := s.CommentsNotPickedUp(ctx, r.Handle); err != nil || len(pending) != 0 {
		t.Errorf("not picked up = %+v, %v; want none", pending, err)
	}
}

func TestOperationsStayWithinTheirReview(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a, b := createReview(t, s), createReview(t, s)
	if short := regexp.MustCompile(`^[a-z2-7]{8}$`); a.Handle == b.Handle || !short.MatchString(a.Handle) || !short.MatchString(b.Handle) {
		t.Fatalf("handles %q and %q: want distinct handles of 8 lowercase characters", a.Handle, b.Handle)
	}
	thA := createThread(t, s, a.Handle, "on a")

	if _, err := s.AddComment(ctx, b.Handle, thA.ID, Agent, "x"); !errors.Is(err, ErrNotFound) {
		t.Errorf("comment through another review = %v, want ErrNotFound", err)
	}
	if _, err := s.ResolveThread(ctx, b.Handle, thA.ID, Agent); !errors.Is(err, ErrNotFound) {
		t.Errorf("resolve through another review = %v, want ErrNotFound", err)
	}
	if err := s.SetPlacement(ctx, b.Handle, Placement{ThreadID: thA.ID, Version: 2, State: Detached}); !errors.Is(err, ErrNotFound) {
		t.Errorf("placement through another review = %v, want ErrNotFound", err)
	}
	if marked, err := s.MarkPickedUp(ctx, b.Handle, commentIDs(thA.Comments)); err != nil || len(marked) != 0 {
		t.Errorf("mark through another review = %v, %v; want nothing marked", marked, err)
	}
	if pending, _ := s.CommentsNotPickedUp(ctx, a.Handle); len(pending) != 1 {
		t.Errorf("a's comment marked picked up through b")
	}
	if threads, err := s.Threads(ctx, b.Handle, SharedDoc); err != nil || len(threads) != 0 {
		t.Errorf("b's threads = %+v, %v; want none", threads, err)
	}
	if pending, err := s.CommentsNotPickedUp(ctx, b.Handle); err != nil || len(pending) != 0 {
		t.Errorf("b's comments not picked up = %+v, %v; want none", pending, err)
	}
	if err := s.SetPlacement(ctx, a.Handle, Placement{ThreadID: thA.ID, Version: 2, State: Detached}); err != nil {
		t.Fatal(err)
	}
	if placements, err := s.Placements(ctx, b.Handle, SharedDoc, 2); err != nil || len(placements) != 0 {
		t.Errorf("b's placements = %+v, %v; want none", placements, err)
	}
	if _, err := s.Threads(ctx, "unknown", SharedDoc); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown review = %v, want ErrNotFound", err)
	}
}

func TestAgentCommentsAreNeverPending(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	th := createThread(t, s, r.Handle, "q")
	reply, err := s.AddComment(ctx, r.Handle, th.ID, Agent, "a")
	if err != nil {
		t.Fatal(err)
	}
	if marked, err := s.MarkPickedUp(ctx, r.Handle, []int64{reply.ID}); err != nil || len(marked) != 0 {
		t.Errorf("marking an agent comment = %v, %v; want nothing marked", marked, err)
	}
	pending, err := s.CommentsNotPickedUp(ctx, r.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(commentIDs(pending), commentIDs(th.Comments)) {
		t.Errorf("not picked up = %+v, want the owner's comment only", pending)
	}
}

func TestRenderProblems(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	comment := createThread(t, s, r.Handle, "q")
	chrome, firefox := DeviceRef{ID: "c1", Description: "Chrome on Android"}, DeviceRef{ID: "f1", Description: "Firefox on Linux"}
	rp, err := s.CreateRenderProblem(ctx, r.Handle, SharedDoc, comment.Anchor, chrome, "Mermaid couldn't draw this diagram.")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{comment.ID, rp.ID} {
		if err := s.SetPlacement(ctx, r.Handle, Placement{ThreadID: id, Version: 1, Start: 10, End: 19, State: Unchanged}); err != nil {
			t.Fatal(err)
		}
	}
	report, err := s.AddReport(ctx, r.Handle, rp.ID, firefox, "again")
	if err != nil {
		t.Fatal(err)
	}

	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	rp.Comments = append(rp.Comments, report)
	if threads[0].Kind != CommentThread || threads[0].Reporter != (DeviceRef{}) || !reflect.DeepEqual(threads[1], rp) ||
		rp.Kind != RenderProblem || rp.Reporter != chrome || rp.Comments[0].Author != Device || rp.Comments[0].Device != chrome || report.Device != firefox {
		t.Errorf("threads %+v, want the comment thread and the render problem %+v with Chrome's and Firefox's reports", threads, rp)
	}
	pending, err := s.CommentsNotPickedUp(ctx, r.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if want := []int64{comment.Comments[0].ID, rp.Comments[0].ID, report.ID}; !slices.Equal(commentIDs(pending), want) {
		t.Errorf("not picked up = %v, want the owner's comment and both reports %v", commentIDs(pending), want)
	}
	if marked, err := s.MarkPickedUp(ctx, r.Handle, []int64{report.ID}); err != nil || len(marked) != 1 {
		t.Errorf("marking a report = %v, %v; want it marked", marked, err)
	}

	if id, err := s.OpenRenderProblemAt(ctx, r.Handle, 1, 10, 19); err != nil || id != rp.ID {
		t.Errorf("open render problem at the block = %d, %v; want %d", id, err, rp.ID)
	}
	for _, at := range [][3]int64{{1, 10, 18}, {2, 10, 19}} {
		if _, err := s.OpenRenderProblemAt(ctx, r.Handle, at[0], at[1], at[2]); !errors.Is(err, ErrNotFound) {
			t.Errorf("open render problem in version %d at %d-%d = %v, want ErrNotFound", at[0], at[1], at[2], err)
		}
	}
	if _, err := s.ResolveThread(ctx, r.Handle, rp.ID, Device); err != nil {
		t.Fatal(err)
	}
	if _, err := s.OpenRenderProblemAt(ctx, r.Handle, 1, 10, 19); !errors.Is(err, ErrNotFound) {
		t.Errorf("open render problem once resolved = %v, want ErrNotFound", err)
	}
}

// An edit conflict holds its texts and no comment, and waits until the agent picks it up, as a comment
// does.
func TestEditConflicts(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	comment := createThread(t, s, r.Handle, "q")
	texts := ConflictTexts{Base: "Use **Redis**", Mine: "Use **Valkey**", Theirs: "Use **KeyDB**"}
	a := Anchor{Version: 1, Start: 6, End: 19, Quote: texts.Theirs}
	conflict, err := s.CreateEditConflict(ctx, r.Handle, SharedDoc, a, texts)
	if err != nil {
		t.Fatal(err)
	}
	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 2 || !reflect.DeepEqual(threads[1], conflict) || conflict.Kind != EditConflict || conflict.Anchor != a ||
		*conflict.Conflict != texts || len(conflict.Comments) != 0 || !conflict.PickedUpAt.IsZero() || threads[0].Conflict != nil {
		t.Errorf("threads %+v, want the comment thread and the conflict %+v with its texts and no comment", threads, conflict)
	}
	if pending, err := s.ConflictsNotPickedUp(ctx, r.Handle); err != nil || !slices.Equal(pending, []int64{conflict.ID}) {
		t.Errorf("conflicts not picked up = %v, %v; want %d", pending, err, conflict.ID)
	}
	if pending, err := s.CommentsNotPickedUp(ctx, r.Handle); err != nil || !slices.Equal(commentIDs(pending), commentIDs(comment.Comments)) {
		t.Errorf("comments not picked up = %+v, %v; want the owner's comment only", pending, err)
	}
	if marked, err := s.MarkConflictsPickedUp(ctx, other.Handle, []int64{conflict.ID}); err != nil || len(marked) != 0 {
		t.Errorf("marking through another review = %v, %v; want nothing marked", marked, err)
	}
	clock.Advance(time.Minute)
	if marked, err := s.MarkConflictsPickedUp(ctx, r.Handle, []int64{comment.ID, conflict.ID, 999}); err != nil || !slices.Equal(marked, []int64{conflict.ID}) {
		t.Errorf("marked = %v, %v; want the conflict only", marked, err)
	}
	if again, err := s.MarkConflictsPickedUp(ctx, r.Handle, []int64{conflict.ID}); err != nil || len(again) != 0 {
		t.Errorf("marking again = %v, %v; want nothing newly marked", again, err)
	}
	if pending, err := s.ConflictsNotPickedUp(ctx, r.Handle); err != nil || len(pending) != 0 {
		t.Errorf("conflicts not picked up after marking = %v, %v; want none", pending, err)
	}
	if th, err := s.Thread(ctx, r.Handle, conflict.ID); err != nil || !th.PickedUpAt.Equal(clock.Now()) {
		t.Errorf("picked up at %v, %v; want %v", th.PickedUpAt, err, clock.Now())
	}
}

func TestResolveAndReopen(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r := createReview(t, s)
	th := createThread(t, s, r.Handle, "q")
	if changed, err := s.ReopenThread(ctx, r.Handle, th.ID); err != nil || changed {
		t.Errorf("reopening an open thread = %v, %v; want unchanged", changed, err)
	}
	if changed, err := s.ResolveThread(ctx, r.Handle, th.ID, Agent); err != nil || !changed {
		t.Fatalf("resolving = %v, %v; want changed", changed, err)
	}
	resolvedAt := clock.Now()
	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if got := threads[0]; got.ResolvedBy != Agent || !got.ResolvedAt.Equal(resolvedAt) {
		t.Errorf("resolved = %v by %q, want now by the agent", got.ResolvedAt, got.ResolvedBy)
	}
	// A resolve sent before the agent's arrives late: the agent stays the one who resolved it.
	clock.Advance(time.Minute)
	if changed, err := s.ResolveThread(ctx, r.Handle, th.ID, Owner); err != nil || changed {
		t.Errorf("resolving again = %v, %v; want unchanged", changed, err)
	}
	threads, err = s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if got := threads[0]; got.ResolvedBy != Agent || !got.ResolvedAt.Equal(resolvedAt) {
		t.Errorf("after resolving again: resolved = %v by %q, want as the agent resolved it", got.ResolvedAt, got.ResolvedBy)
	}
	if changed, err := s.ReopenThread(ctx, r.Handle, th.ID); err != nil || !changed {
		t.Fatalf("reopening = %v, %v; want changed", changed, err)
	}
	threads, err = s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if got := threads[0]; got.ResolvedBy != "" || !got.ResolvedAt.IsZero() {
		t.Errorf("after reopening: resolved = %v by %q, want open", got.ResolvedAt, got.ResolvedBy)
	}
}

func TestEndedReviewTakesEveryOperationUntilConnected(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	th := createThread(t, s, r.Handle, "q")
	if _, err := s.AddComment(ctx, r.Handle, th.ID, Agent, "a"); err != nil {
		t.Fatal(err)
	}
	if ended, err := s.EndReview(ctx, r.Handle); err != nil || !ended {
		t.Fatalf("EndReview = %v, %v; want ended now", ended, err)
	}
	if ended, err := s.EndReview(ctx, r.Handle); err != nil || ended {
		t.Errorf("ending again = %v, %v; want nothing done", ended, err)
	}

	got, err := s.Review(ctx, r.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Ended() {
		t.Error("review not ended")
	}
	threads, err := s.Threads(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 1 || len(threads[0].Comments) != 2 {
		t.Errorf("ended review's threads = %+v, want the thread with both comments", threads)
	}

	if _, err := s.CreateThread(ctx, r.Handle, SharedDoc, th.Anchor, Owner, "more"); err != nil {
		t.Errorf("CreateThread = %v", err)
	}
	if _, err := s.AddComment(ctx, r.Handle, th.ID, Owner, "more"); err != nil {
		t.Errorf("AddComment = %v", err)
	}
	if changed, err := s.ResolveThread(ctx, r.Handle, th.ID, Owner); err != nil || !changed {
		t.Errorf("ResolveThread = %v, %v; want resolved", changed, err)
	}
	if changed, err := s.ReopenThread(ctx, r.Handle, th.ID); err != nil || !changed {
		t.Errorf("ReopenThread = %v, %v; want reopened", changed, err)
	}
	if got, err := s.Review(ctx, r.Handle); err != nil || !got.Ended() {
		t.Errorf("after the operations: ended = %v, %v; want still ended", got.Ended(), err)
	}

	if connected, err := s.ConnectReview(ctx, r.Handle); err != nil || !connected {
		t.Fatalf("ConnectReview = %v, %v; want connected now", connected, err)
	}
	if connected, err := s.ConnectReview(ctx, r.Handle); err != nil || connected {
		t.Errorf("connecting again = %v, %v; want nothing done", connected, err)
	}
	got, err = s.Review(ctx, r.Handle)
	if err != nil || got.Ended() || got.AgentConnection != r.AgentConnection {
		t.Errorf("connected review = %+v, %v; want open, with its agent connection", got, err)
	}
	if conns, err := s.AgentsWithOpenReviews(ctx); err != nil || !slices.Contains(conns, r.AgentConnection) {
		t.Errorf("AgentsWithOpenReviews = %v, %v; want the review's connection, to end it again", conns, err)
	}
	if _, err := s.ConnectReview(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("connecting an unknown review = %v, want ErrNotFound", err)
	}
}

func TestPlacements(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	a := createThread(t, s, r.Handle, "a")
	b := createThread(t, s, r.Handle, "b")
	at := func(n int64) *int64 { return &n }
	for _, p := range []Placement{
		{ThreadID: a.ID, Version: 2, Start: 1, End: 5, State: Moved},
		// Only a detached placement keeps a point.
		{ThreadID: a.ID, Version: 2, Start: 3, End: 8, State: Edited, LostAt: at(4)},
		{ThreadID: b.ID, Version: 2, Start: 9, End: 9, State: Detached, LostAt: at(0)},
		{ThreadID: a.ID, Version: 3, Start: 3, End: 8, State: Unchanged},
		{ThreadID: b.ID, Version: 3, State: Detached},
	} {
		if err := s.SetPlacement(ctx, r.Handle, p); err != nil {
			t.Fatal(err)
		}
	}
	for v, want := range map[int64][]Placement{
		2: {
			{ThreadID: a.ID, Version: 2, Start: 3, End: 8, State: Edited},
			{ThreadID: b.ID, Version: 2, State: Detached, LostAt: at(0)},
		},
		3: {
			{ThreadID: a.ID, Version: 3, Start: 3, End: 8, State: Unchanged},
			{ThreadID: b.ID, Version: 3, State: Detached},
		},
	} {
		got, err := s.Placements(ctx, r.Handle, SharedDoc, v)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("placements in version %d = %+v, want %+v", v, got, want)
		}
	}
}

func TestLastPlacements(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	placed, detached, never := createThread(t, s, r.Handle, "a"), createThread(t, s, r.Handle, "b"), createThread(t, s, r.Handle, "c")
	for _, p := range []Placement{
		{ThreadID: placed.ID, Version: 1, Start: 1, End: 5, State: Unchanged},
		{ThreadID: placed.ID, Version: 2, Start: 2, End: 6, State: Edited},
		{ThreadID: placed.ID, Version: 3, Start: 3, End: 7, State: Moved},
		{ThreadID: detached.ID, Version: 1, Start: 4, End: 8, State: Unchanged},
		{ThreadID: detached.ID, Version: 2, State: Detached},
		{ThreadID: never.ID, Version: 1, State: Detached},
	} {
		if err := s.SetPlacement(ctx, r.Handle, p); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.LastPlacements(ctx, r.Handle, SharedDoc, 3)
	if err != nil {
		t.Fatal(err)
	}
	want := []LastPlacement{
		{Placement{ThreadID: placed.ID, Version: 2, Start: 2, End: 6, State: Edited}, placed.Anchor.Quote},
		{Placement{ThreadID: detached.ID, Version: 1, Start: 4, End: 8, State: Unchanged}, detached.Anchor.Quote},
		{Placement{ThreadID: never.ID, State: Detached}, never.Anchor.Quote},
	}
	if !slices.Equal(got, want) {
		t.Errorf("last placements before version 3 = %+v, want %+v", got, want)
	}
	if _, err := s.LastPlacements(ctx, "unknown", SharedDoc, 3); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown review = %v, want ErrNotFound", err)
	}
}

func TestThread(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a, b := createReview(t, s), createReview(t, s)
	createThread(t, s, a.Handle, "other")
	th := createThread(t, s, a.Handle, "q")
	reply, err := s.AddComment(ctx, a.Handle, th.ID, Agent, "a")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ResolveThread(ctx, a.Handle, th.ID, Agent); err != nil {
		t.Fatal(err)
	}
	threads, err := s.Threads(ctx, a.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Thread(ctx, a.Handle, th.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, threads[1]) || !slices.Equal(commentIDs(got.Comments), []int64{th.Comments[0].ID, reply.ID}) {
		t.Errorf("thread = %+v, want %+v with both comments", got, threads[1])
	}
	for _, h := range []string{b.Handle, "unknown"} {
		if _, err := s.Thread(ctx, h, th.ID); !errors.Is(err, ErrNotFound) {
			t.Errorf("thread through review %q = %v, want ErrNotFound", h, err)
		}
	}
}

// A session lists its open reviews by label, whichever connection shared them; labelling replaces the
// label, without counting as a use of the review.
func TestSessionLabels(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	share := func(conn, label string) Review {
		t.Helper()
		r, err := s.CreateReview(ctx, NewReview{RootDir: "/work", DocPath: "docs/spec.md", AgentConnection: conn, SessionLabel: label})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a, b, other, none := share("conn-1", "s1"), share("conn-2", "s1"), share("conn-1", "s2"), share("conn-1", "")
	ended := share("conn-1", "s1")
	if _, err := s.EndReview(ctx, ended.Handle); err != nil {
		t.Fatal(err)
	}
	sessionIs := func(session string, want ...string) {
		t.Helper()
		got, err := s.OpenReviewsOfSession(ctx, session)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("OpenReviewsOfSession(%q) = %v, %v; want %v", session, got, err, want)
		}
	}
	sessionIs("s1", a.Handle, b.Handle)
	sessionIs("s2", other.Handle)
	sessionIs("")

	clock.Advance(time.Hour)
	if err := s.SetSessionLabel(ctx, none.Handle, "s2"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSessionLabel(ctx, a.Handle, "s2"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSessionLabel(ctx, other.Handle, ""); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSessionLabel(ctx, ended.Handle, "s3"); err != nil {
		t.Errorf("labelling an ended review = %v", err)
	}
	sessionIs("s1", b.Handle)
	sessionIs("s2", a.Handle, none.Handle)
	sessionIs("s3")
	for _, h := range []string{a.Handle, none.Handle} {
		r, err := s.Review(ctx, h)
		if err != nil {
			t.Fatal(err)
		}
		if r.SessionLabel != "s2" || !r.LastUsedAt.Equal(a.LastUsedAt) || r.Revision != 0 {
			t.Errorf("labelled review = %+v, want label s2, last used at %v and revision 0 as before", r, a.LastUsedAt)
		}
	}
	if r, err := s.Review(ctx, ended.Handle); err != nil || r.SessionLabel != "s3" {
		t.Errorf("the ended review = %+v, %v; want label s3", r, err)
	}
	if err := s.SetSessionLabel(ctx, "missing", "s1"); !errors.Is(err, ErrNotFound) {
		t.Errorf("labelling an unknown review = %v, want ErrNotFound", err)
	}
}

func TestDeleteReviewDeletesItsData(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	th := createThread(t, s, r.Handle, "q")
	createThread(t, s, other.Handle, "kept")
	if err := s.SetPlacement(ctx, r.Handle, Placement{ThreadID: th.ID, Version: 1, Start: 10, End: 19, State: Unchanged}); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteReview(ctx, r.Handle); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Review(ctx, r.Handle); !errors.Is(err, ErrNotFound) {
		t.Errorf("deleted review = %v, want ErrNotFound", err)
	}
	if err := s.DeleteReview(ctx, r.Handle); !errors.Is(err, ErrNotFound) {
		t.Errorf("deleting again = %v, want ErrNotFound", err)
	}
	for table, want := range map[string]int{"threads": 1, "comments": 1, "thread_placements": 0} {
		var n int
		if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Errorf("%s rows left = %d, want %d (the other review's)", table, n, want)
		}
	}
}

func TestDeleteUnusedReviews(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	idle, ended, commented, touched := createReview(t, s), createReview(t, s), createReview(t, s), createReview(t, s)
	viewed, waited := createReview(t, s), createReview(t, s)
	th := createThread(t, s, commented.Handle, "q")
	if _, err := s.EndReview(ctx, ended.Handle); err != nil {
		t.Fatal(err)
	}

	clock.Advance(10 * 24 * time.Hour)
	if _, err := s.AddComment(ctx, commented.Handle, th.ID, Agent, "a"); err != nil {
		t.Fatal(err)
	}
	if err := s.TouchReview(ctx, touched.Handle); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Threads(ctx, viewed.Handle, SharedDoc); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CommentsNotPickedUp(ctx, waited.Handle); err != nil {
		t.Fatal(err)
	}

	clock.Advance(UnusedReviewLifetime - 10*24*time.Hour)
	if n, err := s.DeleteUnusedReviews(ctx); err != nil || n != 0 {
		t.Fatalf("sweep at exactly 30 days = %d, %v; want nothing deleted", n, err)
	}
	clock.Advance(time.Millisecond)
	if n, err := s.DeleteUnusedReviews(ctx); err != nil || n != 2 {
		t.Fatalf("sweep past 30 days = %d, %v; want 2 deleted", n, err)
	}
	for _, r := range []Review{idle, ended} {
		if _, err := s.Review(ctx, r.Handle); !errors.Is(err, ErrNotFound) {
			t.Errorf("unused review still there: %v", err)
		}
	}
	for _, r := range []Review{commented, touched, viewed, waited} {
		if _, err := s.Review(ctx, r.Handle); err != nil {
			t.Errorf("review used 20 days ago: %v", err)
		}
	}
}

func TestRunSweepsAtStartAndOnEveryTick(t *testing.T) {
	s, clock := newStore(t)
	old := createReview(t, s)
	handleAsThread(t, s, deviceA, "1", old.Handle, "handled")
	if err := s.AddOutboundDelivery(context.Background(), deviceA, "unacknowledged", []byte("x")); err != nil {
		t.Fatal(err)
	}
	backup := writeBackup(t, s.path, 1, clock.Now())
	clock.Advance(max(UnusedReviewLifetime, HandledDeliveryLifetime, BackupLifetime) + time.Millisecond)
	fresh := createReview(t, s)

	swept := make(chan struct{})
	s.swept = func() { swept <- struct{}{} }
	waitSweep := func(what string) {
		t.Helper()
		select {
		case <-swept:
		case <-time.After(waitTimeout):
			t.Fatalf("no sweep %s", what)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	tick := make(chan time.Time, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.RunSweeps(ctx, tick)
	}()
	waitSweep("at start")
	if _, err := s.Review(ctx, old.Handle); !errors.Is(err, ErrNotFound) {
		t.Errorf("the sweep at start kept an unused review: %v", err)
	}
	if _, err := s.Review(ctx, fresh.Handle); err != nil {
		t.Errorf("the sweep at start deleted a review used now: %v", err)
	}
	if !handleAsThread(t, s, deviceA, "1", fresh.Handle, "again") {
		t.Error("the sweep at start kept an old handled delivery")
	}
	if ids, _ := outboundIDs(t, s, deviceA, 0); len(ids) != 0 {
		t.Errorf("the sweep at start kept old unacknowledged deliveries %q", ids)
	}
	if _, err := os.Stat(backup); !os.IsNotExist(err) {
		t.Errorf("the sweep at start kept an old backup: %v", err)
	}
	clock.Advance(UnusedReviewLifetime + time.Millisecond)
	tick <- time.Time{}
	waitSweep("on a tick")
	if _, err := s.Review(ctx, fresh.Handle); !errors.Is(err, ErrNotFound) {
		t.Errorf("the sweep on a tick kept an unused review: %v", err)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(waitTimeout):
		t.Fatal("RunSweeps didn't stop")
	}
}

func TestInstanceKeyIsCreatedOnceAndKept(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	dir := t.TempDir()
	path := filepath.Join(dir, "shit.db")
	s := open(t, path, clock)
	key, err := s.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	assertMode(t, filepath.Join(dir, "instance.key"), 0o600)
	s.Close()

	s = open(t, path, clock)
	again, err := s.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !key.Equal(again) {
		t.Error("the instance key changed after reopening the store")
	}

	// Devices pinned the lost key, so a new one would only lock them out.
	if err := os.Remove(filepath.Join(dir, "instance.key")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.InstanceKey(ctx); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("InstanceKey with its file gone = %v, want ErrNotExist", err)
	}
}

func TestInstanceKeyAdoptsUnrecordedKeyFile(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := open(t, filepath.Join(dir, "shit.db"), newClock())
	// What a run that stopped between writing the key and recording it leaves.
	first, err := createInstanceKey(filepath.Join(dir, "instance.key"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := s.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !key.Equal(first) {
		t.Error("InstanceKey replaced a key file whose location wasn't recorded yet")
	}
}

// What devices sent a review counts in UTF-8 bytes: the owner's comments, the devices' reports, the
// quotes of the threads whose first comment isn't the agent's, the owner's edits' new texts, and the
// texts of edit conflicts, whose quote is one of them. Every thread counts.
func TestReviewContent(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	owner := createThread(t, s, r.Handle, "Café 🙂") // 9 bytes of quote, 10 of text.
	if _, err := s.AddComment(ctx, r.Handle, owner.ID, Agent, "Because."); err != nil {
		t.Fatal(err)
	}
	agent, err := s.CreateThread(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 0, End: 6, Quote: "# Spec"}, Agent, "Postgres?")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddComment(ctx, r.Handle, agent.ID, Owner, "No."); err != nil {
		t.Fatal(err)
	}
	device := DeviceRef{ID: "dev-1", Description: "Chrome"}
	problem, err := s.CreateRenderProblem(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 20, End: 27, Quote: "```x```"}, device, "Broken.")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddReport(ctx, r.Handle, problem.ID, device, "Again."); err != nil {
		t.Fatal(err)
	}
	// 3 + 5 + 6 bytes of texts, the quote being the third; the owner's reply makes its first comment theirs.
	conflict, err := s.CreateEditConflict(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 0, End: 5, Quote: "# Thé"}, ConflictTexts{Base: "# A", Mine: "# Bé", Theirs: "# Thé"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddComment(ctx, r.Handle, conflict.ID, Owner, "Ok."); err != nil {
		t.Fatal(err)
	}
	createThread(t, s, other.Handle, "Elsewhere")
	recordVersion(t, s, r.Handle, "# A")
	recordVersion(t, s, other.Handle, "# A")
	recordEdit(t, s, r.Handle, "# Bé") // 5 bytes of new text.
	recordEdit(t, s, other.Handle, "# Elsewhere")

	got, err := s.ReviewContent(ctx, r.Handle)
	if want := (ReviewContent{Threads: 4, DeviceBytes: 9 + 10 + 3 + 7 + 7 + 6 + 5 + 3 + 5 + 6 + 3}); err != nil || got != want {
		t.Errorf("ReviewContent = %+v, %v; want %+v", got, err, want)
	}
	if guests, others, err := s.ThreadComments(ctx, r.Handle, owner.ID); err != nil || guests != 0 || others != 2 {
		t.Errorf("ThreadComments = %d, %d, %v; want none of guests and 2 others", guests, others, err)
	}
	if _, _, err := s.ThreadComments(ctx, other.Handle, owner.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("ThreadComments through another review = %v, want ErrNotFound", err)
	}
	if _, err := s.ReviewContent(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("ReviewContent of an unknown review = %v, want ErrNotFound", err)
	}
}
