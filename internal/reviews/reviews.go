// Package reviews shares docs as reviews and serves a review's files: the shared doc, read through
// files.Read, or files.ReadReal when it's outside the review's root, and the files its links name, decided
// on by files.Decide and read through files.Open. Devices follow a review through its endpoints: its state,
// the shared doc's versions, and every change as an event, and comment on
// its passages in threads.
package reviews

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/store"
)

// PollInterval is how often a watched doc is checked for changes.
const PollInterval = 100 * time.Millisecond

// settlePolls is how many polls in a row must see a changed doc unchanged before it is read, so a doc
// written in several steps isn't read half-written.
const settlePolls = 2

// ErrStopped means the service has stopped.
var ErrStopped = errors.New("reviews service stopped")

// Service shares docs and serves reviews' files. Its methods are safe for concurrent use.
type Service struct {
	link   func(handle string) string
	bus    *appapi.Bus
	ticker func() (<-chan time.Time, func())
	// polled, when set, runs after each poll of a watched doc; tests wait on it.
	polled func()
	// listened, when set, runs once a wait counts as listening; tests wait on it.
	listened func()
	// readWatched reads a shared doc inside its review's root. It is files.Read; tests make it fail.
	readWatched func(root, name string) (files.Doc, error)
	// writeDoc writes the shared doc for the owner's edit. It is files.Write; tests change the file
	// before it.
	writeDoc func(root, rel string, content []byte, was [sha256.Size]byte) error
	// bounds are what a device may add to a review; tests lower them.
	bounds Bounds
	// agentMerges is whether an edit conflict goes to the agent as a thread, as the owner's setting says
	// when it happens.
	agentMerges func() bool
	// ownerName is the owner's name as it is now, empty while there is none.
	ownerName func() string
	// asksOwner is whether the owner is asked about each guest, as their setting says then.
	asksOwner func() bool
	// sendsOnArrival is whether a guest's comment goes to the agent as it arrives, as the owner's setting says
	// then.
	sendsOnArrival func() bool
	// fileRules are the [files] settings in use, read at each OpenFile and Share.
	fileRules func() config.Files
	// fileSettings saves a change to the [files] settings an approval makes; nil when none can be saved.
	fileSettings FileSettings
	clock        Clock
	// sharing is nil while the service shares no review.
	sharing *Sharing
	// guestCode draws the code of a guest who asks, which may be another's.
	guestCode func() string
	// accessURL is the approval page of the access request with an id.
	accessURL func(id string) string
	// accessWaiting is told when a request starts waiting with none other waiting, and when none waits
	// any more.
	accessWaiting func(waiting bool)

	// answering serializes ending the access requests, so a request stays waiting from the check that
	// it is to its answer, across the settings change saved for it.
	answering sync.Mutex
	// accessMu guards the access requests. It is never held while waiting for the store, whose
	// transactions read the requests for a snapshot.
	accessMu sync.Mutex
	// access are the waiting requests and those that ended within accessRemembered, by id.
	access map[string]*accessRequest
	// waitingFor are the waiting requests, by their file.
	waitingFor map[accessFile]*accessRequest
	// approved are the files the owner approved, with the folder each is read through.
	approved map[accessFile]string
	// accessNumber is the last request's number.
	accessNumber int

	// recording serializes reading a review's doc and recording it, so each doc version is compared with
	// the one recorded before.
	recording sync.Mutex

	// listening guards listeners, and serializes recording whether a review listens.
	listening sync.Mutex
	// listeners counts the agent's waits on each review, by handle.
	listeners map[string]int

	mu      sync.Mutex
	store   *store.Store
	stopped bool
	watches map[string]*watch
	// devices are the connections subscribed to each review, by handle.
	devices map[string]map[*connections.Conn]*deviceSub
	// guests are the guests' connections following each review, by handle: apart from devices, since a guest
	// isn't sent what they are, nor shows the review.
	guests map[string]map[*connections.GuestConn]*guestSub
	// onShown are called when a review becomes shown.
	onShown []func(handle string)
	// onActivity are called with the agent's activity on a review.
	onActivity []func(Activity)
	// changes are closed on a review's next change, by handle, waking the agent's waits.
	changes map[string]chan struct{}
}

// Option configures New.
type Option func(*Service)

// WithAgentMerges sends an edit conflict to the agent as a thread while merges says so, read at each
// conflict. Without it, every conflict goes back to the owner.
func WithAgentMerges(merges func() bool) Option {
	return func(s *Service) { s.agentMerges = merges }
}

// WithOwnerName has reviews tell their devices the owner's name, as name gives it now. OwnerNameChanged says
// when it changes. Without it, the owner has none.
func WithOwnerName(name func() string) Option {
	return func(s *Service) { s.ownerName = name }
}

// WithAsksOwner asks the owner about each guest while asks says so, read as each one joins, and otherwise lets in
// whoever has the link. AsksOwnerChanged says when it changes. Without it, the owner is always asked.
func WithAsksOwner(asks func() bool) Option {
	return func(s *Service) { s.asksOwner = asks }
}

