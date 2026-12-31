package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// peer is a browser's connection, which keeps everything it is sent.
type peer struct {
	*channel.Session
	ws *websocket.Conn

	mu  sync.Mutex
	got []proto.Message
	raw bytes.Buffer
	// news is closed, and replaced, whenever the peer is sent something or its connection ends, which sets err.
	news chan struct{}
	err  error
}

// dial opens a socket to the instance's endpoint at path. With ip it comes from there, to a relay behind Cloudflare.
func (d *sharingDaemon) dial(t *testing.T, path, ip string) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	h := http.Header{}
	if ip != "" {
		h.Set("CF-Connecting-IP", ip)
	}
	ws, _, err := websocket.Dial(ctx, wsURL(d.relay, "/i/"+d.owner.id+path), &websocket.DialOptions{HTTPHeader: h})
	if err != nil {
		return nil, err
	}
	// An image comes in one message.
	ws.SetReadLimit(16 << 20)
	t.Cleanup(func() { ws.CloseNow() })
	return ws, nil
}

func (d *sharingDaemon) connect(t *testing.T, b channeltest.Browser) (*peer, error) {
	return d.connectFrom(t, b, "")
}

func (d *sharingDaemon) connectFrom(t *testing.T, b channeltest.Browser, ip string) (*peer, error) {
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	ws, err := d.dial(t, "/channel", ip)
	if err != nil {
		return nil, err
	}
	s, err := channel.Initiate(ctx, connections.WebSocketTransport(ws), b.ECDH, d.owner.key)
	if err != nil {
		return nil, err
	}
	p := &peer{Session: s, ws: ws, news: make(chan struct{})}
	go p.listen(t.Context())
	return p, nil
}

// enter is connect for a browser the instance has to let in.
func (d *sharingDaemon) enter(t *testing.T, b channeltest.Browser) *peer {
	t.Helper()
	p, err := d.connect(t, b)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func (p *peer) listen(ctx context.Context) {
	for {
		a, err := p.Receive(ctx)
		var m proto.Message
		if err == nil {
			m, err = a.UnmarshalNew()
		}
		p.mu.Lock()
		if err != nil {
			p.err = err
			p.raw.WriteString(err.Error())
		} else {
			p.got = append(p.got, m)
			p.raw.Write(a.GetValue())
		}
		close(p.news)
		p.news = make(chan struct{})
		p.mu.Unlock()
		if err != nil {
			return
		}
	}
}

// sent is all the peer was sent so far.
func (p *peer) sent() []proto.Message {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.got[:len(p.got):len(p.got)]
}

// forget drops what the peer was sent, which its images fill the memory with.
func (p *peer) forget() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.got = nil
	p.raw.Reset()
}

