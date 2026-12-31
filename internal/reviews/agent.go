package reviews

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/alijdens/shit-observer/internal/placement"
	"github.com/alijdens/shit-observer/internal/store"
)

// The agent's side of a review: wait for comments, read threads, open
// one, reply, resolve and finish. Each takes the review's handle and marks the review as used; all but
// finishing connect an ended review again.

// ErrNotPickedUp refuses to finish a review with owner, device or sent guest comments its agent hasn't read.
var ErrNotPickedUp = errors.New("the review has comments you haven't read")

// WaitingError refuses to finish a review with this many guests' comments that wait for the owner to send them.
type WaitingError int

func (n WaitingError) Error() string {
	wait, them := "comments from guests wait", "them"
	if n == 1 {
		wait, them = "comment from a guest waits", "it"
	}
	return fmt.Sprintf("%d %s for the owner to send %s to you, and finishing deletes %s: ask the user in your conversation, "+
		"and only if they agree finish with --discard-guest-comments (discard_guest_comments in finish_review)", int(n), wait, them, them)
}

// Woken is what a wait returns.
type Woken struct {
	// Comments is the number of owner, device and sent guest comments and edit conflicts the agent hasn't
	// picked up, and FromGuests how many of them are guests'.
	Comments, FromGuests int
	// Edits are the owner's edits the agent hasn't picked up that the owner told it about, oldest first.
	// Saving an edit doesn't wake a wait, only telling does.
	Edits []AgentEdit
	// Access are the access requests waiting in the review that the agent wasn't told of, oldest first,
	// which this wait tells it of.
	Access []AccessRequest
}

// Wait returns the owner, device and sent guest comments and edit conflicts on the review its agent hasn't
// picked up, the owner's edits it told the agent about and the access requests the agent wasn't told of, at once if
// there are some, otherwise once one arrives. Each access request reaches one wait or read of the threads.
// It returns ctx's error when ctx ends first, store.ErrNotFound
// for an unknown or deleted review, and ErrStopped once the service stops. It connects an ended review
// again. While it waits, the review counts as listening, ended or not, and its doc is watched, so the
// doc's versions follow the agent's edits with no device open.
func (s *Service) Wait(ctx context.Context, handle string) (Woken, error) {
	if err := s.connect(ctx, handle); err != nil {
		return Woken{}, err
	}
	sub, err := s.WatchDoc(ctx, handle)
	if err != nil {
		return Woken{}, err
	}
	defer sub.Close()
	listening := false
	defer func() {
		if listening {
			s.unlisten(handle)
		}
	}()
	for {
		// Taken before the check, so a change committed after it still wakes this wait.
		changed, err := s.changed(handle)
		if err != nil {
			return Woken{}, err
		}
		w, err := s.pending(ctx, handle)
		if err != nil {
			return Woken{}, err
		}
		// Taken last, so an error before it leaves them to the next wait.
		w.Access = s.reportAccess(handle)
		if w.Comments+len(w.Edits)+len(w.Access) > 0 {
			return w, nil
		}
		if !listening {
			if err := s.listen(ctx, handle); err != nil {
				return Woken{}, err
			}
			listening = true
		}
		select {
		case <-ctx.Done():
			return Woken{}, ctx.Err()
		case <-changed:
		}
	}
}

// EndAgentReviews ends the reviews of the agent connection that haven't ended, once the connection
// ended for good, so the owner sees no answer is coming.
func (s *Service) EndAgentReviews(ctx context.Context, conn string) error {
	handles, err := s.db().OpenReviewsOfAgent(ctx, conn)
	if err != nil {
		return err
	}
	return s.endReviews(ctx, handles)
}

// EndSessionReviews ends the reviews labelled with the harness session that haven't ended, whichever
// agent connection shared them, once the session ended.
func (s *Service) EndSessionReviews(ctx context.Context, session string) error {
	handles, err := s.db().OpenReviewsOfSession(ctx, session)
	if err != nil {
		return err
	}
	return s.endReviews(ctx, handles)
}

