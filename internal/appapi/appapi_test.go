package appapi

import (
	"context"
	"crypto/ecdh"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

type fixture struct {
	router   *Router
	bus      *Bus
	reg      *connections.Registry
	instance *ecdh.PublicKey
	st       *store.Store
}

// newFixture opens a registry served by a new router, on a new store.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	router := NewRouter()
	return openFixture(t, router, connections.New(router.Serve))
}

// openFixture opens reg, whose connections router serves, on a new store.
func openFixture(t *testing.T, router *Router, reg *connections.Registry) *fixture {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	f := &fixture{router: router, reg: reg, st: st}
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.instance = key.PublicKey()
	f.bus = NewBus(f.reg)
	if err := f.reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		if err := f.reg.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return f
}

// device is a device's end of a connection.
type device struct {
	*channel.Session
	served chan error
}

// connect opens a connection from a newly paired browser.
func (f *fixture) connect(t *testing.T) *device {
	t.Helper()
	return f.connectAs(t, channeltest.Pair(t, f.st))
}

func (f *fixture) connectAs(t *testing.T, dev channeltest.Browser) *device {
	t.Helper()
	devT, instT := channeltest.Pipe()
	d := &device{served: make(chan error, 1)}
	go func() { d.served <- f.reg.Serve(instT) }()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, dev.ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	d.Session = s
	t.Cleanup(func() { s.Close() })
	return d
}

func (d *device) send(t *testing.T, m proto.Message) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := d.Send(ctx, m); err != nil {
		t.Fatal(err)
	}
}

func request(t *testing.T, id, method string, params proto.Message) *appv1.Request {
	t.Helper()
	r := &appv1.Request{Id: id, Method: method}
	if params != nil {
		a, err := anypb.New(params)
		if err != nil {
			t.Fatal(err)
		}
		r.Params = a
	}
	return r
}

// next returns the next message the device receives, of the type of into.
func (d *device) next(t *testing.T, into proto.Message) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := d.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.UnmarshalTo(into); err != nil {
		t.Fatalf("got %s, want %T: %v", a.GetTypeUrl(), into, err)
	}
}

// call sends a query and returns its response.
func (d *device) call(t *testing.T, id, method string, params proto.Message) *appv1.Response {
	t.Helper()
	d.send(t, request(t, id, method, params))
	var res appv1.Response
	d.next(t, &res)
	if res.GetId() != id {
		t.Fatalf("response to %q, want %q", res.GetId(), id)
	}
	return &res
}

func resultText(t *testing.T, res *appv1.Response) string {
	t.Helper()
	var s wrapperspb.StringValue
	if err := res.GetResult().UnmarshalTo(&s); err != nil {
		t.Fatalf("response %v: %v", res, err)
	}
	return s.GetValue()
}

func expectError(t *testing.T, res *appv1.Response, code appv1.ErrorCode, message string) {
	t.Helper()
	if e := res.GetError(); e.GetCode() != code || (message != "" && e.GetMessage() != message) {
		t.Errorf("response %v, want error %s %q", res, code, message)
	}
}

func echo(_ context.Context, _ Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
	return wrapperspb.String("echo " + s.GetValue()), nil
}

func TestARequestGetsItsEndpointsResponse(t *testing.T) {
	f := newFixture(t)
	Query(f.router, "Echo", echo)
	d := f.connect(t)
	if got := resultText(t, d.call(t, "1", "Echo", wrapperspb.String("hi"))); got != "echo hi" {
		t.Errorf("result %q, want echo hi", got)
	}
	if got := resultText(t, d.call(t, "2", "Echo", nil)); got != "echo " {
		t.Errorf("result without params %q, want the empty request's", got)
	}
}

func TestAnUnknownMethodGetsAnErrorResponse(t *testing.T) {
	f := newFixture(t)
	Query(f.router, "Echo", echo)
	d := f.connect(t)
	expectError(t, d.call(t, "1", "Nope", wrapperspb.String("hi")), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, `no method "Nope"`)
	// The connection goes on.
	if got := resultText(t, d.call(t, "2", "Echo", wrapperspb.String("hi"))); got != "echo hi" {
		t.Errorf("result %q after the unknown method, want echo hi", got)
	}
}

