package appapi

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// newGuestFixture is newFixture with a guests' router too.
func newGuestFixture(t *testing.T) (*fixture, *GuestRouter) {
	t.Helper()
	guests := NewGuestRouter()
	router := NewRouter()
	f := openFixture(t, router, connections.New(router.Serve, connections.WithGuard(router.Guard), connections.WithGuests(guests)))
	return f, guests
}

// A guest's request never reaches what serves the owner, whichever method it names and however it comes.
func TestAGuestReachesNoneOfTheOwnersEndpoints(t *testing.T) {
	f, guests := newGuestFixture(t)
	GuestCommand(guests, "Reply", func(context.Context, GuestCall, *appv1.ReplyRequest) (*appv1.ReplyResponse, error) {
		return &appv1.ReplyResponse{Comment: 7}, nil
	})
	ran := make(chan string, 1)
	services := appv1.File_shit_app_v1_api_proto.Services()
	var methods []string
	for i := range services.Len() {
		for j := range services.Get(i).Methods().Len() {
			m := services.Get(i).Methods().Get(j)
			name := string(m.Name())
			methods = append(methods, name)
			k := command
			if m.Options().(*descriptorpb.MethodOptions).GetIdempotencyLevel() == descriptorpb.MethodOptions_NO_SIDE_EFFECTS {
				k = query
			}
			f.router.endpoints[name] = endpoint[Call]{
				kind: k,
				serve: func(context.Context, Call, *anypb.Any) (proto.Message, error) {
					ran <- name + "'s endpoint"
					return &appv1.ReplyResponse{}, nil
				},
				guard: func(ctx context.Context, _ *anypb.Any, handle func(context.Context) error) error {
					ran <- name + "'s guard"
					return handle(ctx)
				},
			}
		}
	}
	for _, name := range methods {
		// A guest and a share for each, so none waits for its turn to send a command.
		review := channeltest.Review(t, f.st)
		d := f.connectAs(t, channeltest.Guest(t, f.st, review))
		params := &appv1.ReplyRequest{Review: review}
		if name == "Reply" {
			var res appv1.ReplyResponse
			if err := d.command(t, request(t, "c", name, params)).GetResult().UnmarshalTo(&res); err != nil || res.GetComment() != 7 {
				t.Errorf("Reply = %v, %v; want the guests' endpoint's answer", &res, err)
			}
		} else {
			unknown := fmt.Sprintf("no method %q", name)
			expectError(t, d.call(t, "q", name, params), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, unknown)
			expectError(t, d.command(t, request(t, "c", name, params)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, unknown)
		}
		select {
		case what := <-ran:
			t.Errorf("a guest's %s ran the owner's %s", name, what)
		default:
		}
		// There are more methods than connections guests may have at once.
		d.Close()
		<-d.served
	}
}

// Each request is checked against the review it names, whatever the connection was opened for.
func TestAGuestIsServedOnlyInReviewsItIsIn(t *testing.T) {
	ctx := context.Background()
	f, guests := newGuestFixture(t)
	ran := make(chan string, 8)
	GuestCommand(guests, "Reply", func(ctx context.Context, call GuestCall, req *appv1.ReplyRequest) (*appv1.ReplyResponse, error) {
		if !f.st.InTx(ctx) {
			t.Error("the command runs outside the transaction its guest was looked up in")
		}
		ran <- call.Guest.ID
		return &appv1.ReplyResponse{}, nil
	})
	GuestQuery(guests, "SubscribeReview", func(_ context.Context, call GuestCall, _ *appv1.SubscribeReviewRequest) (*appv1.SubscribeReviewResponse, error) {
		ran <- call.Guest.ID
		return &appv1.SubscribeReviewResponse{}, nil
	})
	b := channeltest.NewBrowser(t)
	in, waiting, denied, notShared := channeltest.Review(t, f.st), channeltest.Review(t, f.st), channeltest.Review(t, f.st), channeltest.Review(t, f.st)
	guest := b.Ask(t, f.st, in, store.GuestIn)
	b.Ask(t, f.st, waiting, store.GuestWaiting)
	b.Ask(t, f.st, denied, store.GuestDenied)
	always := channeltest.Review(t, f.st)
	channeltest.Guest(t, f.st, always)
	if _, err := f.st.LetInAlways(ctx, b.Key(), "Ana"); err != nil {
		t.Fatal(err)
	}
	d := f.connectAs(t, b)
	ask := func(id, review string) []*appv1.Response {
		return []*appv1.Response{
			d.call(t, "q "+id, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: review}),
			d.command(t, request(t, "c "+id, "Reply", &appv1.ReplyRequest{Review: review})),
		}
	}
	for name, review := range map[string]string{
		"waiting": waiting, "denied": denied, "not shared": notShared, "always let in, but not asked": always, "none": "nope", "unnamed": "",
	} {
		for _, res := range ask(name, review) {
			// The same as for a review that doesn't exist.
			expectError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND, fmt.Sprintf("no review %q", review))
		}
	}
	if len(ran) != 0 {
		t.Fatalf("an endpoint ran for a guest who isn't in")
	}
	for _, res := range ask("in", in) {
		if res.GetError() != nil {
			t.Errorf("in the review it is in: %v", res)
		}
		if id := <-ran; id != guest.ID {
			t.Errorf("the endpoint ran for guest %s, want %s", id, guest.ID)
		}
	}
	// Denied since, with its connection still open.
	if _, err := f.st.SetGuestStanding(ctx, guest.ID, store.GuestDenied); err != nil {
		t.Fatal(err)
	}
	for _, res := range ask("denied since", in) {
		expectError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
	}
}

