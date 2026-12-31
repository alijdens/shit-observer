// Package appapi is the API devices and the instance share inside the channel: an envelope of
// requests, responses and events.
// A Router passes each request of the owner's devices to the endpoint registered for its method and answers
// with its response, and a GuestRouter does so for guests, with endpoints of their own; a Bus sends events to
// the devices subscribed to their scope. Endpoints only add messages and handlers.
package appapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Call is what an endpoint of the owner's learns about a request besides its message. How the request came is the
// router's concern: an endpoint runs only in its method's envelope.
type Call struct {
	// Conn is the connection the request came on, which the endpoint may subscribe to a scope.
	Conn *connections.Conn
}

// Error is an endpoint's answer that a request failed, which reaches the device with its code and
// message. An endpoint returns one before writing anything it doesn't want kept: a command's writes
// commit with its answer.
type Error struct {
	Code    appv1.ErrorCode
	Message string
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// Errorf returns an *Error with code and the formatted message.
func Errorf(code appv1.ErrorCode, format string, args ...any) error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// kind is whether a method is a command or a query, which decides the envelope its requests come in.
type kind int

const (
	command kind = iota + 1
	query
)

func (k kind) String() string {
	if k == query {
		return "a query"
	}
	return "a command"
}

// endpoint serves a method, for calls of type C.
type endpoint[C any] struct {
	kind              kind
	request, response protoreflect.FullName
	serve             func(ctx context.Context, call C, params *anypb.Any) (proto.Message, error)
	// guard runs a delivery of the command around its transaction, handle (GuardedCommand); nil for most.
	guard func(ctx context.Context, params *anypb.Any, handle func(context.Context) error) error
}

// table dispatches requests to endpoints by method: what a Router and a GuestRouter share.
type table[C any] struct {
	mu        sync.RWMutex
	endpoints map[string]endpoint[C]
	// told, when set, turns an endpoint's error into what the device may be told of it; one it returns that
	// isn't an *Error stays unexpected.
	told func(error) error
	// unexpected, when set, is all the device is told of an unexpected error.
	unexpected string
}

// Router dispatches the requests of the owner's devices to endpoints by method. Its methods are safe for
// concurrent use.
type Router struct {
	table[Call]
}

func NewRouter() *Router {
	return &Router{table[Call]{endpoints: map[string]endpoint[Call]{}}}
}

// Mismatches lists how the methods registered on r differ from those services declare, the app API's
// declaration in the protos, which the comparison with the last release reads.
// A request names its method by the rpc's name alone. A
// method declared with the idempotency level NO_SIDE_EFFECTS is a query, one declared with none a
// command.
func (r *Router) Mismatches(services ...protoreflect.ServiceDescriptor) []string {
	return r.mismatches(false, services)
}

// mismatches is Mismatches, which with some set lets services declare methods that aren't registered.
func (r *table[C]) mismatches(some bool, services []protoreflect.ServiceDescriptor) []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []string
	declared := map[string]bool{}
	for _, s := range services {
		for i := range s.Methods().Len() {
			m := s.Methods().Get(i)
			name := string(m.Name())
			if declared[name] {
				out = append(out, fmt.Sprintf("%s is declared twice", name))
				continue
			}
			declared[name] = true
			if m.IsStreamingClient() || m.IsStreamingServer() {
				out = append(out, fmt.Sprintf("%s is declared streaming, which the envelope doesn't carry", name))
			}
			var want kind
			switch level := m.Options().(*descriptorpb.MethodOptions).GetIdempotencyLevel(); level {
			case descriptorpb.MethodOptions_NO_SIDE_EFFECTS:
				want = query
			case descriptorpb.MethodOptions_IDEMPOTENCY_UNKNOWN:
				want = command
			default:
				out = append(out, fmt.Sprintf("%s is declared %s, which is neither a query nor a command", name, level))
			}
			ep, ok := r.endpoints[name]
			if !ok {
				if !some {
					out = append(out, fmt.Sprintf("%s is declared but not registered", name))
				}
				continue
			}
			if ep.request != m.Input().FullName() {
				out = append(out, fmt.Sprintf("%s takes %s, but is declared taking %s", name, ep.request, m.Input().FullName()))
			}
			if ep.response != m.Output().FullName() {
				out = append(out, fmt.Sprintf("%s answers %s, but is declared answering %s", name, ep.response, m.Output().FullName()))
			}
			if want != 0 && ep.kind != want {
				out = append(out, fmt.Sprintf("%s is registered as %s, but declared as %s", name, ep.kind, want))
			}
		}
	}
	for _, name := range slices.Sorted(maps.Keys(r.endpoints)) {
		if !declared[name] {
			out = append(out, fmt.Sprintf("%s is registered but not declared", name))
		}
	}
	return out
}