func TestParamsOfAnotherTypeGetAnErrorResponse(t *testing.T) {
	f := newFixture(t)
	reached := false
	Query(f.router, "Echo", func(ctx context.Context, c Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		reached = true
		return echo(ctx, c, s)
	})
	d := f.connect(t)
	expectError(t, d.call(t, "1", "Echo", wrapperspb.Int64(1)), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "")
	if reached {
		t.Error("the endpoint got params of another type")
	}
}

// In a delivery, the router's answer is stored with the record that the delivery was handled.
func TestRouterErrorsRepeatAtMost100CharactersOfTheRequest(t *testing.T) {
	f := newFixture(t)
	Query(f.router, "Echo", echo)
	d := f.connect(t)
	long := strings.Repeat("é", 1000)
	clipped := strings.Repeat("é", 100) + "…"
	expectError(t, d.call(t, "1", long, nil), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, `no method "`+clipped+`"`)
	d.send(t, &appv1.Request{Id: "2", Method: "Echo", Params: &anypb.Any{TypeUrl: long}})
	var res appv1.Response
	d.next(t, &res)
	expectError(t, &res, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, `Echo takes google.protobuf.StringValue, not "`+clipped+`"`)
}

func TestAHandlerErrorReachesTheDevice(t *testing.T) {
	f := newFixture(t)
	Query(f.router, "Refuse", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return nil, Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "review %s ended", "r1")
	})
	Query(f.router, "Fail", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return nil, errors.New("disk on fire")
	})
	d := f.connect(t)
	expectError(t, d.call(t, "1", "Refuse", nil), appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "review r1 ended")
	expectError(t, d.call(t, "2", "Fail", nil), appv1.ErrorCode_ERROR_CODE_INTERNAL, "disk on fire")
}

// command sends a request as a delivery whose id is the request's, and returns the response its
// acknowledgement carries.
func (d *device) command(t *testing.T, r *appv1.Request) *appv1.Response {
	t.Helper()
	a, err := anypb.New(r)
	if err != nil {
		t.Fatal(err)
	}
	d.send(t, &channelv1.Delivery{Id: r.GetId(), Message: a})
	var ack channelv1.DeliveryAck
	d.next(t, &ack)
	if ack.GetId() != r.GetId() {
		t.Fatalf("acknowledged %q, want %q", ack.GetId(), r.GetId())
	}
	var res appv1.Response
	if err := ack.GetReply().UnmarshalTo(&res); err != nil {
		t.Fatalf("reply %v: %v", ack.GetReply(), err)
	}
	return &res
}

func TestACommandIsAnsweredInItsAcknowledgement(t *testing.T) {
	f := newFixture(t)
	Command(f.router, "Add", func(_ context.Context, _ Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return wrapperspb.String(s.GetValue() + " added"), nil
	})
	Command(f.router, "Refuse", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return nil, Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no such thread")
	})
	d := f.connect(t)
	if got := resultText(t, d.command(t, request(t, "c1", "Add", wrapperspb.String("x")))); got != "x added" {
		t.Errorf("result %q, want x added", got)
	}
	expectError(t, d.command(t, request(t, "c2", "Refuse", nil)), appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no such thread")
	expectError(t, d.command(t, request(t, "c3", "Nope", nil)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, "")
}

func TestALackingMethodIsAnsweredAsAnUnknownOne(t *testing.T) {
	f := newFixture(t)
	Command(f.router, "Later", Lacking[*wrapperspb.StringValue, *wrapperspb.StringValue]("Later"))
	d := f.connect(t)
	expectError(t, d.command(t, request(t, "c1", "Later", wrapperspb.String("x"))), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, `no method "Later"`)
}

func TestACommandThatFailsIsNotAcknowledged(t *testing.T) {
	f := newFixture(t)
	fail := errors.New("disk on fire")
	Command(f.router, "Fail", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return nil, fail
	})
	d := f.connect(t)
	d.deliver(t, request(t, "c1", "Fail", nil))
	d.wantEnded(t, fail)
}

