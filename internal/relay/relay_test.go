package relay_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// ctx bounds each test, so a missing message or close fails it instead of hanging.
func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return c
}

func newKey(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// instance is the instance's side of a control connection.
type instance struct {
	t *testing.T
	c *websocket.Conn
}

func dial(t *testing.T, origin string) instance {
	t.Helper()
	return instance{t, dialWS(t, wsURL(origin, "/relay/register"), nil)}
}

func (i instance) receive() *relayv1.RelayMessage {
	i.t.Helper()
	_, b, err := i.c.Read(ctx(i.t))
	if err != nil {
		i.t.Fatal(err)
	}
	var m relayv1.RelayMessage
	if err := proto.Unmarshal(b, &m); err != nil {
		i.t.Fatal(err)
	}
	return &m
}

func (i instance) send(m *relayv1.InstanceMessage) {
	i.t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		i.t.Fatal(err)
	}
	if err := i.c.Write(ctx(i.t), websocket.MessageBinary, b); err != nil {
		i.t.Fatal(err)
	}
}

func (i instance) sendProof(p *relayv1.Proof) {
	i.t.Helper()
	i.send(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Proof{Proof: p}})
}

func (i instance) challenge() *relayv1.Challenge {
	i.t.Helper()
	c := i.receive().GetChallenge()
	if c == nil {
		i.t.Fatal("first message isn't a challenge")
	}
	return c
}

func (i instance) prove(key *ecdh.PrivateKey, c *relayv1.Challenge) *relayv1.Proof {
	i.t.Helper()
	p, err := relay.Prove(key, c)
	if err != nil {
		i.t.Fatal(err)
	}
	return p
}

// closed reads until the relay closes the connection, and returns its close code.
func (i instance) closed() relayv1.CloseCode {
	i.t.Helper()
	for {
		_, _, err := i.c.Read(ctx(i.t))
		if err != nil {
			return relayv1.CloseCode(websocket.CloseStatus(err))
		}
	}
}

// register registers key over a new control connection, and returns it.
func register(t *testing.T, origin string, key *ecdh.PrivateKey) instance {
	t.Helper()
	i := dial(t, origin)
	i.sendProof(i.prove(key, i.challenge()))
	r := i.receive().GetRegistered()
	if want := channel.InstanceID(key.PublicKey().Bytes()); r.GetId() != want {
		t.Fatalf("registered %q, want %q", r.GetId(), want)
	}
	return i
}

func lookup(t *testing.T, r *relaytest.Server, key *ecdh.PrivateKey) *relay.Instance {
	t.Helper()
	inst, ok := r.Lookup(channel.InstanceID(key.PublicKey().Bytes()))
	if !ok {
		t.Fatal("the instance isn't registered")
	}
	return inst
}

func TestRegisteredInstanceIsRoutedItsIncomingConnections(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	i := register(t, r.URL, key)

	want := &relayv1.Incoming{Token: "tok", Kind: relayv1.Incoming_KIND_PAIRING, ClientIp: "192.0.2.1"}
	if err := lookup(t, r, key).Send(ctx(t), want); err != nil {
		t.Fatal(err)
	}
	if got := i.receive().GetIncoming(); !proto.Equal(got, want) {
		t.Errorf("incoming %v, want %v", got, want)
	}
}

func TestRelayRefusesARegistrationThatDoesntProveTheKey(t *testing.T) {
	r := relaytest.Start(t)
	key, other := newKey(t), newKey(t)

	i := dial(t, r.URL)
	c := i.challenge()
	p := i.prove(key, c)
	p.Mac = i.prove(other, c).Mac
	i.sendProof(p)
	if got := i.receive().GetRefused().GetReason(); got != relayv1.Refused_REASON_BAD_PROOF {
		t.Errorf("refused for %v, want %v", got, relayv1.Refused_REASON_BAD_PROOF)
	}
	if code := i.closed(); code != relayv1.CloseCode_CLOSE_CODE_REFUSED {
		t.Errorf("closed with %v, want %v", code, relayv1.CloseCode_CLOSE_CODE_REFUSED)
	}
	if _, ok := r.Lookup(channel.InstanceID(key.PublicKey().Bytes())); ok {
		t.Error("the refused instance is registered")
	}
}

// The instance's control version, in the field where an instance from before the control connection had a
// number of its own sent the app's, is all registration compares.
func TestRelayRefusesAnotherControlVersionSayingWhichSideToUpdate(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)

	cases := []struct {
		version uint32
		update  string
	}{
		{relay.ControlVersion - 1, "run `shit update`"},
		{relay.ControlVersion + 1, "the relay needs updating"},
	}
	for _, tc := range cases {
		t.Run(tc.update, func(t *testing.T) {
			i := dial(t, r.URL)
			c := i.challenge()
			if c.GetControlVersion() != relay.ControlVersion {
				t.Errorf("challenge's control version %d, want %d", c.GetControlVersion(), relay.ControlVersion)
			}
			p := i.prove(key, c)
			p.ControlVersion = tc.version
			i.sendProof(p)
			refused := i.receive().GetRefused()
			if refused.GetReason() != relayv1.Refused_REASON_VERSION_MISMATCH {
				t.Errorf("refused for %v, want %v", refused.GetReason(), relayv1.Refused_REASON_VERSION_MISMATCH)
			}
			if !strings.Contains(refused.GetMessage(), tc.update) {
				t.Errorf("message %q doesn't say %q", refused.GetMessage(), tc.update)
			}
			if code := i.closed(); code != relayv1.CloseCode_CLOSE_CODE_REFUSED {
				t.Errorf("closed with %v, want %v", code, relayv1.CloseCode_CLOSE_CODE_REFUSED)
			}
			if _, ok := r.Lookup(channel.InstanceID(key.PublicKey().Bytes())); ok {
				t.Error("the refused instance is registered")
			}
		})
	}
}