// Command registers h as method's endpoint, a command: it changes state, so it comes in a delivery,
// which takes effect once however often it is resent. Sent as a plain request, it gets
// ERROR_CODE_INVALID_ARGUMENT without reaching h. An error h returns that isn't an *Error leaves the
// delivery unhandled, so it comes again (connections.Handler). Otherwise as Query.
func Command[Req, Res proto.Message](r *Router, method string, h func(ctx context.Context, call Call, req Req) (Res, error)) {
	register(&r.table, method, command, nil, h)
}

// GuardedCommand registers h as method's endpoint, a command, whose deliveries guard runs (Router.Guard):
// guard gets the request and handle, the delivery's transaction, which h runs in, and holds what h needs
// held around it, calling handle at most once with ctx or one derived from it, which h gets. A request
// whose params aren't of type Req runs handle unguarded, for h's refusal. Otherwise as Command.
func GuardedCommand[Req, Res proto.Message](r *Router, method string, guard func(ctx context.Context, req Req, handle func(context.Context) error) error, h func(ctx context.Context, call Call, req Req) (Res, error)) {
	register(&r.table, method, command, guard, h)
}

// Query registers h as method's endpoint, a query: it is sent as a plain request and answered on its
// connection, since a late one, resent from the outbox, would be wrong by then. Sent in a delivery, it
// ends the connection unhandled, so nothing of the delivery is stored. h takes requests of type Req and
// answers with Res; a request whose params are of another type gets ERROR_CODE_INVALID_ARGUMENT without
// reaching h. An error h returns reaches the device: an *Error as it is, any other as
// ERROR_CODE_INTERNAL. Registering a method twice panics.
func Query[Req, Res proto.Message](r *Router, method string, h func(ctx context.Context, call Call, req Req) (Res, error)) {
	register(&r.table, method, query, nil, h)
}

