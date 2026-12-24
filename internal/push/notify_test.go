package push

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// fakeReviews reports the activity and the visibility a test sets.
type fakeReviews struct {
	mu         sync.Mutex
	shownNow   map[string]bool
	onShown    []func(string)
	onActivity []func(reviews.Activity)
}

func (r *fakeReviews) Shown(handle string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.shownNow[handle]
}

func (r *fakeReviews) OnShown(fn func(string)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.onShown = append(r.onShown, fn)
}

func (r *fakeReviews) OnActivity(fn func(reviews.Activity)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.onActivity = append(r.onActivity, fn)
}

// show has a connection show the review or not, and reports it becoming shown, as the reviews service
// does: after the change, outside its lock.
func (r *fakeReviews) show(handle string, shown bool) {
	r.mu.Lock()
	was := r.shownNow[handle]
	r.shownNow[handle] = shown
	fns := r.onShown
	r.mu.Unlock()
	if shown && !was {
		for _, fn := range fns {
			fn(handle)
		}
	}
}

func (r *fakeReviews) act(a reviews.Activity) {
	r.mu.Lock()
	fns := r.onActivity
	r.mu.Unlock()
	for _, fn := range fns {
		fn(a)
	}
}

// fakeRelay keeps the notifications it is handed, or refuses them with err.
type fakeRelay struct {
	mu     sync.Mutex
	err    error
	pushes []*relayv1.Push
	gone   func(string)
}

func (r *fakeRelay) Push(p *relayv1.Push) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return r.err
	}
	r.pushes = append(r.pushes, p)
	return nil
}

func (r *fakeRelay) OnPushGone(f func(string)) { r.gone = f }

func (r *fakeRelay) refuse(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.err = err
}

// taken returns the notifications handed over since the last call.
func (r *fakeRelay) taken() []*relayv1.Push {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.pushes
	r.pushes = nil
	return p
}

// browser is a paired browser's push subscription, with the keys to read what it gets.
type browser struct {
	endpoint string
	key      *ecdh.PrivateKey
	auth     []byte
}

type notifyFixture struct {
	st       *store.Store
	reviews  *fakeReviews
	relay    *fakeRelay
	browsers map[string]browser
	// review is plan.md's review, whose threads are threadA and threadB.
	review           string
	threadA, threadB int64
}

const instanceID = "instance-1"

// inBubble runs f in a synctest bubble, where time is fake and passes only while every goroutine in it
// waits, with a notifier of a review that two browsers subscribed to notifications of.
func inBubble(t *testing.T, f func(t *testing.T, fx *notifyFixture)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { st.Close() })
		fx := &notifyFixture{
			st:       st,
			reviews:  &fakeReviews{shownNow: map[string]bool{}},
			relay:    &fakeRelay{},
			browsers: map[string]browser{},
		}
		for _, name := range []string{"phone", "laptop"} {
			fx.subscribe(t, name)
		}
		fx.review = fx.share(t, "docs/plan.md")
		fx.threadA = fx.thread(t, fx.review, "Keep the retry budget per key, not per user, so one noisy client can't starve the rest.")
		fx.threadB = fx.thread(t, fx.review, "Redis")
		n := NewNotifier(fx.reviews, fx.relay, func() *store.Store { return st }, func() string { return instanceID })
		t.Cleanup(func() { n.Stop(ctx) })
		f(t, fx)
	})
}

func (fx *notifyFixture) subscribe(t *testing.T, name string) {
	t.Helper()
	ctx := context.Background()
	static, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b, err := fx.st.PairBrowser(ctx, static.PublicKey().Bytes(), name)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sub := browser{endpoint: "https://fcm.googleapis.com/fcm/send/" + name, key: key, auth: make([]byte, 16)}
	rand.Read(sub.auth)
	err = fx.st.SetPushSubscription(ctx, store.PushSubscription{Browser: b.ID, Endpoint: sub.endpoint, P256DH: key.PublicKey().Bytes(), Auth: sub.auth})
	if err != nil {
		t.Fatal(err)
	}
	fx.browsers[sub.endpoint] = sub
}

