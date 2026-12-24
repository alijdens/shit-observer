package relay_test

import (
	"bytes"
	"encoding/base64"
	"io"
	"testing"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
)

func (i instance) decline(token string, answer []byte) {
	i.t.Helper()
	i.send(&relayv1.InstanceMessage{Message: &relayv1.InstanceMessage_Decline{Decline: &relayv1.Decline{Token: token, Answer: answer}}})
}

// A browser its instance declines gets the instance's answer and a normal close, or a protocol error
// without an answer, and is dropped a second after the close even if it never answers it, whether or not
// the relay takes notifications.
func TestDeclinedBrowserGetsTheAnswerThenItsClose(t *testing.T) {
	pushKey, err := relay.NewPushKey()
	if err != nil {
		t.Fatal(err)
	}
	relays := map[string]relay.Options{
		"no push key": {BehindCloudflare: true},
		"a push key":  {BehindCloudflare: true, PushKey: pushKey, AppOrigin: appOrigin},
	}
	cases := []struct {
		name   string
		answer []byte
		// passed says the browser gets the answer before its close.
		passed bool
		code   websocket.StatusCode
	}{
		{"an answer", randomBytes(4 << 10), true, websocket.StatusNormalClosure},
		{"no answer", nil, false, status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)},
		{"an answer over 4 KiB", randomBytes(4<<10 + 1), false, status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)},
	}
	for name, o := range relays {
		for _, tc := range cases {
			t.Run(name+"/"+tc.name, func(t *testing.T) {
				inBubbleWith(t, o, func(t *testing.T, _ *relay.Relay, origin string) {
					key := newKey(t)
					i := register(t, origin, key)
					c, r := rawFrom(t, origin, "/i/"+instanceID(key)+"/channel", "192.0.2.1")
					sendFrame(t, c, 2, hello)
					i.decline(i.incoming().GetToken(), tc.answer)

					if tc.passed {
						b0, p := readFrame(t, r)
						if b0 != 0x82 || !bytes.Equal(p, tc.answer) {
							t.Errorf("the browser got a frame starting %#x of %d bytes, want the answer as one binary message", b0, len(p))
						}
					}
					if code := readCloseFrame(t, r); code != tc.code {
						t.Errorf("closed with %v, want %v", code, tc.code)
					}
					written := time.Now()
					if _, err := r.ReadByte(); err != io.EOF {
						t.Errorf("read %v after the close, want the end of the connection", err)
					}
					if d := time.Since(written); d > time.Second {
						t.Errorf("dropped %v after the close, want at most 1s", d)
					}
				})
			})
		}
	}
}

// A Decline for a token the relay doesn't hold, never issued or already dialled back for, changes
// nothing: the control connection stays, and the next Decline is handed on.
func TestDeclineOfATokenTheRelayDoesntHoldIsIgnored(t *testing.T) {
	origin := serve(t, relay.New(relay.Options{}))
	key := newKey(t)
	i := register(t, origin, key)
	path := "/i/" + instanceID(key) + "/channel"

	b := open(t, origin, path)
	in := i.incoming()
	i.decline(base64.RawURLEncoding.EncodeToString(randomBytes(32)), []byte("unknown"))
	d := dialBack(t, origin, in.GetToken())
	if got := receive(t, d); !bytes.Equal(got, hello) {
		t.Fatalf("the dial-back's first message is %q, want %q", got, hello)
	}
	i.decline(in.GetToken(), []byte("used"))

	// The control connection reads in order, so this Decline is handed on only after the two above.
	next := open(t, origin, path)
	i.decline(i.incoming().GetToken(), []byte("declined"))
	if got := receive(t, next); string(got) != "declined" {
		t.Errorf("the next browser got %q, want the instance's answer", got)
	}
	if code := closeCode(t, next); code != websocket.StatusNormalClosure {
		t.Errorf("the next browser closed with %v, want a normal close", code)
	}

	send(t, d, []byte("still spliced"))
	if got := receive(t, b); string(got) != "still spliced" {
		t.Errorf("the dialled-back browser got %q, want the instance's message", got)
	}
}
