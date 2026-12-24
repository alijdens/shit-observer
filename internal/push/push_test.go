package push

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

type fixture struct {
	st       *store.Store
	reg      *connections.Registry
	instance *ecdh.PublicKey
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	router := appapi.NewRouter()
	RegisterAPI(router, func() *store.Store { return st })
	f := &fixture{st: st, reg: connections.New(router.Serve), instance: key.PublicKey()}
	if err := f.reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		f.reg.Close(ctx)
	})
	return f
}

type device struct {
	*channel.Session
	browser store.PairedBrowser
	n       int
}

func (f *fixture) connect(t *testing.T) *device {
	t.Helper()
	b := channeltest.NewBrowser(t)
	paired := b.Pair(t, f.st)
	devT, instT := channeltest.Pipe()
	go f.reg.Serve(instT)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, b.ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return &device{Session: s, browser: paired}
}

func (d *device) call(t *testing.T, method string, params proto.Message) *appv1.Response {
	t.Helper()
	d.n++
	p, err := anypb.New(params)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := d.Send(ctx, &appv1.Request{Id: fmt.Sprint(d.n), Method: method, Params: p}); err != nil {
		t.Fatal(err)
	}
	a, err := d.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var res appv1.Response
	if err := a.UnmarshalTo(&res); err != nil {
		t.Fatal(err)
	}
	return &res
}

func newRegistration(t *testing.T, endpoint string) *appv1.RegisterPushRequest {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	rand.Read(auth)
	return &appv1.RegisterPushRequest{Endpoint: endpoint, P256Dh: k.PublicKey().Bytes(), Auth: auth}
}

func wantCode(t *testing.T, res *appv1.Response, code appv1.ErrorCode) {
	t.Helper()
	if got := res.GetError().GetCode(); got != code {
		t.Fatalf("response %v, want %s", res, code)
	}
}

// subscriptions are the stored subscriptions by browser id.
func (f *fixture) subscriptions(t *testing.T) map[string]store.PushSubscription {
	t.Helper()
	subs, err := f.st.PushSubscriptions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]store.PushSubscription{}
	for _, s := range subs {
		out[s.Browser] = s
	}
	return out
}

func wantSubscription(t *testing.T, got store.PushSubscription, req *appv1.RegisterPushRequest) {
	t.Helper()
	if got.Endpoint != req.GetEndpoint() || !bytes.Equal(got.P256DH, req.GetP256Dh()) || !bytes.Equal(got.Auth, req.GetAuth()) {
		t.Errorf("subscription %+v, want %v", got, req)
	}
}

func TestEachDeviceRegistersItsOwnSubscription(t *testing.T) {
	f := newFixture(t)
	a, b := f.connect(t), f.connect(t)
	regA, regB := newRegistration(t, "https://push.example/a"), newRegistration(t, "https://push.example/b")
	wantCode(t, a.call(t, "RegisterPush", regA), appv1.ErrorCode_ERROR_CODE_UNSPECIFIED)
	wantCode(t, b.call(t, "RegisterPush", regB), appv1.ErrorCode_ERROR_CODE_UNSPECIFIED)
	subs := f.subscriptions(t)
	if len(subs) != 2 {
		t.Fatalf("subscriptions %+v, want one per device", subs)
	}
	wantSubscription(t, subs[a.browser.ID], regA)
	wantSubscription(t, subs[b.browser.ID], regB)

	// Registering again replaces the device's own, and removing removes only its own.
	again := newRegistration(t, "https://push.example/a2")
	wantCode(t, a.call(t, "RegisterPush", again), appv1.ErrorCode_ERROR_CODE_UNSPECIFIED)
	wantCode(t, b.call(t, "UnregisterPush", &appv1.UnregisterPushRequest{}), appv1.ErrorCode_ERROR_CODE_UNSPECIFIED)
	subs = f.subscriptions(t)
	if len(subs) != 1 {
		t.Fatalf("subscriptions %+v, want A's alone", subs)
	}
	wantSubscription(t, subs[a.browser.ID], again)
}

// The store's tests cover each refusal; this one that a refusal reaches the device as such.
func TestRegisterPushRefusesAnInvalidSubscription(t *testing.T) {
	f := newFixture(t)
	d := f.connect(t)
	wantCode(t, d.call(t, "RegisterPush", newRegistration(t, "http://push.example/a")), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT)
	if subs := f.subscriptions(t); len(subs) != 0 {
		t.Errorf("subscriptions %+v, want none", subs)
	}
}

func TestARemovedDeviceCanNoLongerRegister(t *testing.T) {
	f := newFixture(t)
	d := f.connect(t)
	// Removed from the store alone, so its connection stays open, as it does until the registry closes it.
	if _, err := f.st.RemovePairedBrowser(context.Background(), d.browser.ID); err != nil {
		t.Fatal(err)
	}
	wantCode(t, d.call(t, "RegisterPush", newRegistration(t, "https://push.example/a")), appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED)
	if subs := f.subscriptions(t); len(subs) != 0 {
		t.Errorf("subscriptions %+v, want none", subs)
	}
}
