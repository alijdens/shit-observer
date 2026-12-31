package connections

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/channel"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Messages that must arrive travel as deliveries, acknowledged once persisted, resent on every new
// connection until then, and handled once.

// maxDeliveryID bounds the delivery ids a device may send, which the store keeps.
const maxDeliveryID = 64

// Deliver sends m to the browser whose static key is device as a delivery: it is stored until the
// device acknowledges it, sent on each of the device's connections now and on every new one until then,
// in the order Deliver was called, and the device handles it once. With the ctx a Handler got, it is
// stored with what the handler persists, and sent once that commits. It returns the delivery id.
func (r *Registry) Deliver(ctx context.Context, device []byte, m proto.Message) (string, error) {
	r.mu.Lock()
	open, st := r.open, r.st
	r.mu.Unlock()
	if !open {
		return "", ErrNotOpen
	}
	id, err := Queue(ctx, st, device, m)
	if err != nil {
		return "", err
	}
	st.OnCommit(ctx, func() {
		for _, c := range r.browserConns(device) {
			select {
			case c.kick <- struct{}{}:
			default:
			}
		}
	})
	return id, nil
}

// Queue stores m in st as a delivery to the browser whose static key is device, which a registry over
// st sends on the device's next connection; Deliver also sends it on the open ones. It returns the
// delivery id.
func Queue(ctx context.Context, st *store.Store, device []byte, m proto.Message) (string, error) {
	a, err := anypb.New(m)
	if err != nil {
		return "", err
	}
	b, err := proto.MarshalOptions{Deterministic: true}.Marshal(a)
	if err != nil {
		return "", err
	}
	id := rand.Text()
	if err := st.AddOutboundDelivery(ctx, device, id, b); err != nil {
		return "", err
	}
	return id, nil
}

// push sends c's device the deliveries it hasn't acknowledged: all of them once the connection opens,
// then each new one, until ctx ends or the connection does.
func (r *Registry) push(ctx context.Context, st *store.Store, c *link) {
	var after int64
	for {
		ds, err := st.OutboundDeliveries(ctx, []byte(c.peer.key), after)
		if err != nil {
			if ctx.Err() == nil {
				slog.Error("reading the deliveries to resend", "err", err)
				c.Close()
			}
			return
		}
		for _, d := range ds {
			var a anypb.Any
			if err := proto.Unmarshal(d.Message, &a); err != nil {
				slog.Error("reading a delivery to resend", "id", d.ID, "err", err)
				c.Close()
				return
			}
			if err := c.Send(ctx, &channelv1.Delivery{Id: d.ID, Message: &a}); err != nil {
				return
			}
			after = d.Seq
		}
		select {
		case <-c.kick:
		case <-ctx.Done():
			return
		}
	}
}

// receive handles a message c's device sent: a delivery, an acknowledgement of one, or another
// message, which goes straight to the handler, its reply back to the device.
func (r *Registry) receive(ctx context.Context, st *store.Store, c *link, m *anypb.Any) error {
	if c.messageTurn != nil {
		if err := c.messageTurn(ctx); err != nil {
			return err
		}
	}
	switch {
	case m.MessageIs((*channelv1.Delivery)(nil)):
		var d channelv1.Delivery
		if err := m.UnmarshalTo(&d); err != nil {
			return fmt.Errorf("%w: delivery: %v", channel.ErrRejected, err)
		}
		return c.receiveDelivery(ctx, &d)
	case m.MessageIs((*channelv1.DeliveryAck)(nil)):
		var a channelv1.DeliveryAck
		if err := m.UnmarshalTo(&a); err != nil {
			return fmt.Errorf("%w: delivery ack: %v", channel.ErrRejected, err)
		}
		if c.peer.guest {
			// Nothing was sent to it in a delivery: one of its key's is a paired browser's.
			return nil
		}
		return st.AckOutboundDelivery(ctx, []byte(c.peer.key), a.GetId())
	case c.handle == nil:
		return nil
	default:
		reply, err := c.handle(ctx, m, "")
		if err != nil || reply == nil {
			return err
		}
		return c.Send(ctx, reply)
	}
}

var errNoHandler = errors.New("no handler persists deliveries")

// receiveDelivery has the handler persist d's message, once the device's turn comes, unless the
// device's delivery with d's id was handled already, then acknowledges it with the handler's reply.
func (c *link) receiveDelivery(ctx context.Context, d *channelv1.Delivery) error {
	id := d.GetId()
	if id == "" || len(id) > maxDeliveryID || d.GetMessage() == nil {
		return fmt.Errorf("%w: a delivery needs an id of 1 to %d bytes and a message", channel.ErrRejected, maxDeliveryID)
	}
	sender := []byte(c.peer.key)
	if c.handle == nil {
		return errNoHandler
	}
	// A resend, or another tab's copy, is only acknowledged, so it takes no command's turn. handleDelivery
	// checks again: copies arriving together on several connections may each take one.
	handled, err := c.deliveryHandled(ctx, sender, id)
	if err != nil {
		return err
	}
	if !handled {
		if err := c.commandTurn(ctx); err != nil {
			return err
		}
	}
	var raw []byte
	handle := func(ctx context.Context) error {
		var err error
		raw, _, err = c.handleDelivery(ctx, sender, id, func(ctx context.Context) ([]byte, error) {
			reply, err := c.handle(ctx, d.GetMessage(), id)
			if err != nil || reply == nil {
				return nil, err
			}
			a, err := anypb.New(reply)
			if err != nil {
				return nil, err
			}
			return proto.MarshalOptions{Deterministic: true}.Marshal(a)
		})
		return err
	}
	// Copies arriving together may each reach the guard; the later one finds the delivery handled.
	if handled || c.guard == nil {
		err = handle(ctx)
	} else {
		err = c.guard(ctx, d.GetMessage(), handle)
	}
	if err != nil {
		return err
	}
	ack := &channelv1.DeliveryAck{Id: id}
	if raw != nil {
		ack.Reply = &anypb.Any{}
		if err := proto.Unmarshal(raw, ack.Reply); err != nil {
			return fmt.Errorf("reading the reply to delivery %s: %w", id, err)
		}
	}
	return c.Send(ctx, ack)
}