// deliver sends r as a delivery whose id is the request's.
func (d *device) deliver(t *testing.T, r *appv1.Request) {
	t.Helper()
	a, err := anypb.New(r)
	if err != nil {
		t.Fatal(err)
	}
	d.send(t, &channelv1.Delivery{Id: r.GetId(), Message: a})
}

// wantEnded checks that the instance ends the connection with an error that is want, the device
// receiving nothing before.
func (d *device) wantEnded(t *testing.T, want error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if m, err := d.Receive(ctx); err == nil {
		t.Fatalf("the device got %s, want the connection to end", m.GetTypeUrl())
	}
	select {
	case err := <-d.served:
		if !errors.Is(err, want) {
			t.Errorf("the connection ended with %v, want %v", err, want)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the connection didn't end")
	}
}

func TestACommandSentAsARequestDoesNotReachItsEndpoint(t *testing.T) {
	f := newFixture(t)
	reached := false
	Command(f.router, "Add", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		reached = true
		return wrapperspb.String("added"), nil
	})
	d := f.connect(t)
	expectError(t, d.call(t, "1", "Add", wrapperspb.String("x")), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "Add is a command: send it in a delivery")
	// The envelope is refused before the params are read.
	expectError(t, d.call(t, "2", "Add", wrapperspb.Int64(1)), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "Add is a command: send it in a delivery")
	if reached {
		t.Error("the endpoint got a command sent as a plain request")
	}
}

func TestAQueryInADeliveryEndsTheConnection(t *testing.T) {
	for name, params := range map[string]proto.Message{
		"its params":                 wrapperspb.String("x"),
		"params of another type too": wrapperspb.Int64(1),
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			reached := false
			Query(f.router, "Echo", func(ctx context.Context, c Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
				reached = true
				return echo(ctx, c, s)
			})
			d := f.connect(t)
			d.deliver(t, request(t, "q1", "Echo", params))
			d.wantEnded(t, channel.ErrRejected)
			if reached {
				t.Error("the endpoint got a query sent in a delivery")
			}
		})
	}
}

// A command's response repeats the request's id, and is stored with the record that its delivery was
// handled.
func TestACommandWithALongRequestIdEndsTheConnectionAndIsNotStored(t *testing.T) {
	f := newFixture(t)
	reached := false
	Command(f.router, "Add", func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		reached = true
		return wrapperspb.String("added"), nil
	})
	dev := channeltest.Pair(t, f.st)
	d := f.connectAs(t, dev)
	if got := resultText(t, d.command(t, request(t, strings.Repeat("x", maxRequestID), "Add", nil))); got != "added" {
		t.Fatalf("result %q for an id at the bound, want added", got)
	}
	reached = false
	// An unknown method's error would repeat the id too, so the id is checked before the lookup.
	for _, method := range []string{"Add", "Nope"} {
		a, err := anypb.New(request(t, strings.Repeat("x", maxRequestID+1), method, nil))
		if err != nil {
			t.Fatal(err)
		}
		d.send(t, &channelv1.Delivery{Id: method, Message: a})
		d.wantEnded(t, channel.ErrRejected)
		if handled, err := f.st.DeliveryHandled(context.Background(), dev.Key(), method); err != nil || handled {
			t.Errorf("%s: delivery handled %v (%v), want nothing stored", method, handled, err)
		}
		d = f.connectAs(t, dev)
	}
	if reached {
		t.Error("the endpoint got a command whose request id is past the bound")
	}
}

func TestAQueryWithALongRequestIdGetsAnErrorWithoutTheId(t *testing.T) {
	f := newFixture(t)
	reached := false
	Query(f.router, "Echo", func(ctx context.Context, c Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		reached = true
		return echo(ctx, c, s)
	})
	d := f.connect(t)
	d.send(t, request(t, strings.Repeat("x", maxRequestID+1), "Echo", nil))
	var res appv1.Response
	d.next(t, &res)
	if res.GetId() != "" {
		t.Errorf("the error repeats the id %q", res.GetId())
	}
	expectError(t, &res, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "a request id is at most 64 bytes")
	if reached {
		t.Error("the endpoint got a query whose request id is past the bound")
	}
}