// endReviews ends each review, going on past one that fails.
func (s *Service) endReviews(ctx context.Context, handles []string) error {
	var errs []error
	for _, h := range handles {
		// A review deleted meanwhile has nothing left to end.
		if err := s.EndReview(ctx, h); err != nil && !errors.Is(err, store.ErrNotFound) {
			errs = append(errs, fmt.Errorf("ending review %s: %w", h, err))
		}
	}
	return errors.Join(errs...)
}

// LabelReview labels the review with the harness session label, replacing any label it had; an empty one
// removes it. An ended review is labelled too. The label grants nothing, so it changes nothing else of
// the review and emits no event. It returns
// store.ErrNotFound for an unknown review.
func (s *Service) LabelReview(ctx context.Context, handle, label string) error {
	return s.db().SetSessionLabel(ctx, handle, label)
}

// OpenSessionReviews returns the reviews labelled with the harness session that haven't ended, oldest
// first, whichever agent connection shared them.
func (s *Service) OpenSessionReviews(ctx context.Context, session string) ([]store.Review, error) {
	st := s.db()
	handles, err := st.OpenReviewsOfSession(ctx, session)
	if err != nil {
		return nil, err
	}
	var out []store.Review
	for _, h := range handles {
		r, err := st.Review(ctx, h)
		// Deleted meanwhile.
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// ReviewAgent returns the agent connection the review belongs to, and the review's warning about its
// integration, empty when there is none. It returns store.ErrNotFound for an unknown review.
func (s *Service) ReviewAgent(ctx context.Context, handle string) (conn, warning string, err error) {
	r, err := s.db().Review(ctx, handle)
	return r.AgentConnection, r.AgentWarning, err
}

// AgentListening tells whether a wait is pending on the review, as the owner sees the agent listening.
// It returns store.ErrNotFound for an unknown review.
func (s *Service) AgentListening(ctx context.Context, handle string) (bool, error) {
	r, err := s.db().Review(ctx, handle)
	return r.Listening, err
}

// AgentsWithOpenReviews returns the agent connections with reviews that haven't ended.
func (s *Service) AgentsWithOpenReviews(ctx context.Context) ([]string, error) {
	return s.db().AgentsWithOpenReviews(ctx)
}

// pending is what the agent hasn't picked up, but for the access requests. It reads the edits rather than
// counting them first: the agent may pick them up in between, and the wait would return with nothing.
func (s *Service) pending(ctx context.Context, handle string) (Woken, error) {
	st := s.db()
	if _, err := st.Review(ctx, handle); err != nil {
		return Woken{}, err
	}
	cs, err := st.CommentsNotPickedUp(ctx, handle)
	if err != nil {
		return Woken{}, err
	}
	conflicts, err := st.ConflictsNotPickedUp(ctx, handle)
	if err != nil {
		return Woken{}, err
	}
	edits, err := unreadEdits(ctx, st, handle)
	if err != nil {
		return Woken{}, err
	}
	w := Woken{Comments: len(cs) + len(conflicts)}
	for _, c := range cs {
		if c.Author == store.GuestAuthor {
			w.FromGuests++
		}
	}
	for _, e := range edits {
		if e.Told {
			w.Edits = append(w.Edits, e)
		}
	}
	return w, nil
}

// listen counts a wait on the review, which listens from the first one on.
func (s *Service) listen(ctx context.Context, handle string) error {
	s.listening.Lock()
	defer s.listening.Unlock()
	if s.listeners[handle] == 0 {
		if err := s.SetListening(ctx, handle, true); err != nil {
			return err
		}
	}
	s.listeners[handle]++
	if s.listened != nil {
		s.listened()
	}
	return nil
}

// unlisten undoes listen: the review stops listening with its last wait.
func (s *Service) unlisten(handle string) {
	s.listening.Lock()
	defer s.listening.Unlock()
	if s.listeners[handle]--; s.listeners[handle] > 0 {
		return
	}
	delete(s.listeners, handle)
	err := s.SetListening(context.Background(), handle, false)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		slog.Error("recording that no agent listens", "review", handle, "err", err)
	}
}

// changed returns a channel closed on the review's next change: an event, its deletion, or the
// service stopping.
func (s *Service) changed(handle string) (<-chan struct{}, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return nil, ErrStopped
	}
	c, ok := s.changes[handle]
	if !ok {
		c = make(chan struct{})
		s.changes[handle] = c
	}
	return c, nil
}

