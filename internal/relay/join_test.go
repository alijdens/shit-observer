package relay_test

import (
	"context"
	"crypto/ecdh"
	"errors"
	"net/http"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// joining is an instance at a relay whose browsers join it from one address, which its owner's browsers
// share.
type joining struct {
	t      *testing.T
	origin string
	key    *ecdh.PrivateKey
	id     string
	i      instance
}

const (
	sharedIP   = "192.0.2.1"
	instanceIP = "198.51.100.1"
)

func newJoining(t *testing.T, origin string) joining {
	t.Helper()
	key := newKey(t)
	return joining{t, origin, key, instanceID(key), registerFrom(t, origin, key, instanceIP)}
}

// join opens a join that sends nothing yet, once the relay counted it.
func (j joining) join() *websocket.Conn {
	j.t.Helper()
	b := from(j.t, j.origin, "/i/"+j.id+"/join/channel", sharedIP)
	synctest.Wait()
	return b
}

// ask opens a join that sends its first message.
func (j joining) ask() *websocket.Conn {
	j.t.Helper()
	b := j.join()
	send(j.t, b, hello)
	return b
}

// Whoever holds a share link can use up every limit of joins, and the owner's browsers and pairing, from
// the same address too, still get through: the other limits have room for just one of each.
func TestJoinsUseUpOnlyTheirOwnLimits(t *testing.T) {
	cases := map[string]struct {
		limits relay.Limits
		// fill goes over the limit, and returns the connections the relay closes for it.
		fill func(j joining) []*websocket.Conn
		hit  relay.Limit
	}{
		"new a minute from an address": {
			relay.Limits{JoinsPerIP: 2},
			func(j joining) []*websocket.Conn {
				j.join()
				j.join()
				over := []*websocket.Conn{j.join(), j.join()}
				if got := statusFrom(j.t, j.origin, "/i/"+j.id+"/join/channel", sharedIP); got != http.StatusTooManyRequests {
					j.t.Errorf("a flood of joins answered %d, want 429", got)
				}
				return over
			},
			relay.LimitJoinsPerIP,
		},
		"open from an address": {
			relay.Limits{OpenJoinsPerIP: 1},
			func(j joining) []*websocket.Conn {
				j.join()
				return []*websocket.Conn{j.join()}
			},
			relay.LimitOpenJoinsPerIP,
		},
		"bytes a day of an address": {
			relay.Limits{JoinBytesPerIP: int64(len(hello))},
			func(j joining) []*websocket.Conn {
				j.ask()
				j.i.accept(j.origin)
				return []*websocket.Conn{j.join()}
			},
			relay.LimitJoinBytesPerIP,
		},
		"open to an instance": {
			relay.Limits{JoinsPerInstance: 1},
			func(j joining) []*websocket.Conn {
				j.ask()
				j.i.accept(j.origin)
				b := j.ask()
				return []*websocket.Conn{b, dialBack(j.t, j.origin, j.i.incoming().GetToken())}
			},
			relay.LimitJoinsPerInstance,
		},
		"waiting for an instance": {
			relay.Limits{WaitingJoinsPerInstance: 1},
			func(j joining) []*websocket.Conn {
				j.ask()
				j.i.incoming()
				return []*websocket.Conn{j.ask()}
			},
			relay.LimitWaitingJoinsPerInstance,
		},
		"bytes of a splice": {
			relay.Limits{JoinBytes: 20},
			func(j joining) []*websocket.Conn {
				b := j.ask()
				d := j.i.accept(j.origin)
				send(j.t, d, make([]byte, 15))
				receive(j.t, b)
				send(j.t, b, make([]byte, 1))
				return []*websocket.Conn{b, d}
			},
			relay.LimitJoinBytes,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			l := tc.limits
			l.ConnectionsPerIP, l.NewConnectionsPerIP, l.PairingsPerIP = 2, 2, 1
			l.BrowsersPerInstance, l.WaitingPerInstance, l.PairingsPerInstance = 1, 1, 1
			l.PairingBytes, l.BytesPerInstance, l.BytesPerIP = 10, 5, 15
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: l, BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
				j := newJoining(t, origin)
				wantLimited(t, o, tc.hit, tc.fill(j)...)
				if got := relay.Charged(r, j.id); got != 0 {
					t.Errorf("the instance was charged %d bytes for joins, want none", got)
				}
				for _, ip := range []string{sharedIP, instanceIP} {
					if got := relay.ChargedIP(r, ip); got != 0 {
						t.Errorf("%s was charged %d bytes for joins among its other connections', want none", ip, got)
					}
				}

				b, d := splicedFrom(t, origin, j.i, j.key, sharedIP)
				send(t, d, make([]byte, 5))
				receive(t, b)
				p := from(t, origin, "/i/"+j.id+"/pair/channel", sharedIP)
				send(t, p, hello)
				j.i.accept(origin)
				if got := o.limits(); slices.ContainsFunc(got, func(l relay.Limit) bool { return l != tc.hit }) {
					t.Errorf("limits hit %v, want only %v", got, tc.hit)
				}
			})
		})
	}
}