func TestAGuestIsToldNothingOfTheDaemonsErrors(t *testing.T) {
	f, guests := newGuestFixture(t)
	const secret = "/work/plans/secret.md"
	var fails error
	GuestQuery(guests, "SubscribeReview", func(context.Context, GuestCall, *appv1.SubscribeReviewRequest) (*appv1.SubscribeReviewResponse, error) {
		return nil, fails
	})
	GuestCommand(guests, "Reply", func(context.Context, GuestCall, *appv1.ReplyRequest) (*appv1.ReplyResponse, error) {
		return nil, fails
	})
	review := channeltest.Review(t, f.st)
	d := f.connectAs(t, channeltest.Guest(t, f.st, review))
	unexpected := errors.New("open " + secret + ": permission denied")
	for i, c := range []struct {
		err     error
		code    appv1.ErrorCode
		message string
	}{
		{unexpected, appv1.ErrorCode_ERROR_CODE_INTERNAL, guestRefusal},
		{Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%s was deleted", secret), appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, guestRefusal},
		{fmt.Errorf("replying to %s: %w", secret, GuestErrorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "too long")), appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "too long"},
	} {
		fails = c.err
		answers := []*appv1.Response{d.call(t, fmt.Sprintf("q%d", i), "SubscribeReview", &appv1.SubscribeReviewRequest{Review: review})}
		if c.err != unexpected {
			answers = append(answers, d.command(t, request(t, fmt.Sprintf("c%d", i), "Reply", &appv1.ReplyRequest{Review: review})))
		}
		for _, res := range answers {
			expectError(t, res, c.code, c.message)
			if strings.Contains(res.String(), secret) {
				t.Errorf("the guest is told %v", res)
			}
		}
	}
	// An unexpected one ends a command's connection, telling nothing.
	fails = unexpected
	d.deliver(t, request(t, "c", "Reply", &appv1.ReplyRequest{Review: review}))
	d.wantEnded(t, unexpected)
}

func TestGuestMethodsAreSomeOfTheDeclared(t *testing.T) {
	declared := appv1.File_shit_app_v1_api_proto.Services().ByName("AppService")
	r := NewGuestRouter()
	reply := func(context.Context, GuestCall, *appv1.ReplyRequest) (*appv1.ReplyResponse, error) { return nil, nil }
	GuestCommand(r, "Reply", reply)
	if got := r.Mismatches(declared); len(got) != 0 {
		t.Errorf("Mismatches = %q, want none for a declared method", got)
	}
	GuestCommand(r, "Nope", reply)
	if got := r.Mismatches(declared); len(got) != 1 || got[0] != "Nope is registered but not declared" {
		t.Errorf("Mismatches = %q, want Nope alone", got)
	}
}