// notify wakes the waits on the review.
func (s *Service) notify(handle string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.changes[handle]; ok {
		close(c)
		delete(s.changes, handle)
	}
}

// AgentRead is what the agent reads of a review's threads.
type AgentRead struct {
	// DocPath is the shared doc, as the owner sees it.
	DocPath string
	// Threads are on any file of the review, oldest first.
	Threads []Thread
	// Files holds, by ordinal, the path of each file the threads are on other than the shared doc, as the
	// owner sees it.
	Files map[int64]string
	// New holds the ids of the owner, device and guest comments this read picked up, and NewConflicts those of
	// the edit-conflict threads.
	New, NewConflicts map[int64]bool
	// Shared is whether the review is, so guests read what the agent writes on its shared doc.
	Shared bool
	// Waiting holds, by thread of Threads, how many comments of guests in it wait for the owner to send them,
	// and WaitingElsewhere is how many do in threads the agent doesn't get, whichever thread was asked for: all
	// it hears of either.
	Waiting          map[int64]int
	WaitingElsewhere int
	// Lines holds, by thread, where it is in its file's latest version: the lines of its passage when
	// it's placed, the line of the point where it was lost when it's detached with one.
	Lines map[int64]Lines
	// Edits are the owner's edits this read picked up, oldest first.
	Edits []AgentEdit
	// Access are the access requests waiting in the review that no wait told the agent of, oldest first.
	Access []AccessRequest
}

// Lines are lines of a doc version, counted from 1.
type Lines struct {
	First, Last int
}

// AgentThreads lists the threads on every file of the review, oldest first, or only the one with id
// thread when it isn't 0, and marks the owner, device and guest comments and the edit conflicts it returns as picked up,
// connecting an ended review again. With either, it returns the
// owner's edits the agent hasn't picked up and marks them picked up,
// and the access requests no wait told the agent of, which it
// tells it of. It returns store.ErrNotFound for an unknown review or thread.
func (s *Service) AgentThreads(ctx context.Context, handle string, thread int64) (AgentRead, error) {
	out := AgentRead{New: map[int64]bool{}, NewConflicts: map[int64]bool{}, Waiting: map[int64]int{}, Files: map[int64]string{}, Lines: map[int64]Lines{}}
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := s.connect(ctx, handle); err != nil {
			return err
		}
		r, err := st.Review(ctx, handle)
		if err != nil {
			return err
		}
		out.DocPath = ShownDoc(r)
		if _, err := st.Share(ctx, handle); err == nil {
			out.Shared = true
		} else if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		rfs, err := st.ReviewFiles(ctx, handle)
		if err != nil {
			return err
		}
		// Every file's, so the agent reads all the threads the wait counts.
		for _, f := range rfs {
			all, err := threads(ctx, st, handle, f.Ordinal)
			if err != nil {
				return err
			}
			var ths []Thread
			for _, th := range all {
				held := len(th.Comments)
				var ok bool
				th.Thread, ok = forAgent(th.Thread)
				waiting := held - len(th.Comments)
				switch {
				case !ok:
					out.WaitingElsewhere += waiting
				case thread == 0 || th.ID == thread:
					ths = append(ths, th)
					if waiting > 0 {
						out.Waiting[th.ID] = waiting
					}
				}
			}
			if len(ths) == 0 {
				continue
			}
			lines, err := threadLines(ctx, st, handle, f.Ordinal, ths)
			if err != nil {
				return err
			}
			maps.Copy(out.Lines, lines)
			if f.Ordinal != store.SharedDoc {
				out.Files[f.Ordinal] = f.Path
			}
			out.Threads = append(out.Threads, ths...)
		}
		if thread != 0 && len(out.Threads) == 0 {
			return store.ErrNotFound
		}
		slices.SortFunc(out.Threads, func(a, b Thread) int { return cmp.Compare(a.ID, b.ID) })
		var unread, conflicts []int64
		for _, th := range out.Threads {
			if th.Kind == store.EditConflict && th.PickedUpAt.IsZero() {
				conflicts = append(conflicts, th.ID)
			}
			for _, c := range th.Comments {
				if c.Author != store.Agent && c.PickedUpAt.IsZero() {
					unread = append(unread, c.ID)
				}
			}
		}
		if out.Edits, err = unreadEdits(ctx, st, handle); err != nil {
			return err
		}
		edits := make([]int64, len(out.Edits))
		for i, e := range out.Edits {
			edits[i] = e.ID
		}
		pickedEdits, err := st.MarkDocEditsPickedUp(ctx, handle, edits)
		if err != nil {
			return err
		}
		if len(pickedEdits) > 0 {
			if err := s.emitUnreadEdits(ctx, st, handle); err != nil {
				return err
			}
		}
		marked, markedConflicts, err := s.MarkPickedUp(ctx, handle, unread, conflicts)
		for _, id := range marked {
			out.New[id] = true
		}
		for _, id := range markedConflicts {
			out.NewConflicts[id] = true
		}
		return err
	})
	if err == nil {
		out.Access = s.reportAccess(handle)
	}
	return out, err
}