// What joins hold or spent outlasts the sweep of the counters gone quiet, which would let more through.
func TestSweepKeepsWhatJoinsCount(t *testing.T) {
	cases := map[string]struct {
		limits relay.Limits
		// fill reaches the limit, and over goes over it.
		fill, over func(j joining) *websocket.Conn
		hit        relay.Limit
	}{
		"waiting": {
			relay.Limits{WaitingJoinsPerInstance: 1},
			func(j joining) *websocket.Conn { b := j.ask(); j.i.incoming(); return b },
			joining.ask,
			relay.LimitWaitingJoinsPerInstance,
		},
		"open to an instance": {
			relay.Limits{JoinsPerInstance: 1},
			func(j joining) *websocket.Conn {
				b := j.ask()
				d := j.i.accept(j.origin)
				// Reading answers the relay's pings, so the splice stays.
				go readClose(context.Background(), b)
				go readClose(context.Background(), d)
				return b
			},
			func(j joining) *websocket.Conn {
				// The first registration is being read, and splices outlive a replaced one.
				i := registerFrom(j.t, j.origin, j.key, instanceIP)
				b := j.ask()
				dialBack(j.t, j.origin, i.incoming().GetToken())
				return b
			},
			relay.LimitJoinsPerInstance,
		},
		"an address's bytes": {
			relay.Limits{JoinBytesPerIP: int64(len(hello))},
			func(j joining) *websocket.Conn {
				b := j.ask()
				j.i.decline(j.i.incoming().GetToken(), nil)
				wantClosed(j.t, b, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)
				return b
			},
			joining.join,
			relay.LimitJoinBytesPerIP,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: tc.limits, BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
				// The wait outlasts the sweep's interval.
				relay.SetTokenLife(r, 5*time.Minute)
				j := newJoining(t, origin)
				tc.fill(j)
				// Reading answers the relay's pings, so the instance stays registered.
				go readClose(context.Background(), j.i.c)

				time.Sleep(time.Minute + time.Second)
				from(t, origin, "/relay/register", "203.0.113.1").CloseNow()

				wantLimited(t, o, tc.hit, tc.over(j))
			})
		})
	}
}

// An instance from before joins ignores their kind: the browser is closed once the token expires, and the
// relay holds nothing of it after.
func TestJoinAnInstanceIgnoresLeavesNothingHeld(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{WaitingJoinsPerInstance: 1}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		j := newJoining(t, origin)
		asked := time.Now()
		b := j.ask()
		token := j.i.incoming().GetToken()
		if code := readClose(pastIdle(t), b); code != status(relayv1.CloseCode_CLOSE_CODE_OFFLINE) {
			t.Errorf("closed with %v, want offline", code)
		}
		if d := time.Since(asked); d != 10*time.Second {
			t.Errorf("closed after %v, want the token's 10s", d)
		}
		synctest.Wait()
		o.mu.Lock()
		if got := o.sockets[len(o.sockets)-1]; got != 1 {
			t.Errorf("%d sockets held, want the registration's alone", got)
		}
		o.mu.Unlock()
		if got := statusFrom(t, origin, "/relay/accept/"+token, instanceIP); got != http.StatusGone {
			t.Errorf("the expired token answered %d, want 410", got)
		}
		// Its wait is over too: the instance hears of the next one.
		j.ask()
		if got := j.i.incoming().GetKind(); got != relayv1.Incoming_KIND_JOIN {
			t.Errorf("kind %v, want a join", got)
		}
	})
}

func TestRegisteredInstanceHearsTheRelayCarriesJoins(t *testing.T) {
	i := dial(t, relaytest.Start(t).URL)
	i.sendProof(i.prove(newKey(t), i.challenge()))
	if !i.receive().GetRegistered().GetJoins() {
		t.Error("the relay doesn't say it carries joins")
	}
}

// The client asks about a join by its first message before it dials back, and hands a refused one's
// browser the answer, if any.
func TestClientDialsBackOnlyForAJoinItTakes(t *testing.T) {
	refused := errors.New("refused")
	check := func(_ context.Context, first []byte) ([]byte, error) {
		switch string(first) {
		case "live":
			return nil, nil
		case "busy":
			return []byte("try later"), refused
		}
		return nil, refused
	}
	r := relaytest.Start(t)
	key := newKey(t)
	rc := started(t, newCheckingClient(t, r.URL, relaytest.DeclineJoins, check), key)
	rc.waitFor(t, "connected", connected)
	lookup(t, r, key)
	path := "/i/" + instanceID(key) + "/join/channel"

	for _, tc := range []struct {
		first, answer string
		code          websocket.StatusCode
	}{
		{"busy", "try later", websocket.StatusNormalClosure},
		{"unknown", "", status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)},
	} {
		t.Run(tc.first, func(t *testing.T) {
			b := connect(t, r.URL, path)
			send(t, b, []byte(tc.first))
			if tc.answer != "" {
				if got := receive(t, b); string(got) != tc.answer {
					t.Errorf("the browser got %q, want %q", got, tc.answer)
				}
			}
			if code := closeCode(t, b); code != tc.code {
				t.Errorf("closed with %v, want %v", code, tc.code)
			}
			select {
			case <-rc.served:
				t.Error("the client dialled back for a join it refuses")
			default:
			}
		})
	}

	t.Run("live", func(t *testing.T) {
		b := connect(t, r.URL, path)
		send(t, b, []byte("live"))
		d := rc.dialedBack(t)
		if d.kind != relay.KindJoin {
			t.Errorf("served kind %v, want a join", d.kind)
		}
		if got := receive(t, d.c); string(got) != "live" {
			t.Errorf("the dial-back's first message is %q, want the browser's", got)
		}
	})
}
