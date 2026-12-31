package appapi

import (
	"context"
	"errors"
	"fmt"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// GuestRouter dispatches guests' requests to the endpoints registered on it, which are all a guest reaches:
// any other method, one of the owner's too, is unknown to it.
// It is the connections.Guests of the daemon's registry, and its
// methods are safe for concurrent use.
type GuestRouter struct {
	table[*connections.GuestConn]
}

// guestRefusal is what a guest is told of an error that wasn't written for guests.
const guestRefusal = "that didn't work"

func NewGuestRouter() *GuestRouter {
	return &GuestRouter{table[*connections.GuestConn]{endpoints: map[string]endpoint[*connections.GuestConn]{}, told: toldGuests, unexpected: guestRefusal}}
}

// GuestError is a guests' endpoint's answer that a request failed. Of any other error a guest is told only that
// it failed, and an *Error's code: one written for the owner may name a file, or say something of the daemon's.
type GuestError struct {
	Code    appv1.ErrorCode
	Message string
}

func (e *GuestError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// GuestErrorf returns a *GuestError with code and the formatted message, which guests read.
func GuestErrorf(code appv1.ErrorCode, format string, args ...any) error {
	return &GuestError{Code: code, Message: fmt.Sprintf(format, args...)}
}

func toldGuests(err error) error {
	var written *GuestError
	if errors.As(err, &written) {
		return &Error{Code: written.Code, Message: written.Message}
	}
	var owners *Error
	if errors.As(err, &owners) {
		return &Error{Code: owners.Code, Message: guestRefusal}
	}
	return err
}

// GuestCall is what a guests' endpoint learns about a request besides its message.
type GuestCall struct {
	Conn *connections.GuestConn
	// Guest is who asks, a guest who is in, of the review the request names.
	Guest store.Guest
}

// GuestRequest is a request a guest can make: each names the review it is about.
type GuestRequest interface {
	proto.Message
	GetReview() string
}

// GuestCommand registers h as the endpoint of method, a command, for guests, as Command does for the owner's
// devices. h runs only for a guest who is in, of the review the request names, looked up in the delivery's
// transaction, which h runs in too; anyone else is answered as for a review that doesn't exist.
func GuestCommand[Req GuestRequest, Res proto.Message](r *GuestRouter, method string, h func(ctx context.Context, call GuestCall, req Req) (Res, error)) {
	register(&r.table, method, command, nil, ofReview(h))
}

// GuestQuery registers h as the endpoint of method, a query, for guests, as Query does for the owner's
// devices. h runs only for a guest GuestCommand's would, but in no transaction, so it asks again
// (GuestConn.In) in the one it reads the review in.
func GuestQuery[Req GuestRequest, Res proto.Message](r *GuestRouter, method string, h func(ctx context.Context, call GuestCall, req Req) (Res, error)) {
	register(&r.table, method, query, nil, ofReview(h))
}

// ofReview runs h for a guest who is in, of the review the request names.
func ofReview[Req GuestRequest, Res proto.Message](h func(ctx context.Context, call GuestCall, req Req) (Res, error)) func(context.Context, *connections.GuestConn, Req) (Res, error) {
	return func(ctx context.Context, c *connections.GuestConn, req Req) (Res, error) {
		g, err := c.In(ctx, req.GetReview())
		if err != nil {
			var none Res
			if errors.Is(err, store.ErrNotFound) {
				err = NoReview(req.GetReview())
			}
			return none, err
		}
		return h(ctx, GuestCall{Conn: c, Guest: g}, req)
	}
}

// NoReview is what a guest is told of a review it isn't in, whether or not there is one.
func NoReview(handle string) error {
	return GuestErrorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no review %q", clip(handle))
}

// Serve is the Handler of guests' connections, as Router.Serve is of the owner's.
func (r *GuestRouter) Serve(ctx context.Context, c *connections.GuestConn, m *anypb.Any, delivery string) (proto.Message, error) {
	return r.serve(ctx, c, m, delivery)
}

// Guard is the Guard of guests' connections, as Router.Guard is of the owner's.
func (r *GuestRouter) Guard(ctx context.Context, _ *connections.GuestConn, m *anypb.Any, handle func(context.Context) error) error {
	return r.runGuard(ctx, m, handle)
}

// Mismatches is Router.Mismatches for the methods guests have, which are some of those services declare.
func (r *GuestRouter) Mismatches(services ...protoreflect.ServiceDescriptor) []string {
	return r.mismatches(true, services)
}