// forAgent is th as the agent gets it, without the comments of guests that wait for the owner to send them, and
// false when there are only those: to the agent neither exists.
// Whatever the agent is told of a thread, or names one by, goes through it.
func forAgent(th store.Thread) (store.Thread, bool) {
	all := th.Comments
	th.Comments = nil
	for _, c := range all {
		if !c.Waiting() {
			th.Comments = append(th.Comments, c)
		}
	}
	// An edit conflict starts with no comment.
	return th, len(th.Comments) > 0 || len(all) == 0
}

// agentsThread is the thread of the review with id as forAgent has it, or store.ErrNotFound.
func agentsThread(ctx context.Context, st *store.Store, handle string, id int64) (store.Thread, error) {
	th, err := st.Thread(ctx, handle, id)
	if err != nil {
		return store.Thread{}, err
	}
	th, ok := forAgent(th)
	if !ok {
		return store.Thread{}, store.ErrNotFound
	}
	return th, nil
}

// threadLines finds the lines of ths, threads on a file of the review placed in its latest version, in
// its text.
func threadLines(ctx context.Context, st *store.Store, handle string, file int64, ths []Thread) (map[int64]Lines, error) {
	out := map[int64]Lines{}
	texts := newTexts(st, handle, file)
	for _, th := range ths {
		p := th.Placement
		if p == nil {
			continue
		}
		text, err := texts.get(ctx, p.Version)
		if err != nil {
			return nil, err
		}
		switch {
		case p.State != store.Detached:
			if first, last, ok := placement.Lines(text, placement.Range{Start: int(p.Start), End: int(p.End)}); ok {
				out[th.ID] = Lines{first, last}
			}
		case p.LostAt != nil:
			if line, ok := placement.LineAt(text, int(*p.LostAt)); ok {
				out[th.ID] = Lines{line, line}
			}
		}
	}
	return out, nil
}

// AgentPosted is a comment the agent posted.
type AgentPosted struct {
	store.Comment
	// Passages are those its links quote, in the order they first do.
	Passages []LinkedPassage
}