// WithSendsOnArrival sends each guest's comment to the agent as it arrives while sends says so, read as each is
// stored. SendsOnArrivalChanged says when it changes. Without it, they all wait for the owner to send them.
func WithSendsOnArrival(sends func() bool) Option {
	return func(s *Service) { s.sendsOnArrival = sends }
}

// WithFileRules decides which files OpenFile opens, and which docs outside the working directory Share
// shares, by rules, read at each request, so a change of the
// settings applies at once. Without it, the built-in defaults decide.
func WithFileRules(rules func() config.Files) Option {
	return func(s *Service) { s.fileRules = rules }
}

// WithFileSettings saves the changes to the [files] settings an approval makes with settings, which the
// rules WithFileRules reads then use. Without it, an approval changes no setting.
func WithFileSettings(settings FileSettings) Option {
	return func(s *Service) { s.fileSettings = settings }
}

// New returns a service whose review links are link(handle), and which sends reviews' events through
// bus. It serves once Start gives it the store.
func New(link func(handle string) string, bus *appapi.Bus, opts ...Option) *Service {
	s := &Service{
		link: link,
		bus:  bus,
		ticker: func() (<-chan time.Time, func()) {
			t := time.NewTicker(PollInterval)
			return t.C, t.Stop
		},
		readWatched:    files.Read,
		writeDoc:       files.Write,
		bounds:         DefaultBounds,
		agentMerges:    func() bool { return false },
		ownerName:      func() string { return "" },
		asksOwner:      func() bool { return true },
		sendsOnArrival: func() bool { return false },
		fileRules:      config.DefaultFiles,
		clock:          systemClock{},
		guestCode:      randomCode,
		accessURL:      func(string) string { return "" },
		accessWaiting:  func(bool) {},
		access:         map[string]*accessRequest{},
		waitingFor:     map[accessFile]*accessRequest{},
		approved:       map[accessFile]string{},
		listeners:      map[string]int{},
		watches:        map[string]*watch{},
		devices:        map[string]map[*connections.Conn]*deviceSub{},
		guests:         map[string]map[*connections.GuestConn]*guestSub{},
		changes:        map[string]chan struct{}{},
	}
	for _, o := range opts {
		o(s)
	}
	return s
}

// Start gives the service the store, which the daemon opens only once it holds the lock, and records
// that no agent waits on any review, none survives the daemon, and that no review's agent warning holds
// until its connection tells this daemon its integration's version. It is called before the service's
// first use.
func (s *Service) Start(ctx context.Context, st *store.Store) error {
	s.mu.Lock()
	s.store = st
	s.mu.Unlock()
	if err := s.clearListening(ctx); err != nil {
		return err
	}
	return s.clearAgentWarnings(ctx)
}

// Stop ends every watch, closing their subscriptions' channels, the agent's waits, and the access
// requests' timers.
func (s *Service) Stop() {
	s.stopAccess()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	for _, w := range s.watches {
		w.end()
	}
	clear(s.watches)
	for _, c := range s.changes {
		close(c)
	}
	clear(s.changes)
}

func (s *Service) db() *store.Store {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.store
}

// Share is a request to share a doc.
type Share struct {
	// WorkingDir is the agent's working directory, an absolute path. It becomes the review's root.
	WorkingDir string
	// Path is the doc, relative to WorkingDir or absolute.
	Path string
	// AgentConnection is the agent connection the review belongs to.
	AgentConnection string
	// AgentWarning is the warning about the connection's integration, if any.
	AgentWarning string
	// AgentName is the agent's name the owner sees on its comments, if the integration gives one.
	AgentName string
	// SessionLabel is the harness session the doc is shared from, which its hooks find the review by;
	// empty for none.
	SessionLabel string
}

// Shared is a review that sharing created.
type Shared struct {
	Handle string
	Link   string
}

// Refusal is a request, such as a share, refused because of what was asked; its message says why.
type Refusal struct{ Err error }

func (r *Refusal) Error() string { return r.Err.Error() }
func (r *Refusal) Unwrap() error { return r.Err }

// Unmet is a device's command refused because the review doesn't allow it as it stands, such as a
// passage that isn't in the version it names; its message is for the owner.
type Unmet struct{ Err error }

func (u *Unmet) Error() string { return u.Err.Error() }
func (u *Unmet) Unwrap() error { return u.Err }

