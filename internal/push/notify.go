package push

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// The agent's replies and changes to the doc reach the owner's browsers as notifications while the
// review is on none of their screens: one per thread, one for the doc and one for the threads the agent
// opens together, each sent once the agent has been quiet on it for a while and replacing the one before
// it.

const (
	// Quiet is how long a thread or the doc goes without activity before its notification is sent, so a
	// burst of replies is one notification, carrying the latest.
	Quiet = 5 * time.Second
	// ttl is how long, in seconds, a push service keeps a notification for a browser that's offline;
	// after a day the owner finds the reply in the review.
	ttl = 24 * 60 * 60
	// quoteStart is how many characters of a thread's quote its notification's title shows.
	quoteStart = 40
)

// Reviews is where the agent's activity comes from, and which reviews a connection shows.
type Reviews interface {
	Shown(handle string) bool
	OnShown(fn func(handle string))
	OnActivity(fn func(reviews.Activity))
}

// Relay signs and sends the notifications, and says which subscriptions are gone.
type Relay interface {
	Push(p *relayv1.Push) error
	OnPushGone(f func(endpoint string))
}

// Notifier sends the notifications of the agent's activity through the relay.
type Notifier struct {
	reviews  Reviews
	relay    Relay
	st       func() *store.Store
	instance func() string

	// sending counts the notifications being sent, which Stop waits for.
	sending sync.WaitGroup

	mu      sync.Mutex
	stopped bool
	pending map[subject]*pending
}

// subject is what a notification is about: a review's thread, its doc for thread 0, or the threads the
// agent opened on it when opened is set, which come as one.
type subject struct {
	handle string
	thread int64
	opened bool
}

// pending is a notification waiting for the agent to be quiet: text is the agent's latest reply, or the
// first comment of the first thread it opened, and threads are the threads it opened.
type pending struct {
	timer   *time.Timer
	text    string
	threads []int64
}

// NewNotifier returns a notifier of the activity rv reports, which it sends through rl to the
// subscriptions in st, a store read when called, as from the instance whose id instance returns. It
// drops the subscriptions rl says are gone, so it is called before the relay client starts.
func NewNotifier(rv Reviews, rl Relay, st func() *store.Store, instance func() string) *Notifier {
	n := &Notifier{reviews: rv, relay: rl, st: st, instance: instance, pending: map[subject]*pending{}}
	rv.OnActivity(n.activity)
	rv.OnShown(n.shown)
	rl.OnPushGone(n.gone)
	return n
}

// Stop drops the pending notifications, and waits within ctx for those being sent.
func (n *Notifier) Stop(ctx context.Context) error {
	n.mu.Lock()
	n.stopped = true
	for k, p := range n.pending {
		p.timer.Stop()
		delete(n.pending, k)
	}
	n.mu.Unlock()
	sent := make(chan struct{})
	go func() {
		n.sending.Wait()
		close(sent)
	}()
	select {
	case <-sent:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("notifications still being sent: %w", ctx.Err())
	}
}

// activity starts or restarts a's notification, unless a connection shows the review. Checking under
// n.mu, which shown takes, means a review that becomes shown after the check drops what it starts.
func (n *Notifier) activity(a reviews.Activity) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.stopped || n.reviews.Shown(a.Handle) {
		return
	}
	k := subject{handle: a.Handle, thread: a.Thread}
	if a.Opened {
		k = subject{handle: a.Handle, opened: true}
	}
	p := &pending{text: a.Text}
	if old := n.pending[k]; old != nil {
		old.timer.Stop()
		if a.Opened {
			p.text, p.threads = old.text, old.threads
		}
	}
	if a.Opened {
		p.threads = append(p.threads, a.Thread)
	}
	p.timer = time.AfterFunc(Quiet, func() { n.due(k, p) })
	n.pending[k] = p
}

// shown drops the review's pending notifications: the owner sees it now.
func (n *Notifier) shown(handle string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	for k, p := range n.pending {
		if k.handle == handle {
			p.timer.Stop()
			delete(n.pending, k)
		}
	}
}

// due sends p, unless newer activity replaced it or it was dropped: stopping its timer doesn't stop a
// call already waiting for n.mu.
func (n *Notifier) due(k subject, p *pending) {
	n.mu.Lock()
	if n.pending[k] != p {
		n.mu.Unlock()
		return
	}
	delete(n.pending, k)
	n.sending.Add(1)
	n.mu.Unlock()
	defer n.sending.Done()
	if err := n.send(context.Background(), k, p); err != nil {
		slog.Warn("notification not sent", "err", err)
	}
}