func TestNewerRegistrationReplacesTheOlder(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	older := register(t, r.URL, key)
	olderInst := lookup(t, r, key)

	newer := register(t, r.URL, key)
	if code := older.closed(); code != relayv1.CloseCode_CLOSE_CODE_REPLACED {
		t.Errorf("older closed with %v, want %v", code, relayv1.CloseCode_CLOSE_CODE_REPLACED)
	}
	select {
	case <-olderInst.Done():
	default:
		t.Error("the older registration isn't done")
	}

	inst := lookup(t, r, key)
	if inst == olderInst {
		t.Fatal("the older registration still holds the id")
	}
	want := &relayv1.Incoming{Token: "tok", Kind: relayv1.Incoming_KIND_CHANNEL, ClientIp: "192.0.2.1"}
	if err := inst.Send(ctx(t), want); err != nil {
		t.Fatal(err)
	}
	if got := newer.receive().GetIncoming(); !proto.Equal(got, want) {
		t.Errorf("incoming %v, want %v", got, want)
	}
}

func TestDisconnectedInstanceIsUnregistered(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	i := register(t, r.URL, key)
	inst := lookup(t, r, key)

	i.c.Close(websocket.StatusNormalClosure, "")
	select {
	case <-inst.Done():
	case <-ctx(t).Done():
		t.Fatal("the registration didn't end")
	}
	if _, ok := r.Lookup(channel.InstanceID(key.PublicKey().Bytes())); ok {
		t.Error("the disconnected instance is still registered")
	}
}

func TestRelayClosesAControlConnectionThatBreaksTheProtocol(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)

	cases := map[string]func(i instance){
		"a proof as a text message": func(i instance) {
			b, err := proto.Marshal(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Proof{Proof: i.prove(key, i.challenge())}})
			if err != nil {
				t.Fatal(err)
			}
			if err := i.c.Write(ctx(t), websocket.MessageText, b); err != nil {
				t.Fatal(err)
			}
		},
		"not a proof": func(i instance) {
			i.challenge()
			i.send(&relayv1.InstanceMessage{})
		},
		"malformed message": func(i instance) {
			i.challenge()
			if err := i.c.Write(ctx(t), websocket.MessageBinary, []byte{0xff}); err != nil {
				t.Fatal(err)
			}
		},
		"a message once registered": func(i instance) {
			i.sendProof(i.prove(key, i.challenge()))
			i.receive()
			i.sendProof(i.prove(key, &relayv1.Challenge{EphemeralKey: key.PublicKey().Bytes()}))
		},
		"a push to a relay without a sender key": func(i instance) {
			i.sendProof(i.prove(key, i.challenge()))
			if i.receive().GetRegistered().GetPush() {
				t.Error("a relay without a sender key says it takes Push")
			}
			i.send(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Push{Push: &relayv1.Push{Endpoint: "https://fcm.googleapis.com/x", Payload: []byte("x")}}})
		},
	}
	for name, breakIt := range cases {
		t.Run(name, func(t *testing.T) {
			i := dial(t, r.URL)
			breakIt(i)
			if code := i.closed(); code != relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR {
				t.Errorf("closed with %v, want %v", code, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)
			}
		})
	}
}

// unknownMessage is a control message of a case of the oneof added after this side was built, which
// either side's message parses as no case at all.
func unknownMessage() []byte {
	b := protowire.AppendTag(nil, 99, protowire.BytesType)
	return protowire.AppendBytes(b, []byte("added since"))
}

func TestRelayIgnoresAnInstanceMessageItDoesntKnow(t *testing.T) {
	origin := serve(t, relay.New(relay.Options{}))
	key := newKey(t)
	i := register(t, origin, key)

	b := open(t, origin, "/i/"+instanceID(key)+"/channel")
	in := i.incoming()
	if err := i.c.Write(ctx(t), websocket.MessageBinary, unknownMessage()); err != nil {
		t.Fatal(err)
	}
	i.decline(in.GetToken(), []byte("declined"))
	if got := receive(t, b); string(got) != "declined" {
		t.Errorf("the browser got %q, want the Decline after the unknown message handed on", got)
	}
}

func TestRelayClosesAnInstanceThatDoesntProveInTime(t *testing.T) {
	r := relay.New(relay.Options{})
	relay.SetRegisterTimeout(r, time.Millisecond)

	i := dial(t, serve(t, r))
	if code := i.closed(); code != relayv1.CloseCode_CLOSE_CODE_IDLE {
		t.Errorf("closed with %v, want %v", code, relayv1.CloseCode_CLOSE_CODE_IDLE)
	}
}