func register[C any, Req, Res proto.Message](r *table[C], method string, k kind, guard func(context.Context, Req, func(context.Context) error) error, h func(ctx context.Context, call C, req Req) (Res, error)) {
	var zero Req
	var res Res
	parse := func(params *anypb.Any) (Req, error) {
		req := zero.ProtoReflect().New().Interface().(Req)
		if params != nil {
			if !params.MessageIs(req) {
				return req, Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%s takes %s, not %q", method, req.ProtoReflect().Descriptor().FullName(), clip(params.GetTypeUrl()))
			}
			if err := params.UnmarshalTo(req); err != nil {
				return req, Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%s: %v", method, err)
			}
		}
		return req, nil
	}
	ep := endpoint[C]{kind: k, request: zero.ProtoReflect().Descriptor().FullName(), response: res.ProtoReflect().Descriptor().FullName(), serve: func(ctx context.Context, call C, params *anypb.Any) (proto.Message, error) {
		req, err := parse(params)
		if err != nil {
			return nil, err
		}
		res, err := h(ctx, call, req)
		if err != nil && r.told != nil {
			err = r.told(err)
		}
		return res, err
	}}
	if guard != nil {
		ep.guard = func(ctx context.Context, params *anypb.Any, handle func(context.Context) error) error {
			req, err := parse(params)
			if err != nil {
				return handle(ctx)
			}
			return guard(ctx, req, handle)
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.endpoints[method]; ok {
		panic(fmt.Sprintf("appapi: method %s registered twice", method))
	}
	r.endpoints[method] = ep
}

// maxEcho bounds how much of what the device sent an error the router answers repeats: in a delivery,
// the answer is stored with the record that it was handled.
const maxEcho = 100

// maxRequestID bounds a request's id, in bytes, as a delivery's id is: a command's response repeats
// it and is stored with the record that the delivery was handled.
const maxRequestID = 64

// clip is s cut to maxEcho characters.
func clip(s string) string {
	n := 0
	for i := range s {
		if n == maxEcho {
			return s[:i] + "…"
		}
		n++
	}
	return s
}

// Serve is the connections.Handler that answers each Request with a Response. It ignores other
// messages, such as the one a device sends right after the handshake.
func (r *Router) Serve(ctx context.Context, c *connections.Conn, m *anypb.Any, delivery string) (proto.Message, error) {
	return r.serve(ctx, Call{Conn: c}, m, delivery)
}

func (r *table[C]) serve(ctx context.Context, call C, m *anypb.Any, delivery string) (proto.Message, error) {
	if !m.MessageIs((*appv1.Request)(nil)) {
		slog.Debug("ignoring a message that isn't a request", "type", m.GetTypeUrl())
		return nil, nil
	}
	var req appv1.Request
	if err := m.UnmarshalTo(&req); err != nil {
		return errorResponse("", &Error{Code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, Message: fmt.Sprintf("request: %v", err)}), nil
	}
	inDelivery := delivery != ""
	if len(req.GetId()) > maxRequestID {
		if inDelivery {
			// Ending the connection rolls the delivery back, so neither the reply nor the id is stored.
			return nil, fmt.Errorf("%w: a request id is at most %d bytes", channel.ErrRejected, maxRequestID)
		}
		return errorResponse("", &Error{Code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, Message: fmt.Sprintf("a request id is at most %d bytes", maxRequestID)}), nil
	}
	r.mu.RLock()
	ep, ok := r.endpoints[req.GetMethod()]
	r.mu.RUnlock()
	if !ok {
		return errorResponse(req.GetId(), unknownMethod(req.GetMethod())), nil
	}
	switch {
	case ep.kind == query && inDelivery:
		// Ending the connection rolls the delivery back, so neither the reply nor the id is stored.
		return nil, fmt.Errorf("%w: %s is a query, sent in a delivery", channel.ErrRejected, req.GetMethod())
	case ep.kind == command && !inDelivery:
		return errorResponse(req.GetId(), &Error{Code: appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, Message: fmt.Sprintf("%s is a command: send it in a delivery", req.GetMethod())}), nil
	}
	res, err := ep.serve(ctx, call, req.GetParams())
	if err == nil {
		var result *anypb.Any
		if result, err = anypb.New(res); err == nil {
			return &appv1.Response{Id: req.GetId(), Outcome: &appv1.Response_Result{Result: result}}, nil
		}
	}
	var e *Error
	switch {
	case errors.As(err, &e):
		return errorResponse(req.GetId(), e), nil
	case inDelivery:
		// Left unacknowledged, so it comes again rather than fail for good on what may be a passing
		// fault: a command may carry a comment.
		return nil, fmt.Errorf("%s: %w", req.GetMethod(), err)
	default:
		slog.Error("handling a request", "method", req.GetMethod(), "err", err)
		message := r.unexpected
		if message == "" {
			message = err.Error()
		}
		return errorResponse(req.GetId(), &Error{Code: appv1.ErrorCode_ERROR_CODE_INTERNAL, Message: message}), nil
	}
}

// Guard is the connections.Guard that runs a delivery of a GuardedCommand under its guard, and any other
// delivery's handle as it is, for Serve to answer.
func (r *Router) Guard(ctx context.Context, _ *connections.Conn, m *anypb.Any, handle func(context.Context) error) error {
	return r.runGuard(ctx, m, handle)
}

func (r *table[C]) runGuard(ctx context.Context, m *anypb.Any, handle func(context.Context) error) error {
	var req appv1.Request
	if !m.MessageIs(&req) || m.UnmarshalTo(&req) != nil || len(req.GetId()) > maxRequestID {
		return handle(ctx)
	}
	r.mu.RLock()
	ep, ok := r.endpoints[req.GetMethod()]
	r.mu.RUnlock()
	if !ok || ep.kind != command || ep.guard == nil {
		return handle(ctx)
	}
	return ep.guard(ctx, req.GetParams(), handle)
}

func unknownMethod(method string) *Error {
	return &Error{Code: appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD, Message: fmt.Sprintf("no method %q", clip(method))}
}

// Lacking is the endpoint of a method the protos declare before the instance serves it: it answers as
// a method no endpoint has, so the device hides the feature or says it needs a newer shit, while the
// declaration and the router stay the same set.
func Lacking[Req, Res proto.Message](method string) func(context.Context, Call, Req) (Res, error) {
	return func(context.Context, Call, Req) (Res, error) {
		var zero Res
		return zero, unknownMethod(method)
	}
}

func errorResponse(id string, e *Error) *appv1.Response {
	return &appv1.Response{Id: id, Outcome: &appv1.Response_Error{Error: &appv1.Error{Code: e.Code, Message: e.Message}}}
}

// Review is the scope of a review's events.
func Review(handle string) *appv1.Scope {
	return &appv1.Scope{Kind: &appv1.Scope_Review{Review: handle}}
}

// scopeKey is the registry's name for s.
func scopeKey(s *appv1.Scope) (string, error) {
	switch k := s.GetKind().(type) {
	case *appv1.Scope_Review:
		if k.Review != "" {
			return "review/" + k.Review, nil
		}
	}
	return "", fmt.Errorf("invalid scope %v", s)
}

// Bus sends events to the devices subscribed to their scope, and ends guests' access, through the registry of
// open connections. A subscription lasts as long as its connection.
type Bus struct {
	reg *connections.Registry
}

func NewBus(reg *connections.Registry) *Bus {
	return &Bus{reg: reg}
}

// Subscribe has c receive the events of scope.
func (b *Bus) Subscribe(c *connections.Conn, scope *appv1.Scope) error {
	key, err := scopeKey(scope)
	if err != nil {
		return err
	}
	c.Subscribe(key)
	return nil
}

// Unsubscribe undoes Subscribe.
func (b *Bus) Unsubscribe(c *connections.Conn, scope *appv1.Scope) error {
	key, err := scopeKey(scope)
	if err != nil {
		return err
	}
	c.Unsubscribe(key)
	return nil
}

// EndShare is connections.Registry.EndShare.
func (b *Bus) EndShare(ctx context.Context, review string) (bool, error) {
	return b.reg.EndShare(ctx, review)
}

// EndGuest is connections.Registry.EndGuest.
func (b *Bus) EndGuest(ctx context.Context, key []byte, review string) (bool, error) {
	return b.reg.EndGuest(ctx, key, review)
}

// CloseGuests is connections.Registry.CloseGuests.
func (b *Bus) CloseGuests(keys [][]byte) {
	b.reg.CloseGuests(keys)
}

// Emit sends payload as an event of scope, with revision, to every connection subscribed to scope,
// once the store transaction ctx carries commits, or now if it carries none. Events may be lost (a
// device reconnecting catches up by revision), so nothing waits for devices to receive them.
func (b *Bus) Emit(ctx context.Context, scope *appv1.Scope, revision uint64, payload proto.Message) error {
	key, err := scopeKey(scope)
	if err != nil {
		return err
	}
	p, err := anypb.New(payload)
	if err != nil {
		return err
	}
	b.reg.Broadcast(ctx, key, &appv1.Event{Scope: scope, Revision: revision, Payload: p})
	return nil
}

// guestScope is the registry's name for what one guest of a review follows: a scope of its own, since each
// guest's events are made for it.
func guestScope(handle string, g store.Guest) string {
	return "review/" + handle + "/guest/" + g.ID
}

// SubscribeGuest has c, a connection of the review's guest g, receive the events EmitToGuest sends g.
func (b *Bus) SubscribeGuest(c *connections.GuestConn, handle string, g store.Guest) {
	c.Subscribe(guestScope(handle, g))
}

// UnsubscribeGuest undoes SubscribeGuest.
func (b *Bus) UnsubscribeGuest(c *connections.GuestConn, handle string, g store.Guest) {
	c.Unsubscribe(guestScope(handle, g))
}

// EmitToGuest is Emit of an event of the review to its guest g alone, with a payload made for g. A nil one
// tells only the revision, so that g doesn't take the event for one it missed.
func (b *Bus) EmitToGuest(ctx context.Context, handle string, g store.Guest, revision uint64, payload proto.Message) error {
	ev := &appv1.Event{Scope: Review(handle), Revision: revision}
	if payload != nil {
		var err error
		if ev.Payload, err = anypb.New(payload); err != nil {
			return err
		}
	}
	b.reg.BroadcastToGuests(ctx, guestScope(handle, g), ev)
	return nil
}
