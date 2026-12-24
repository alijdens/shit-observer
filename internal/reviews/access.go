package reviews

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// A file the rules don't open makes an access request, which only the owner answers, where the agent
// runs: through the daemon's local API, never the app API.
// Requests live in memory, as pairing requests do: a restarted daemon has none, and a browser waiting on
// one shows it expired.

const (
	// AccessLifetime is how long an access request waits for the owner's answer before it expires.
	AccessLifetime = 10 * time.Minute
	// MaxWaitingPerBrowser is how many access requests a browser may have waiting at once.
	MaxWaitingPerBrowser = 3
	// accessRemembered is how long an answered or expired request is remembered, so that answering it
	// says it was, rather than that there is no such request.
	accessRemembered = time.Hour
)

// Clock tells the time and runs timers.
type Clock interface {
	Now() time.Time
	// AfterFunc calls f once d has passed, unless stop is called first; stop reports whether it was.
	AfterFunc(d time.Duration, f func()) (stop func() bool)
}

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

func (systemClock) AfterFunc(d time.Duration, f func()) func() bool {
	return time.AfterFunc(d, f).Stop
}

// WithClock makes the service read the time and run the access requests' timers on c instead of the
// system clock.
func WithClock(c Clock) Option {
	return func(s *Service) { s.clock = c }
}

// WithAccessURL names each access request's approval page url(id). Without it, requests have no URL.
func WithAccessURL(url func(id string) string) Option {
	return func(s *Service) { s.accessURL = url }
}

// WithAccessWaiting calls waiting(true) when a request starts waiting while none other does, before its
// URL is made, and waiting(false) once none waits any more, so the approval page is served only while it
// has a request to answer. The calls come in order, and waiting must not call the service.
func WithAccessWaiting(waiting func(bool)) Option {
	return func(s *Service) { s.accessWaiting = waiting }
}

// AccessState is where an access request stands.
type AccessState int

const (
	AccessWaiting AccessState = iota + 1
	AccessApproved
	AccessDenied
	AccessExpired
)

func (st AccessState) String() string {
	switch st {
	case AccessWaiting:
		return "waiting"
	case AccessApproved:
		return "approved"
	case AccessDenied:
		return "denied"
	case AccessExpired:
		return "expired"
	}
	return fmt.Sprintf("AccessState(%d)", int(st))
}

// AccessRequest is a file a browser asked to open in a review that the rules don't open.
type AccessRequest struct {
	// ID is random, and carried by the approval URL alone.
	ID string
	// Number is short, and names the request to the owner and the agent.
	Number int
	Review string
	// Doc is the review's shared doc, relative to its root.
	Doc string
	// Path is the file as the owner sees it, as Opened's.
	Path string
	// Reason is why it asks: files.MatchesAsk, files.Outside or files.NotInOpen, with the Pattern that
	// matched for the first and the file's Ext for the last.
	Reason  files.Reason
	Pattern string
	Ext     string
	// URL is the approval page's.
	URL string
	// Choices are the ways the owner may approve it beyond this once, each with the change it makes to
	// the settings. They name real paths, for the owner alone: the browser that asked never gets them.
	Choices []AccessChoice
	// Browsers are the browsers that asked, first asker first.
	Browsers  []store.DeviceRef
	At        time.Time
	ExpiresAt time.Time
	State     AccessState
}

// accessRequest is an AccessRequest with what the browser never learns.
type accessRequest struct {
	AccessRequest
	// real is the real path decided on, which approving opens, and base the folder it's read through.
	real, base string
	stop       func() bool
	endedAt    time.Time
	// reported is whether the agent was told of it.
	reported bool
}

// accessFile is a file in a review, by its real path.
type accessFile struct{ review, real string }

// Waiting is OpenFile's answer for a file that waits for the owner's approval: the request the browser
// made, or the one already waiting for the file in the review.
type Waiting struct{ Request AccessRequest }

func (w *Waiting) Error() string { return w.Request.Path + ": waits for the owner's approval" }

// ErrTooManyRequests refuses a browser's access request past MaxWaitingPerBrowser waiting.
var ErrTooManyRequests = fmt.Errorf("this browser already has %d files waiting for the owner's approval: wait until one is answered or expires", MaxWaitingPerBrowser)