// AgentReply posts text in a thread of the review as its agent, after recording the doc and the file the
// thread is on as they are now, so the reply follows the edits it may talk about,
// and connects an ended review again. The passages text's links quote are kept, and it is
// stored with their ids (linkPassages). It refuses an empty text, and one with a shit: link that doesn't
// resolve, with a *Refusal.
func (s *Service) AgentReply(ctx context.Context, handle string, thread int64, text string) (AgentPosted, error) {
	if text == "" {
		return AgentPosted{}, &Refusal{errors.New("a comment needs text")}
	}
	if err := s.takeUp(ctx, handle); err != nil {
		return AgentPosted{}, err
	}
	if err := s.recordFileOf(ctx, handle, thread); err != nil {
		return AgentPosted{}, err
	}
	var out AgentPosted
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		th, err := agentsThread(ctx, st, handle, thread)
		if err != nil {
			return err
		}
		stored, passages, linked, err := s.linkPassages(ctx, st, handle, th.File, text)
		if err != nil {
			return err
		}
		out.Passages = linked
		out.Comment, err = s.AddComment(ctx, handle, thread, store.Agent, stored, passages...)
		return err
	})
	return out, err
}

// recordFileOf records the file a thread of the review is on as it is now, when it isn't the shared doc, which
// takeUp records.
func (s *Service) recordFileOf(ctx context.Context, handle string, thread int64) error {
	st := s.db()
	r, err := st.Review(ctx, handle)
	if err != nil {
		return err
	}
	th, err := st.Thread(ctx, handle, thread)
	if err != nil || th.File == store.SharedDoc {
		return err
	}
	f, err := fileOf(ctx, st, handle, th.File)
	if err != nil {
		return err
	}
	return s.recordDoc(ctx, handle, f, func() DocEvent { return s.readFile(r, f) })
}

// AgentComment opens a thread as the review's agent on the passage quote is in the shared doc, with text
// as its first comment: AgentFileComment on the shared doc, returning the thread and the lines of its
// passage.
func (s *Service) AgentComment(ctx context.Context, handle, quote, text string, line int) (Thread, Lines, error) {
	o, err := s.AgentFileComment(ctx, handle, "", quote, text, line)
	return o.Thread, o.Lines, err
}

// AgentOpened is a thread the agent opened.
type AgentOpened struct {
	Thread
	// File is the file it is on as the owner sees its path, empty for the shared doc.
	File string
	// Lines are its passage's.
	Lines Lines
	// Passages are as AgentPosted's.
	Passages []LinkedPassage
}

// AgentFileComment opens a thread as the review's agent on the passage quote is in file, with text as its
// first comment, after recording the doc and connecting the review as AgentReply does; the passages text's
// links quote are file's. file is a path from the review's root, ~/… or absolute, empty for the shared doc.
// A file the review doesn't hold joins it only when it opens without asking, as OpenFile has it join:
// the owner has to open any other first. quote is the passage's
// markdown source, which must occur exactly once in the file's latest version, or exactly once among the
// occurrences on line when it isn't 0, so the thread is never created detached. It refuses an empty quote or text, a line under 0, a file
// that asks, can't be read, is an image or can't join, a text with a shit: link that doesn't resolve and
// a quote that doesn't place the thread with a *Refusal, saying where the quote occurs.
func (s *Service) AgentFileComment(ctx context.Context, handle, file, quote, text string, line int) (AgentOpened, error) {
	switch {
	case text == "":
		return AgentOpened{}, &Refusal{errors.New("a comment needs text")}
	case quote == "":
		return AgentOpened{}, &Refusal{errors.New("a thread needs a quote of its passage")}
	case !utf8.ValidString(quote):
		return AgentOpened{}, &Refusal{errors.New("the quote isn't valid UTF-8")}
	case line < 0:
		return AgentOpened{}, &Refusal{fmt.Errorf("line %d: lines are counted from 1", line)}
	}
	if err := s.takeUp(ctx, handle); err != nil {
		return AgentOpened{}, err
	}
	on := sharedDoc
	if file != "" {
		var err error
		check := func(path string, content []byte) error {
			if err := noShareLinkFrom(ctx, s.db(), store.Agent, text); err != nil {
				return err
			}
			links, broken := commentLinks(text)
			if _, err := checkLinks(ctx, s.db(), handle, links, broken, quotedFile{path: path, content: string(content)}); err != nil {
				return err
			}
			_, err := onlyOccurrence(string(content), quote, line, path)
			return err
		}
		if on, err = s.agentFile(ctx, handle, file, check); err != nil {
			return AgentOpened{}, err
		}
	}
	var out AgentOpened
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := noShareLinkFrom(ctx, st, store.Agent, text); err != nil {
			return err
		}
		r, err := st.Review(ctx, handle)
		if err != nil {
			return err
		}
		path := ShownDoc(r)
		if on.Ordinal != store.SharedDoc {
			path, out.File = on.Path, on.Path
		} else if r.DocUnavailable != "" {
			return &Refusal{fmt.Errorf("%s can't be read now (%s): a thread needs the doc as it is", path, r.DocUnavailable)}
		}
		stored, passages, linked, err := s.linkPassages(ctx, st, handle, on.Ordinal, text)
		if err != nil {
			return err
		}
		latest, err := latestVersion(ctx, st, handle, on.Ordinal)
		if err != nil {
			return err
		}
		v, err := st.DocVersion(ctx, handle, on.Ordinal, latest)
		if err != nil {
			return err
		}
		content := string(v.Content)
		var at occurrence
		if at, err = onlyOccurrence(content, quote, line, path); err != nil {
			return err
		}
		a := store.Anchor{Version: latest, Start: int64(at.r.Start), End: int64(at.r.End), Quote: quote}
		th, err := st.CreateThread(ctx, handle, on.Ordinal, a, store.Agent, stored)
		if err != nil {
			return err
		}
		if out.Thread, err = s.placeNew(ctx, st, handle, th, a, content, passages...); err != nil {
			return err
		}
		out.Lines, out.Passages = at.lines, linked
		s.active(ctx, st, Activity{Handle: handle, Thread: th.ID, Text: stored, Opened: true})
		return nil
	})
	return out, err
}