// Share creates a review of the doc at sh.Path, rooted at sh.WorkingDir, with the doc as it is now as
// its first version. It refuses a doc that files.Read wouldn't serve, and one outside sh.WorkingDir unless
// the [files] settings open it without asking. The review records the root and the doc by their real paths.
func (s *Service) Share(ctx context.Context, sh Share) (Shared, error) {
	if sh.AgentConnection == "" {
		return Shared{}, &Refusal{errors.New("the agent connection is missing")}
	}
	root, err := realDir(sh.WorkingDir)
	if err != nil {
		return Shared{}, &Refusal{err}
	}
	doc, err := s.docToShare(root, sh.Path)
	if err != nil {
		return Shared{}, &Refusal{err}
	}
	st := s.db()
	var r store.Review
	// The first version is the doc as shared, whatever the agent changes before anyone watches it.
	err = st.Tx(ctx, func(ctx context.Context) error {
		var err error
		if r, err = st.CreateReview(ctx, store.NewReview{RootDir: root, DocPath: doc.Path, AgentConnection: sh.AgentConnection, AgentWarning: sh.AgentWarning, AgentName: sh.AgentName, SessionLabel: sh.SessionLabel}); err != nil {
			return err
		}
		_, _, err = st.RecordDocVersion(ctx, r.Handle, store.SharedDoc, doc.Content, store.FileAuthor)
		return err
	})
	if err != nil {
		return Shared{}, err
	}
	return Shared{Handle: r.Handle, Link: s.link(r.Handle)}, nil
}

func realDir(dir string) (string, error) {
	if !filepath.IsAbs(dir) {
		return "", fmt.Errorf("working directory %q isn't an absolute path", dir)
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", fmt.Errorf("working directory %q can't be resolved", dir)
	}
	if info, err := os.Stat(real); err != nil || !info.IsDir() {
		return "", fmt.Errorf("working directory %q isn't a directory", dir)
	}
	return real, nil
}

// Doc is a file of a review.
type Doc struct {
	files.Doc
	// IsReviewDoc tells whether this is the doc the review was shared for; any other is a linked doc.
	IsReviewDoc bool
}

// errReloadToAsk refuses a linked doc that asks. Pages older than OpenFile show it as it is, after "shit
// won't open it: ", and can't show an access request, which the page they reload to can.
var errReloadToAsk = errors.New("it needs your approval; reload the page to ask for it")

// OpenLinkedDoc reads the markdown doc at path, relative to the shared doc's directory, as a link in the
// doc is, for pages older than OpenFile. It opens only what OpenFile opens without asking, and never makes
// or joins an access request, nor has the file join the review. The path's text is decided first: an
// absolute path (a device doesn't know where the root is) or one that climbs out of the root is
// files.ErrOutsideRoot, a name without the .md extension files.ErrNotMarkdown, whether or not such a file
// exists. A path that passes but whose real file is outside the root or isn't markdown is
// files.ErrMissing, whatever the rules open; any other that asks is errReloadToAsk, whether or not it
// exists. A path that can't be resolved is decided as written, cleaned: it is errReloadToAsk when that
// asks, and files.ErrMissing only when the rules open it. It marks the review as used, and returns store.ErrNotFound for an unknown one.
func (s *Service) OpenLinkedDoc(ctx context.Context, handle, path string) (Doc, error) {
	r, err := s.review(ctx, handle)
	if err != nil {
		return Doc{}, err
	}
	if filepath.IsAbs(path) {
		return Doc{}, fmt.Errorf("%s: %w", path, files.ErrOutsideRoot)
	}
	name := filepath.Join(filepath.Dir(r.DocPath), path)
	if rel, err := filepath.Rel(r.RootDir, name); isOutside(r) && err == nil {
		name = rel
	}
	if !filepath.IsLocal(name) {
		return Doc{}, fmt.Errorf("%s: %w", name, files.ErrOutsideRoot)
	}
	if !files.IsMarkdown(name) {
		return Doc{}, fmt.Errorf("%s: %w", name, files.ErrNotMarkdown)
	}
	o, err := s.reviewOpener(ctx, r)
	if err != nil {
		return Doc{}, err
	}
	missing := fmt.Errorf("%s: %w", name, files.ErrMissing)
	d := files.Decide(o.rules, r.RootDir, name)
	rel, err := filepath.Rel(r.RootDir, d.Path)
	if err != nil || !filepath.IsLocal(rel) || !files.IsMarkdown(d.Path) {
		return Doc{}, missing
	}
	f, err := o.openDecided(name, d)
	var asks *needsApproval
	switch {
	case errors.As(err, &asks):
		return Doc{}, errReloadToAsk
	case errors.Is(err, files.ErrUnresolvable):
		return Doc{}, missing
	case err != nil:
		return Doc{}, err
	case f.Kind != files.Markdown:
		// An image named .md, which files.Open tells by its content.
		return Doc{}, missing
	}
	return Doc{Doc: files.Doc{Path: filepath.ToSlash(rel), Content: f.Content}, IsReviewDoc: f.SharedDoc}, nil
}

// review returns the review with handle, marking it as used.
func (s *Service) review(ctx context.Context, handle string) (store.Review, error) {
	st := s.db()
	if err := st.TouchReview(ctx, handle); err != nil {
		return store.Review{}, err
	}
	return st.Review(ctx, handle)
}