func (fx *notifyFixture) share(t *testing.T, doc string) string {
	t.Helper()
	ctx := context.Background()
	r, err := fx.st.CreateReview(ctx, store.NewReview{RootDir: "/work", DocPath: doc, AgentConnection: "conn-1", AgentName: "Claude"})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := fx.st.RecordDocVersion(ctx, r.Handle, store.SharedDoc, []byte("# Plan\n"), store.FileAuthor); err != nil {
		t.Fatal(err)
	}
	return r.Handle
}

func (fx *notifyFixture) thread(t *testing.T, handle, quote string) int64 {
	t.Helper()
	th, err := fx.st.CreateThread(context.Background(), handle, store.SharedDoc, store.Anchor{Version: 1, Start: 0, End: 1, Quote: quote}, store.Owner, "Why?")
	if err != nil {
		t.Fatal(err)
	}
	return th.ID
}

// after lets d of fake time pass, and waits for what it set off.
func after(d time.Duration) {
	time.Sleep(d)
	synctest.Wait()
}

// received is a notification as a browser reads it.
type received struct {
	endpoint string
	push     *relayv1.Push
	note     map[string]string
}

// sent returns the notifications the relay was handed since the last call, read by their browsers.
func (fx *notifyFixture) sent(t *testing.T) []received {
	t.Helper()
	var out []received
	for _, p := range fx.relay.taken() {
		b, ok := fx.browsers[p.GetEndpoint()]
		if !ok {
			t.Fatalf("a notification to %s, which no browser subscribed with", p.GetEndpoint())
		}
		r := received{endpoint: p.GetEndpoint(), push: p}
		if err := json.Unmarshal(decrypt(t, b.key, b.auth, p.GetPayload()), &r.note); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

// wantSent checks that one notification per browser was sent since the last check for each of want,
// in any order.
func (fx *notifyFixture) wantSent(t *testing.T, what string, want ...map[string]string) {
	t.Helper()
	got := fx.sent(t)
	if len(got) != len(want)*len(fx.browsers) {
		t.Fatalf("%s: %d notifications, want %d: %d to each of %d browsers", what, len(got), len(want)*len(fx.browsers), len(want), len(fx.browsers))
	}
	instance, err := fx.st.InstanceKey(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range want {
		topic := keyedTopic(t, instance, w["tag"])
		to := map[string]bool{}
		for _, r := range got {
			if r.note["tag"] != w["tag"] {
				continue
			}
			to[r.endpoint] = true
			if len(r.note) != len(w) {
				t.Errorf("%s: %v, want %v", what, r.note, w)
			}
			for k, v := range w {
				if r.note[k] != v {
					t.Errorf("%s: %s is %q, want %q", what, k, r.note[k], v)
				}
			}
			if p := r.push; p.GetTopic() != topic || p.GetTtl() != 24*60*60 || p.GetUrgency() != relayv1.Push_URGENCY_NORMAL {
				t.Errorf("%s: topic %q, ttl %d, urgency %v; want %q, a day, normal", what, p.GetTopic(), p.GetTtl(), p.GetUrgency(), topic)
			}
		}
		if len(to) != len(fx.browsers) {
			t.Errorf("%s: %s went to %v, want every browser", what, w["tag"], to)
		}
	}
}

func (fx *notifyFixture) wantNone(t *testing.T, what string) {
	t.Helper()
	if got := fx.sent(t); len(got) != 0 {
		t.Errorf("%s: %d notifications, want none", what, len(got))
	}
}

func (fx *notifyFixture) reply(thread int64, text string) {
	fx.reviews.act(reviews.Activity{Handle: fx.review, Thread: thread, Text: text})
}

// threadNote is a thread's notification, whose body the worker shows under the agent's name; a doc's
// has none.
func (fx *notifyFixture) threadNote(thread int64, title, body string) map[string]string {
	id := strconv.FormatInt(thread, 10)
	return map[string]string{"instance": instanceID, "review": fx.review, "thread": id, "title": title, "body": body, "agent": "Claude", "tag": fx.review + "/" + id}
}

// The quote's first 40 characters.
const quoteA = `plan.md · "Keep the retry budget per key, not per u…"`

func TestABurstOfRepliesIsOneNotification(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		fx.reply(fx.threadA, "Looking.")
		after(time.Second)
		fx.reply(fx.threadA, "Almost.")
		after(time.Second)
		fx.reply(fx.threadA, "Done, the budget is per key now.")
		after(Quiet - time.Nanosecond)
		fx.wantNone(t, "before the agent has been quiet long enough")
		after(time.Nanosecond)
		fx.wantSent(t, "once quiet", fx.threadNote(fx.threadA, quoteA, "Done, the budget is per key now."))
		after(time.Hour)
		fx.wantNone(t, "later")

		// A reply after it was sent is a new one, which replaces it.
		fx.reply(fx.threadA, "And the test.")
		after(Quiet)
		fx.wantSent(t, "the next reply", fx.threadNote(fx.threadA, quoteA, "And the test."))
	})
}

func TestEachThreadAndTheDocHaveTheirOwnNotification(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		fx.reply(fx.threadA, "Done.")
		fx.reply(fx.threadB, "Valkey instead?")
		fx.reviews.act(reviews.Activity{Handle: fx.review})
		after(Quiet)
		fx.wantSent(t, "two threads and the doc",
			fx.threadNote(fx.threadA, quoteA, "Done."),
			fx.threadNote(fx.threadB, `plan.md · "Redis"`, "Valkey instead?"),
			map[string]string{"instance": instanceID, "review": fx.review, "title": "plan.md", "body": "plan.md was updated", "tag": fx.review + "/doc"},
		)
	})
}