// occurrence is where a quote occurs in a doc version: its range, in UTF-16 code units, and its lines.
type occurrence struct {
	r     placement.Range
	lines Lines
}

// quoteFound is what findQuote finds: how many times a quote occurs, all and on the line asked for, the byte
// offset and the lines of the last of those, and the lines of all.
type quoteFound struct {
	all, on int
	at      int
	atLines Lines
	where   lineList
}

func (f quoteFound) occurrence(content, quote string) occurrence {
	return occurrence{r: placement.RangeOf(content, f.at, f.at+len(quote)), lines: f.atLines}
}

// findQuote finds the occurrences of quote, which isn't empty, in content, those on line too when it isn't 0. It
// reads content once, since it runs in the store's write transaction.
func findQuote(content, quote string, line int) quoteFound {
	var f quoteFound
	pos, ln := 0, 1 // ln is the line the byte at pos is on
	span := strings.Count(quote[:len(quote)-1], "\n")
	// Overlapping ones count too: each is a passage the quote could mean.
	for i := 0; ; i++ {
		j := strings.Index(content[i:], quote)
		if j < 0 {
			return f
		}
		i += j
		ln += strings.Count(content[pos:i], "\n")
		pos = i
		ls := Lines{ln, ln + span}
		f.all++
		f.where.add(ls)
		if line == 0 || line >= ls.First && line <= ls.Last {
			f.on++
			f.at, f.atLines = i, ls
		}
	}
}

// onlyOccurrence is quote's only occurrence in content, the text of the doc at path, or its only one
// on line when it isn't 0. Otherwise it refuses with a *Refusal saying how many times and on which
// lines quote occurs, so the agent can name the one it means.
func onlyOccurrence(content, quote string, line int, path string) (occurrence, error) {
	f := findQuote(content, quote, line)
	switch {
	case f.on == 1:
		return f.occurrence(content, quote), nil
	case f.all == 0:
		return occurrence{}, &Refusal{notInFile(path)}
	case line == 0:
		return occurrence{}, &Refusal{fmt.Errorf("the quote occurs %s in %s, %s: give the line of the one you mean", times(f.all), path, f.where)}
	case f.on == 0:
		return occurrence{}, &Refusal{fmt.Errorf("the quote isn't on line %d of %s; it occurs %s, %s", line, path, times(f.all), f.where)}
	}
	return occurrence{}, &Refusal{fmt.Errorf("the quote occurs %s on line %d of %s: quote more of the passage you mean", times(f.on), line, path)}
}