// ErrNoAccessRequest means no access request has the number or id given, or it ended long ago.
var ErrNoAccessRequest = errors.New("no such access request")

// AccessEnded refuses an answer to a request that was answered already, or expired.
type AccessEnded struct{ Request AccessRequest }

func (e *AccessEnded) Error() string {
	if e.Request.State == AccessExpired {
		return fmt.Sprintf("request %d for %s expired", e.Request.Number, e.Request.Path)
	}
	return fmt.Sprintf("request %d for %s was %s already", e.Request.Number, e.Request.Path, e.Request.State)
}

// AccessRef names an access request: by its number or by its id.
type AccessRef struct {
	number int
	id     string
}

// AccessByNumber names the access request with number n.
func AccessByNumber(n int) AccessRef { return AccessRef{number: n} }

// AccessByID names the access request with id.
func AccessByID(id string) AccessRef { return AccessRef{id: id} }

func (ref AccessRef) String() string {
	if ref.id != "" {
		return fmt.Sprintf("id %q", ref.id)
	}
	return fmt.Sprintf("number %d", ref.number)
}

// askAccess makes the request for the file asks names, on behalf of by, or joins the one waiting for it
// in the review, which then counts against by too. It returns ErrTooManyRequests when that would take
// by past MaxWaitingPerBrowser, and wakes the agent's waits on the review for a new request.
func (s *Service) askAccess(asks *needsApproval, by store.DeviceRef) (AccessRequest, error) {
	s.accessMu.Lock()
	now := s.clock.Now()
	s.pruneAccess(now)
	file := accessFile{asks.review, asks.decision.Path}
	r := s.waitingFor[file]
	if r != nil && slices.ContainsFunc(r.Browsers, func(b store.DeviceRef) bool { return b.ID == by.ID }) {
		defer s.accessMu.Unlock()
		return r.public(), nil
	}
	if s.waitingOf(by.ID) >= MaxWaitingPerBrowser {
		s.accessMu.Unlock()
		return AccessRequest{}, ErrTooManyRequests
	}
	if r != nil {
		r.Browsers = append(r.Browsers, by)
		defer s.accessMu.Unlock()
		return r.public(), nil
	}
	s.accessNumber++
	id := newAccessID()
	if len(s.waitingFor) == 0 {
		s.accessWaiting(true)
	}
	r = &accessRequest{
		AccessRequest: AccessRequest{
			ID:        id,
			Number:    s.accessNumber,
			Review:    asks.review,
			Doc:       asks.doc,
			Path:      asks.path,
			Reason:    asks.decision.Reason,
			Pattern:   asks.decision.Pattern,
			Ext:       asks.decision.Ext,
			URL:       s.accessURL(id),
			Browsers:  []store.DeviceRef{by},
			At:        now,
			ExpiresAt: now.Add(AccessLifetime),
			State:     AccessWaiting,
		},
		real: asks.decision.Path,
		base: asks.decision.Base,
	}
	r.Choices = choices(r)
	s.access[id] = r
	s.waitingFor[file] = r
	r.stop = s.clock.AfterFunc(AccessLifetime, func() {
		s.answering.Lock()
		defer s.answering.Unlock()
		s.endAccess(context.Background(), r, AccessExpired)
	})
	out := r.public()
	s.accessMu.Unlock()
	s.notify(asks.review)
	return out, nil
}

// waitingOf counts the waiting requests browser asked for. s.accessMu is held.
func (s *Service) waitingOf(browser string) int {
	n := 0
	for _, r := range s.waitingFor {
		if slices.ContainsFunc(r.Browsers, func(b store.DeviceRef) bool { return b.ID == browser }) {
			n++
		}
	}
	return n
}

// WaitingAccess returns the access requests waiting for the owner's answer in the review with handle, or
// in every review for "", oldest first.
func (s *Service) WaitingAccess(handle string) []AccessRequest {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	var out []AccessRequest
	for _, r := range s.waitingFor {
		if handle == "" || r.Review == handle {
			out = append(out, r.public())
		}
	}
	slices.SortFunc(out, func(a, b AccessRequest) int { return a.Number - b.Number })
	return out
}

