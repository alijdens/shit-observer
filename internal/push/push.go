// Package push keeps where each paired browser gets its notifications, and encrypts notifications to
// them: the instance writes and encrypts a notification, and the relay signs and sends it, so neither the
// relay nor the push service reads it. The subscriptions are in
// the store, one per paired browser, which a browser registers through the endpoints here.
package push

import (
	"context"
	"errors"

	"github.com/alijdens/shit-observer/internal/appapi"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// API serves the endpoints a browser registers its push subscription through.
type API struct {
	st func() *store.Store
}

// RegisterAPI registers the push subscription endpoints on r. st is the store, which they read when
// called.
func RegisterAPI(r *appapi.Router, st func() *store.Store) {
	a := &API{st: st}
	// Queries, never commands from the outbox: replayed after a newer request, one would undo it.
	appapi.Query(r, "RegisterPush", a.register)
	appapi.Query(r, "UnregisterPush", a.unregister)
}

// check refuses a request that didn't come on a device's connection, which names the device.
func check(call appapi.Call) error {
	if call.Conn == nil {
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, "only a device's connection has a push subscription")
	}
	return nil
}

// The device is always the connection's, never named in the request, so a device acts on its own
// subscription alone.
func (a *API) register(ctx context.Context, call appapi.Call, req *appv1.RegisterPushRequest) (*appv1.RegisterPushResponse, error) {
	if err := check(call); err != nil {
		return nil, err
	}
	err := a.st().SetPushSubscription(ctx, store.PushSubscription{
		Browser:  call.Conn.Browser().ID,
		Endpoint: req.GetEndpoint(),
		P256DH:   req.GetP256Dh(),
		Auth:     req.GetAuth(),
	})
	switch {
	case errors.Is(err, store.ErrInvalidPushSubscription):
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%v", err)
	case errors.Is(err, store.ErrNotFound):
		// Removed since the connection opened, which is about to close.
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, "this device is no longer paired")
	case err != nil:
		return nil, err
	}
	return &appv1.RegisterPushResponse{}, nil
}

func (a *API) unregister(ctx context.Context, call appapi.Call, _ *appv1.UnregisterPushRequest) (*appv1.UnregisterPushResponse, error) {
	if err := check(call); err != nil {
		return nil, err
	}
	if err := a.st().RemovePushSubscription(ctx, call.Conn.Browser().ID); err != nil {
		return nil, err
	}
	return &appv1.UnregisterPushResponse{}, nil
}