func TestThreadsTheAgentOpensTogetherAreOneNotification(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		open := func(thread int64, text string) {
			fx.reviews.act(reviews.Activity{Handle: fx.review, Thread: thread, Text: text, Opened: true})
		}
		open(fx.threadA, "Per user instead?")
		after(Quiet)
		fx.wantSent(t, "one thread, as a reply in it", fx.threadNote(fx.threadA, quoteA, "Per user instead?"))

		open(fx.threadA, "Per user instead?")
		after(time.Second)
		open(fx.threadB, "Valkey instead?")
		after(Quiet - time.Nanosecond)
		fx.wantNone(t, "before the agent has been quiet long enough")
		after(time.Nanosecond)
		first := strconv.FormatInt(fx.threadA, 10)
		fx.wantSent(t, "two threads", map[string]string{
			"instance": instanceID, "review": fx.review, "thread": first, "title": "plan.md", "body": "opened 2 threads", "agent": "Claude", "tag": fx.review + "/opened",
		})
	})
}

func TestNoNotificationWhileAConnectionShowsTheReview(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		fx.reviews.show(fx.review, true)
		fx.reply(fx.threadA, "Done.")
		// Hidden right after reading the reply.
		fx.reviews.show(fx.review, false)
		after(time.Hour)
		fx.wantNone(t, "a reply while shown")
	})
}

func TestShowingTheReviewDropsItsPendingNotifications(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		other := fx.share(t, "docs/other.md")
		fx.reply(fx.threadA, "Done.")
		fx.reviews.act(reviews.Activity{Handle: fx.review})
		fx.reviews.act(reviews.Activity{Handle: other})
		after(time.Second)
		fx.reviews.show(fx.review, true)
		fx.reviews.show(fx.review, false)
		after(time.Hour)
		fx.wantSent(t, "another review's",
			map[string]string{"instance": instanceID, "review": other, "title": "other.md", "body": "other.md was updated", "tag": other + "/doc"})
	})
}

func TestPushGoneDropsTheSubscription(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		gone := "https://fcm.googleapis.com/fcm/send/phone"
		fx.relay.gone(gone)
		delete(fx.browsers, gone)
		subs, err := fx.st.PushSubscriptions(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(subs) != 1 || subs[0].Endpoint == gone {
			t.Errorf("subscriptions %v, want the laptop's alone", subs)
		}
		fx.reply(fx.threadA, "Done.")
		after(Quiet)
		fx.wantSent(t, "after the phone's is gone", fx.threadNote(fx.threadA, quoteA, "Done."))
	})
}