func notInFile(path string) error {
	return fmt.Errorf("the quote isn't in %s as it is now: quote its markdown source exactly as the file has it", path)
}

func times(n int) string {
	if n == 1 {
		return "once"
	}
	return fmt.Sprintf("%d times", n)
}

// listedLines is how many lines a refusal names before it says how many more the quote is on.
const listedLines = 10

// lineList collects the lines a quote's occurrences are on, in the doc's order, for a refusal.
type lineList struct {
	listed []Lines
	last   Lines
	more   int
}

func (l *lineList) add(ls Lines) {
	// Several on one line are that line once.
	if ls == l.last {
		return
	}
	l.last = ls
	if len(l.listed) < listedLines {
		l.listed = append(l.listed, ls)
	} else {
		l.more++
	}
}

// String says which lines were added: "on line 4", "on lines 4, 12-13 and 42", "on lines 1, 2, …, 10
// and 412 more".
func (l lineList) String() string {
	ls := make([]string, len(l.listed))
	for i, o := range l.listed {
		ls[i] = strconv.Itoa(o.First)
		if o.Last != o.First {
			ls[i] += "-" + strconv.Itoa(o.Last)
		}
	}
	switch {
	case l.more > 0:
		return "on lines " + strings.Join(ls, ", ") + " and " + strconv.Itoa(l.more) + " more"
	case len(ls) == 1 && l.listed[0].First == l.listed[0].Last:
		return "on line " + ls[0]
	case len(ls) == 1:
		return "on lines " + ls[0]
	}
	return "on lines " + strings.Join(ls[:len(ls)-1], ", ") + " and " + ls[len(ls)-1]
}

// AgentResolve resolves a thread of the review as its agent, after recording the doc and connecting the
// review as AgentReply does, and returns it as forAgent has it.
func (s *Service) AgentResolve(ctx context.Context, handle string, thread int64) (Thread, error) {
	if err := s.takeUp(ctx, handle); err != nil {
		return Thread{}, err
	}
	var out Thread
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if _, err := agentsThread(ctx, st, handle, thread); err != nil {
			return err
		}
		var err error
		out, err = s.ResolveThread(ctx, handle, thread, store.Agent)
		out.Thread, _ = forAgent(out.Thread)
		return err
	})
	return out, err
}

// takeUp starts an agent operation that writes to the review: it connects an ended review again and
// records the doc as it is now.
func (s *Service) takeUp(ctx context.Context, handle string) error {
	if err := s.connect(ctx, handle); err != nil {
		return err
	}
	return s.RecordDocVersion(ctx, handle)
}

// Finish deletes the review its agent is done with, ended or not, and emits ReviewDeleted. It refuses
// one with owner, device or sent guest comments the agent hasn't picked up with ErrNotPickedUp, and one with
// guests' comments that wait for the owner with a WaitingError unless discardWaiting, checked in the same
// transaction as the deletion so none arrives in between. Edit conflicts don't hold it up: the latest
// version is already in the file. It returns store.ErrNotFound for an unknown
// review.
func (s *Service) Finish(ctx context.Context, handle string, discardWaiting bool) error {
	// Marked used apart from the deletion, which a refusal rolls back.
	if _, err := s.review(ctx, handle); err != nil {
		return err
	}
	return s.deleteReview(ctx, handle, func(ctx context.Context, st *store.Store, _ store.Review) error {
		cs, err := st.CommentsNotPickedUp(ctx, handle)
		if err != nil {
			return err
		}
		if len(cs) > 0 {
			return fmt.Errorf("%w (%d): read them first", ErrNotPickedUp, len(cs))
		}
		if discardWaiting {
			return nil
		}
		waiting, err := st.WaitingComments(ctx, handle)
		if err == nil && waiting > 0 {
			return WaitingError(waiting)
		}
		return err
	})
}