// reportAccess returns the requests waiting in the review with handle that the agent wasn't told of,
// oldest first, and counts them told, so each reaches the agent once, as a comment is picked up once.
func (s *Service) reportAccess(handle string) []AccessRequest {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	var out []AccessRequest
	for _, r := range s.waitingFor {
		if r.Review == handle && !r.reported {
			r.reported = true
			out = append(out, r.public())
		}
	}
	slices.SortFunc(out, func(a, b AccessRequest) int { return a.Number - b.Number })
	return out
}

// Access returns the request with id, waiting or ended within the hour, or an error wrapping
// ErrNoAccessRequest.
func (s *Service) Access(id string) (AccessRequest, error) {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	s.pruneAccess(s.clock.Now())
	r, ok := s.access[id]
	if !ok {
		return AccessRequest{}, fmt.Errorf("%w: %s", ErrNoAccessRequest, AccessByID(id))
	}
	return r.public(), nil
}

// ApproveAccess approves the waiting request ref names just this time, as ApproveAccessAlways does.
func (s *Service) ApproveAccess(ctx context.Context, ref AccessRef) (AccessRequest, error) {
	a, err := s.ApproveAccessAlways(ctx, ref, JustThisTime)
	return a.Request, err
}

// ApproveAccessAlways approves the waiting request ref names: OpenFile then opens its file in its review,
// and every device following the review gets AccessAnswered. An always other than JustThisTime also saves
// the change its choice makes to the settings first, and approves the other waiting requests the settings
// then open. It returns an error wrapping ErrNoAccessRequest, an *AccessEnded, a *ChoiceRefused for a
// choice the request doesn't offer, or a *SettingNotSaved, and approves nothing on any of them.
func (s *Service) ApproveAccessAlways(ctx context.Context, ref AccessRef, always Always) (Approval, error) {
	s.answering.Lock()
	defer s.answering.Unlock()
	r, err := s.waitingRequest(ref)
	if err != nil {
		return Approval{}, err
	}
	out := Approval{}
	if always != JustThisTime {
		i := slices.IndexFunc(r.Choices, func(c AccessChoice) bool { return c.Always == always })
		if i < 0 {
			return Approval{}, &ChoiceRefused{Request: s.publicOf(r), Always: always}
		}
		change := r.Choices[i].Change
		if out.File, err = s.saveSetting(change); err != nil {
			return Approval{}, &SettingNotSaved{Request: s.publicOf(r), Change: change, Err: err}
		}
		out.Change = &change
	}
	s.endAccess(ctx, r, AccessApproved)
	out.Request = s.publicOf(r)
	if out.Change != nil {
		out.Also = s.approveOpened(ctx)
	}
	return out, nil
}

// DenyAccess denies the waiting request ref names, as ApproveAccess approves it.
func (s *Service) DenyAccess(ctx context.Context, ref AccessRef) (AccessRequest, error) {
	s.answering.Lock()
	defer s.answering.Unlock()
	r, err := s.waitingRequest(ref)
	if err != nil {
		return AccessRequest{}, err
	}
	s.endAccess(ctx, r, AccessDenied)
	return s.publicOf(r), nil
}

// waitingRequest is the request ref names, an error wrapping ErrNoAccessRequest, or an *AccessEnded when
// it isn't waiting. s.answering is held, so it stays waiting until the caller ends it.
func (s *Service) waitingRequest(ref AccessRef) (*accessRequest, error) {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	s.pruneAccess(s.clock.Now())
	for _, r := range s.access {
		if (ref.id != "" && r.ID == ref.id) || (ref.id == "" && r.Number == ref.number) {
			if r.State != AccessWaiting {
				return nil, &AccessEnded{r.public()}
			}
			return r, nil
		}
	}
	return nil, fmt.Errorf("%w: %s", ErrNoAccessRequest, ref)
}

func (s *Service) publicOf(r *accessRequest) AccessRequest {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	return r.public()
}