// send sends p, the notification about k, to every subscription. One the relay can't take now is
// dropped, not kept for later. A thread the agent opened alone is notified as a reply in it would be, so
// a reply after it replaces it; several are one notification that opens the first.
func (n *Notifier) send(ctx context.Context, k subject, p *pending) error {
	text := p.text
	if k.opened {
		k.thread = p.threads[0]
	}
	st := n.st()
	r, err := st.Review(ctx, k.handle)
	if errors.Is(err, store.ErrNotFound) {
		// Deleted since: there's nothing to open.
		return nil
	}
	if err != nil {
		return err
	}
	name := filepath.Base(r.DocPath)
	note := notification{
		Instance: n.instance(),
		Review:   k.handle,
		Title:    name,
		Body:     name + " was updated",
		Tag:      k.handle + "/doc",
	}
	if k.thread != 0 {
		th, err := st.Thread(ctx, k.handle, k.thread)
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		note.Thread = strconv.FormatInt(k.thread, 10)
		note.Title = name + ` · "` + start(th.Anchor.Quote) + `"`
		note.Body = text
		note.Agent = r.AgentName
		note.Tag = k.handle + "/" + note.Thread
		if len(p.threads) > 1 {
			note.Title = name
			note.Body = fmt.Sprintf("opened %d threads", len(p.threads))
			note.Tag = k.handle + "/opened"
		}
	}
	payload, err := note.encode()
	if err != nil {
		return err
	}
	instance, err := st.InstanceKey(ctx)
	if err != nil {
		return err
	}
	topic, err := pushTopic(instance, note.Tag)
	if err != nil {
		return err
	}
	subs, err := st.PushSubscriptions(ctx)
	if err != nil {
		return err
	}
	for _, sub := range subs {
		body, err := Encrypt(sub.P256DH, sub.Auth, payload)
		if err != nil {
			return err
		}
		err = n.relay.Push(&relayv1.Push{
			Endpoint: sub.Endpoint,
			Payload:  body,
			Topic:    topic,
			Ttl:      ttl,
			Urgency:  relayv1.Push_URGENCY_NORMAL,
		})
		if errors.Is(err, relay.ErrNoPush) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// gone drops the subscriptions at endpoint, which the push service no longer has.
func (n *Notifier) gone(endpoint string) {
	if _, err := n.st().RemovePushEndpoint(context.Background(), endpoint); err != nil {
		slog.Error("dropping a gone push subscription", "err", err)
	}
}

// start is the start of a thread's quote, on one line.
func start(quote string) string {
	r := []rune(strings.Join(strings.Fields(quote), " "))
	if len(r) <= quoteStart {
		return string(r)
	}
	return string(r[:quoteStart]) + "…"
}

// pushTopic is what the push service and the relay see of tag, so a newer notification replaces an older
// one the push service still holds: a hash in the 32 base64url characters a topic takes, keyed with a
// secret of the instance's, since the relay sees review handles in the links it serves.
func pushTopic(instance *ecdh.PrivateKey, tag string) (string, error) {
	key, err := hkdf.Key(sha256.New, instance.Bytes(), nil, "S.H.I.T. push topic", 32)
	if err != nil {
		return "", err
	}
	m := hmac.New(sha256.New, key)
	m.Write([]byte(tag))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil)[:24]), nil
}

// notification is what the service worker reads to show a notification and open it. Comment text is
// the agent's and untrusted, so it is plain text, which the worker shows as text.
type notification struct {
	Instance string `json:"instance"`
	Review   string `json:"review"`
	// Thread is the thread's id, empty for the doc.
	Thread string `json:"thread,omitempty"`
	Title  string `json:"title"`
	Body   string `json:"body"`
	// Agent is the agent's name the worker shows the thread's body under, empty when it has none.
	Agent string `json:"agent,omitempty"`
	// Tag has a newer notification about the same thread or doc replace this one.
	Tag string `json:"tag"`
}

// encode is n as JSON, with its body cut to fit a push message when it doesn't. The rest is short: ids,
// a file's name and the start of a quote.
func (n notification) encode() ([]byte, error) {
	b, err := n.json()
	if err != nil || len(b) <= MaxPayload {
		return b, err
	}
	body := []rune(n.Body)
	// The most runes of the body that fit, found by bisection: JSON escapes some runes, and UTF-8 takes
	// up to 4 bytes for one.
	var cutErr error
	keep := sort.Search(len(body), func(i int) bool {
		n.Body = string(body[:i]) + "…"
		b, err := n.json()
		if err != nil {
			cutErr = err
		}
		return err != nil || len(b) > MaxPayload
	}) - 1
	if cutErr != nil {
		return nil, cutErr
	}
	if keep < 0 {
		return nil, fmt.Errorf("notification over Web Push's %d bytes even without its body", MaxPayload)
	}
	n.Body = string(body[:keep]) + "…"
	return n.json()
}

func (n notification) json() ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	// The worker shows text, never HTML, so escaping <, > and & would only waste room.
	e.SetEscapeHTML(false)
	if err := e.Encode(n); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}