func TestAnEventReachesTheSubscribedDevicesOnly(t *testing.T) {
	f := newFixture(t)
	Query(f.router, "Subscribe", func(_ context.Context, c Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return s, f.bus.Subscribe(c.Conn, Review(s.GetValue()))
	})
	Query(f.router, "Unsubscribe", func(_ context.Context, c Call, s *wrapperspb.StringValue) (*wrapperspb.StringValue, error) {
		return s, f.bus.Unsubscribe(c.Conn, Review(s.GetValue()))
	})
	Query(f.router, "Echo", echo)
	subscribed, other, stopped, none := f.connect(t), f.connect(t), f.connect(t), f.connect(t)
	subscribed.call(t, "1", "Subscribe", wrapperspb.String("r1"))
	other.call(t, "1", "Subscribe", wrapperspb.String("r2"))
	stopped.call(t, "1", "Subscribe", wrapperspb.String("r1"))
	stopped.call(t, "2", "Unsubscribe", wrapperspb.String("r1"))
	none.call(t, "1", "Echo", nil)

	if err := f.bus.Emit(context.Background(), Review("r1"), 7, wrapperspb.String("r1 changed")); err != nil {
		t.Fatal(err)
	}
	var ev appv1.Event
	subscribed.next(t, &ev)
	var payload wrapperspb.StringValue
	if err := ev.GetPayload().UnmarshalTo(&payload); err != nil {
		t.Fatal(err)
	}
	if ev.GetScope().GetReview() != "r1" || ev.GetRevision() != 7 || payload.GetValue() != "r1 changed" {
		t.Errorf("event %v, want r1's revision 7", &ev)
	}
	// Each other connection's next message is the response to this request, so it got no event.
	for _, d := range []*device{other, stopped, none} {
		if got := resultText(t, d.call(t, "next", "Echo", wrapperspb.String("next"))); got != "echo next" {
			t.Errorf("result %q, want echo next", got)
		}
	}
}

func TestRegisteringAMethodTwicePanics(t *testing.T) {
	r := NewRouter()
	Query(r, "Echo", echo)
	defer func() {
		if recover() == nil {
			t.Error("the second registration didn't panic")
		}
	}()
	Command(r, "Echo", echo)
}

type guardedKey struct{}

func TestGuardRunsAGuardedCommandsDeliveryUnderItsGuard(t *testing.T) {
	r := NewRouter()
	var guarded []string
	GuardedCommand(r, "Guarded", func(ctx context.Context, req *wrapperspb.StringValue, handle func(context.Context) error) error {
		guarded = append(guarded, req.GetValue())
		return handle(context.WithValue(ctx, guardedKey{}, req.GetValue()))
	}, echo)
	Command(r, "Plain", echo)
	for _, tc := range []struct {
		name, method string
		params       proto.Message
		// guard is the value the guard ran with, which reaches handle; empty when it didn't run.
		guard string
	}{
		{"guarded", "Guarded", wrapperspb.String("hi"), "hi"},
		{"params of another type", "Guarded", wrapperspb.Int32(1), ""},
		{"unguarded", "Plain", wrapperspb.String("hi"), ""},
		{"unknown", "Unknown", wrapperspb.String("hi"), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guarded = nil
			m, err := anypb.New(request(t, "1", tc.method, tc.params))
			if err != nil {
				t.Fatal(err)
			}
			want := errors.New("handled")
			var got string
			err = r.Guard(context.Background(), nil, m, func(ctx context.Context) error {
				got, _ = ctx.Value(guardedKey{}).(string)
				return want
			})
			if err != want || got != tc.guard || (tc.guard == "") != (guarded == nil) {
				t.Errorf("Guard = %v, handle got %q, guard ran with %q; want %v, %q", err, got, guarded, want, tc.guard)
			}
		})
	}
}