// endAccess ends r as state, unless it ended already, and tells the devices following its review. The
// approval is in place before they hear of it, so the file opens for the browser that asks again then.
// It reports whether it ended r. s.answering is held.
func (s *Service) endAccess(ctx context.Context, r *accessRequest, state AccessState) bool {
	s.accessMu.Lock()
	if r.State != AccessWaiting {
		s.accessMu.Unlock()
		return false
	}
	r.State, r.endedAt = state, s.clock.Now()
	r.stop()
	file := accessFile{r.Review, r.real}
	delete(s.waitingFor, file)
	if len(s.waitingFor) == 0 {
		s.accessWaiting(false)
	}
	if state == AccessApproved {
		// Kept for the daemon's life, for a file missing now. One that exists joins the review below.
		s.approved[file] = r.base
	}
	ev := &appv1.AccessAnswered{Id: r.ID, Number: uint32(r.Number), Path: r.Path, Answer: accessAnswers[state]}
	s.accessMu.Unlock()
	// Not under accessMu: a snapshot reads the requests inside a store transaction.
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		return s.emit(ctx, st, r.Review, ev, nil)
	})
	// A review deleted meanwhile has nobody to tell.
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		slog.Error("telling the review an access request ended", "review", r.Review, "request", r.Number, "err", err)
	}
	if state == AccessApproved {
		// A file that can't be read now is the browser's to hear of, when it opens it.
		var unread *openFileError
		if err := s.joinApproved(ctx, r.Review, r.Path); err != nil && !errors.Is(err, store.ErrNotFound) && !errors.As(err, &unread) {
			slog.Error("joining an approved file to its review", "review", r.Review, "request", r.Number, "err", err)
		}
	}
	return true
}

var accessAnswers = map[AccessState]appv1.AccessAnswered_Answer{
	AccessApproved: appv1.AccessAnswered_ANSWER_APPROVED,
	AccessDenied:   appv1.AccessAnswered_ANSWER_DENIED,
	AccessExpired:  appv1.AccessAnswered_ANSWER_EXPIRED,
}

// approvedBase returns the folder an approved file of the review is read through, the decision's when it
// was asked for, and whether the owner approved it.
func (s *Service) approvedBase(handle, real string) (string, bool) {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	base, ok := s.approved[accessFile{handle, real}]
	return base, ok
}

// forgetAccess drops a deleted review's requests and approvals, telling nobody: the review is gone.
func (s *Service) forgetAccess(handle string) {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	for id, r := range s.access {
		if r.Review == handle {
			r.stop()
			delete(s.access, id)
		}
	}
	waited := len(s.waitingFor) > 0
	for f := range s.waitingFor {
		if f.review == handle {
			delete(s.waitingFor, f)
		}
	}
	if waited && len(s.waitingFor) == 0 {
		s.accessWaiting(false)
	}
	for f := range s.approved {
		if f.review == handle {
			delete(s.approved, f)
		}
	}
}

// stopAccess stops the requests' timers, as the service stops.
func (s *Service) stopAccess() {
	s.accessMu.Lock()
	defer s.accessMu.Unlock()
	for _, r := range s.access {
		r.stop()
	}
}

// pruneAccess forgets the requests that ended long enough ago. s.accessMu is held.
func (s *Service) pruneAccess(now time.Time) {
	for id, r := range s.access {
		if r.State != AccessWaiting && now.Sub(r.endedAt) >= accessRemembered {
			delete(s.access, id)
		}
	}
}

// public is r without what the browser never learns, sharing nothing with r. s.accessMu is held.
func (r *accessRequest) public() AccessRequest {
	out := r.AccessRequest
	out.Browsers = slices.Clone(r.Browsers)
	out.Choices = slices.Clone(r.Choices)
	return out
}

func newAccessID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

var accessReasons = map[files.Reason]appv1.AccessRequest_Reason{
	files.MatchesAsk: appv1.AccessRequest_REASON_MATCHES_ASK,
	files.Outside:    appv1.AccessRequest_REASON_OUTSIDE,
	files.NotInOpen:  appv1.AccessRequest_REASON_NOT_IN_OPEN,
}

func accessMessage(r AccessRequest) *appv1.AccessRequest {
	return &appv1.AccessRequest{
		Id:          r.ID,
		Number:      uint32(r.Number),
		Path:        r.Path,
		Reason:      accessReasons[r.Reason],
		Pattern:     r.Pattern,
		Extension:   r.Ext,
		ApprovalUrl: r.URL,
		ExpiresAt:   timestamppb.New(r.ExpiresAt),
	}
}

func accessMessages(rs []AccessRequest) []*appv1.AccessRequest {
	var out []*appv1.AccessRequest
	for _, r := range rs {
		out = append(out, accessMessage(r))
	}
	return out
}