// until waits until one of the messages the peer was sent is one that is is true of, and fails once the connection
// ends without it.
func (p *peer) until(ctx context.Context, is func(proto.Message) bool) error {
	for seen := 0; ; {
		p.mu.Lock()
		got, news, err := p.got[seen:], p.news, p.err
		p.mu.Unlock()
		for _, m := range got {
			if is(m) {
				return nil
			}
		}
		seen += len(got)
		if err != nil {
			return err
		}
		select {
		case <-news:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// ended waits until the peer's connection does.
func (p *peer) ended(t *testing.T, after string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	if p.until(ctx, func(proto.Message) bool { return false }); ctx.Err() != nil {
		t.Errorf("after %s, the connection is open still", after)
	}
}

// hears waits until the peer is sent an event whose payload is is true of.
func hears[E proto.Message](t *testing.T, p *peer, what string, is func(E) bool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	err := p.until(ctx, func(m proto.Message) bool {
		ev, ok := m.(*appv1.Event)
		if !ok || ev.GetPayload() == nil {
			return false
		}
		payload, err := ev.GetPayload().UnmarshalNew()
		if err != nil {
			return false
		}
		e, ok := payload.(E)
		return ok && is(e)
	})
	if err != nil {
		t.Fatalf("waiting for %s: %v", what, err)
	}
}

func isCommand(m protoreflect.MethodDescriptor) bool {
	return m.Options().(*descriptorpb.MethodOptions).GetIdempotencyLevel() != descriptorpb.MethodOptions_NO_SIDE_EFFECTS
}

// methods are all the methods the protos declare, by name.
func methods() map[string]protoreflect.MethodDescriptor {
	out := map[string]protoreflect.MethodDescriptor{}
	services := appv1.File_shit_app_v1_api_proto.Services()
	for i := range services.Len() {
		for j := range services.Get(i).Methods().Len() {
			m := services.Get(i).Methods().Get(j)
			out[string(m.Name())] = m
		}
	}
	return out
}

// post sends a request, as a delivery when method is a command, and returns its id.
func (p *peer) post(ctx context.Context, method string, params proto.Message) (string, error) {
	a, err := anypb.New(params)
	if err != nil {
		return "", err
	}
	var m proto.Message = &appv1.Request{Id: rand.Text(), Method: method, Params: a}
	id := m.(*appv1.Request).GetId()
	if isCommand(methods()[method]) {
		req, err := anypb.New(m)
		if err != nil {
			return "", err
		}
		m = &channelv1.Delivery{Id: id, Message: req}
	}
	return id, p.Send(ctx, m)
}

// answer waits for the answer to the request with id.
func (p *peer) answer(ctx context.Context, id string) (*appv1.Response, error) {
	var res *appv1.Response
	err := p.until(ctx, func(m proto.Message) bool {
		switch m := m.(type) {
		case *appv1.Response:
			if m.GetId() == id {
				res = m
			}
		case *channelv1.DeliveryAck:
			if m.GetId() == id {
				res = &appv1.Response{}
				return m.GetReply().UnmarshalTo(res) == nil
			}
		}
		return res != nil
	})
	return res, err
}

// asks sends a request, and returns what the instance answers.
func (p *peer) asks(t *testing.T, method string, params proto.Message) *appv1.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	id, err := p.post(ctx, method, params)
	if err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	res, err := p.answer(ctx, id)
	if err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	return res
}

// does is asks for a request that succeeds, reading its result into res unless that is nil.
func (p *peer) does(t *testing.T, method string, params, res proto.Message) {
	t.Helper()
	got := p.asks(t, method, params)
	if got.GetError() != nil {
		t.Fatalf("%s: %v", method, got.GetError())
	}
	if res != nil {
		if err := got.GetResult().UnmarshalTo(res); err != nil {
			t.Fatal(err)
		}
	}
}

func (p *peer) follows(t *testing.T, handle string) {
	t.Helper()
	p.does(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handle}, nil)
}

// comments opens a thread on the word Redis of the doc's first version.
func (p *peer) comments(t *testing.T, handle, name, text string) *appv1.CreateThreadResponse {
	t.Helper()
	var res appv1.CreateThreadResponse
	p.does(t, "CreateThread", onRedis(handle, name, text), &res)
	return &res
}

func onRedis(handle, name, text string) *appv1.CreateThreadRequest {
	return &appv1.CreateThreadRequest{Review: handle, Anchor: &appv1.Anchor{Version: 1, Quote: "Redis"}, Text: text, GuestName: name}
}

// shares shares the review, and returns what its link carries.
func (p *peer) shares(t *testing.T, handle string) channel.PairingLink {
	t.Helper()
	p.does(t, "ShareReview", &appv1.ShareReviewRequest{Review: handle}, nil)
	var got appv1.GetShareResponse
	p.does(t, "GetShare", &appv1.GetShareRequest{Review: handle}, &got)
	return linkOf(t, &got)
}

func linkOf(t *testing.T, s *appv1.GetShareResponse) channel.PairingLink {
	t.Helper()
	_, fragment, _ := strings.Cut(s.GetShared().GetLink(), "#")
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func (p *peer) answers(t *testing.T, handle string, g store.Guest, answer appv1.GuestAnswer) *appv1.Response {
	t.Helper()
	return p.asks(t, "AnswerGuest", &appv1.AnswerGuestRequest{Review: handle, Asking: g.ID, Name: g.Name, Answer: answer})
}

// guest is where b stands in the review, or nil when it isn't one of its guests.
func (d *sharingDaemon) guest(t *testing.T, handle string, b channeltest.Browser) *store.Guest {
	t.Helper()
	guests, err := d.st.Guests(t.Context(), handle)
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range guests {
		if bytes.Equal(g.StaticKey, b.Key()) {
			return &g
		}
	}
	return nil
}

// asked is guest for a browser that is one.
func (d *sharingDaemon) asked(t *testing.T, handle string, b channeltest.Browser) store.Guest {
	t.Helper()
	g := d.guest(t, handle, b)
	if g == nil {
		t.Fatal("the browser isn't among the review's guests")
	}
	return *g
}

// stands joins as b does, and wants the instance to answer that b stands there. An answer that doesn't let b in tells
// nothing of the review.
func (d *sharingDaemon) stands(t *testing.T, what string, b channeltest.Browser, l channel.PairingLink, name *string, want channelv1.JoinAnswer_Standing) *channelv1.JoinAnswer {
	t.Helper()
	a, err := d.join(t, b, l, name)
	if err != nil {
		t.Errorf("%s joining: %v, want %v", what, err, want)
		return nil
	}
	if a.GetStanding() != want || (a.GetReview() != "") != (want == channelv1.JoinAnswer_STANDING_IN) {
		t.Errorf("%s joining is answered %v, want %v", what, a, want)
	}
	return a
}

// turnedAway wants a join refused without an answer, as one with a link that never was.
func (d *sharingDaemon) turnedAway(t *testing.T, what string, b channeltest.Browser, l channel.PairingLink) {
	t.Helper()
	name := "Ana"
	a, err := d.join(t, b, l, &name)
	if websocket.CloseStatus(err) != websocket.StatusCode(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR) {
		t.Errorf("%s: joining = %v, %v; want it turned away without an answer", what, a, err)
	}
}

// refused wants b's connection refused as a stranger's.
func (d *sharingDaemon) refused(t *testing.T, what string, b channeltest.Browser) {
	t.Helper()
	if _, err := d.connect(t, b); !errors.Is(err, channel.ErrNotPaired) {
		t.Errorf("%s connecting: %v, want it refused", what, err)
	}
}

// letsIn has b ask into the review with its link, and owner answer.
func (d *sharingDaemon) letsIn(t *testing.T, owner *peer, handle string, l channel.PairingLink, b channeltest.Browser, answer appv1.GuestAnswer) {
	t.Helper()
	name := "Ana"
	d.stands(t, "a new guest", b, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	if res := owner.answers(t, handle, d.asked(t, handle, b), answer); res.GetError() != nil {
		t.Fatalf("AnswerGuest: %v", res.GetError())
	}
}

const (
	once   = appv1.GuestAnswer_GUEST_ANSWER_ONCE
	always = appv1.GuestAnswer_GUEST_ANSWER_ALWAYS
	denied = appv1.GuestAnswer_GUEST_ANSWER_DENIED
)

// notThere wants the guest answered about the review as about one that doesn't exist, by each of its methods.
func (p *peer) notThere(t *testing.T, what, handle string) {
	t.Helper()
	for _, name := range guestMethods {
		m := methods()[name]
		of := func(handle string) *appv1.Error {
			res := p.asks(t, name, wellFormed(t, m, handle, 1))
			if res.GetResult() != nil {
				t.Errorf("%s: %s = %v, want an error", what, name, res)
			}
			return &appv1.Error{Code: res.GetError().GetCode(), Message: strings.ReplaceAll(res.GetError().GetMessage(), handle, "...")}
		}
		if got, want := of(handle), of("NOSUCH"); got.GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND || !proto.Equal(got, want) {
			t.Errorf("%s: %s = %v, want %v, as for a review that doesn't exist", what, name, got, want)
		}
	}
}

// wellFormed is a request of m's that only who asks can be wrong with: about the review and one of its threads.
func wellFormed(t *testing.T, m protoreflect.MethodDescriptor, handle string, thread uint64) proto.Message {
	t.Helper()
	mt, err := protoregistry.GlobalTypes.FindMessageByName(m.Input().FullName())
	if err != nil {
		t.Fatal(err)
	}
	values := map[protoreflect.Name]any{
		"review": handle, "thread": thread, "version": uint64(1), "base_version": uint64(1), "path": "spec.md", "quote": "Redis",
		"text": "Hi", "link": "shot.png", "guest_name": "Ana", "name": "Ana", "old_text": "Redis", "new_text": "Kafka",
		"start": uint64(12), "end": uint64(17),
	}
	var fill func(m protoreflect.Message)
	fill = func(m protoreflect.Message) {
		fields := m.Descriptor().Fields()
		for i := range fields.Len() {
			f := fields.Get(i)
			if f.Kind() == protoreflect.MessageKind && !f.IsList() {
				fill(m.Mutable(f).Message())
			} else if v, ok := values[f.Name()]; ok {
				m.Set(f, protoreflect.ValueOf(v))
			}
		}
	}
	out := mt.New()
	fill(out)
	return out.Interface()
}

// holds is whether the peer was sent s, whatever holds it.
func (p *peer) holds(s string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return bytes.Contains(p.raw.Bytes(), []byte(s))
}

// recording keeps the frames a browser sends.
type recording struct {
	channel.Transport
	frames [][]byte
}

func (r *recording) Send(ctx context.Context, frame []byte) error {
	r.frames = append(r.frames, bytes.Clone(frame))
	return r.Transport.Send(ctx, frame)
}

// replays sends recorded frames to the endpoint at path, whose only answer may be the handshake's, which the
// replayer can't read.
func (d *sharingDaemon) replays(t *testing.T, what, path string, frames [][]byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	ws, err := d.dial(t, path, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range frames {
		// Refused once the instance closes it.
		ws.Write(ctx, websocket.MessageBinary, f)
	}
	for n := 0; ; n++ {
		if _, _, err := ws.Read(ctx); err != nil {
			if n > 1 || ctx.Err() != nil {
				t.Errorf("%s replayed: %d messages came back, then %v; want at most the handshake's", what, n, err)
			}
			return
		}
	}
}