func TestANotificationTheRelayCantTakeIsDropped(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		fx.relay.refuse(relay.ErrNoPush)
		fx.reply(fx.threadA, "Done.")
		after(Quiet)
		fx.relay.refuse(nil)
		after(time.Hour)
		fx.wantNone(t, "once the relay takes them again")
	})
}

func TestNoNotificationForADeletedReview(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		fx.reply(fx.threadA, "Done.")
		fx.reviews.act(reviews.Activity{Handle: fx.review})
		if err := fx.st.DeleteReview(context.Background(), fx.review); err != nil {
			t.Fatal(err)
		}
		after(Quiet)
		fx.wantNone(t, "a deleted review")
	})
}

func TestStopDropsPendingNotifications(t *testing.T) {
	inBubble(t, func(t *testing.T, fx *notifyFixture) {
		// The fixture's notifier sends to each browser; the stopped one sends nothing.
		n := NewNotifier(fx.reviews, fx.relay, func() *store.Store { return fx.st }, func() string { return instanceID })
		fx.reply(fx.threadA, "Done.")
		if err := n.Stop(context.Background()); err != nil {
			t.Fatal(err)
		}
		after(Quiet)
		fx.wantSent(t, "pending when it stopped", fx.threadNote(fx.threadA, quoteA, "Done."))
		fx.reply(fx.threadA, "And the test.")
		after(Quiet)
		fx.wantSent(t, "after it stopped", fx.threadNote(fx.threadA, quoteA, "And the test."))
	})
}

func TestAPayloadIsCutToFitByItsBody(t *testing.T) {
	// Quotes and control characters take more room escaped, and 🙂 four bytes.
	words := strings.Repeat(`a "quoted" 🙂 line`+"\x01\n", 500)
	n := notification{Instance: instanceID, Review: "review", Thread: "7", Title: quoteA, Body: words, Tag: "review/7"}
	b, err := n.encode()
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > MaxPayload || len(b) < MaxPayload-12 {
		t.Errorf("%d bytes, want within a few of %d", len(b), MaxPayload)
	}
	var got notification
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	cut, ok := strings.CutSuffix(got.Body, "…")
	if !ok || !strings.HasPrefix(words, cut) || !utf8.ValidString(cut) {
		t.Errorf("body %q, want the start of the words and an ellipsis", got.Body)
	}
	if got.Title != n.Title || got.Instance != n.Instance || got.Review != n.Review || got.Thread != n.Thread || got.Tag != n.Tag {
		t.Errorf("%+v, want all but the body as it was", got)
	}

	short := notification{Instance: instanceID, Review: "review", Title: "plan.md", Body: "plan.md was updated", Tag: "review/doc"}
	if b, err := short.encode(); err != nil || !strings.Contains(string(b), `"body":"plan.md was updated"`) || strings.Contains(string(b), `"thread"`) {
		t.Errorf("a short one: %s, %v; want it whole, without a thread", b, err)
	}
}

func keyedTopic(t *testing.T, instance *ecdh.PrivateKey, tag string) string {
	t.Helper()
	topic, err := pushTopic(instance, tag)
	if err != nil {
		t.Fatal(err)
	}
	return topic
}

func TestATopicIsAShortHashOfTheTagKeyedByTheInstance(t *testing.T) {
	instance, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	other, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	a, b := keyedTopic(t, instance, "review/7"), keyedTopic(t, instance, "review/8")
	if len(a) != 32 || strings.Trim(a, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != "" || strings.Contains(a, "review") {
		t.Errorf("topic %q, want 32 base64url characters", a)
	}
	if a == b || a != keyedTopic(t, instance, "review/7") {
		t.Errorf("topics %q and %q, want one per tag", a, b)
	}
	// The relay sees review handles, so a topic it could compute from the tag would name the review.
	plain := sha256.Sum256([]byte("review/7"))
	if a == base64.RawURLEncoding.EncodeToString(plain[:24]) || a == keyedTopic(t, other, "review/7") {
		t.Errorf("topic %q, want one only the instance's key gives", a)
	}
}
