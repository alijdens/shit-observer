package store

import (
	"context"
	"database/sql"
	"errors"

	"github.com/alijdens/shit-observer/internal/store/internal/deliveriesdb"
)

// The store keeps both ends of acknowledged delivery over the channel:
// what this instance sent devices and they haven't acknowledged, and which deliveries from
// devices it handled. Messages are opaque bytes here.

// HandledDeliveryLifetime is how long a handled delivery's id is remembered. A device resends what it
// sent on every connection until it is acknowledged, so only a device that stayed away this long
// could resend it after; by then a review nobody used is deleted (UnusedReviewLifetime).
const HandledDeliveryLifetime = UnusedReviewLifetime

// KeptHandledDeliveries is how many of a sender's latest handled deliveries are remembered, so a
// browser that keeps sending commands can't grow the record without bound within the lifetime. A
// browser resends only what it hasn't seen acknowledged, which is among the last it sent.
const KeptHandledDeliveries = 10_000

// WithKeptHandledDeliveries remembers n handled deliveries per sender instead of KeptHandledDeliveries.
func WithKeptHandledDeliveries(n int64) Option {
	return func(s *Store) { s.keptHandled = n }
}

// OutboundDelivery is a message this instance sent a device that the device hasn't acknowledged.
type OutboundDelivery struct {
	// Seq orders a device's deliveries in the order they were added.
	Seq     int64
	ID      string
	Message []byte
}

// AddOutboundDelivery records message, sent to device as delivery id, until the device acknowledges it.
// Within HandleDelivery's ctx it commits with the handler.
func (s *Store) AddOutboundDelivery(ctx context.Context, device []byte, id string, message []byte) error {
	return s.queries(ctx).deliveries.InsertOutboundDelivery(ctx, deliveriesdb.InsertOutboundDeliveryParams{
		DeliveryID: id,
		Device:     device,
		Message:    message,
		CreatedAt:  ms(s.now()),
	})
}

// OutboundDeliveries lists device's unacknowledged deliveries whose Seq is greater than after, in order.
func (s *Store) OutboundDeliveries(ctx context.Context, device []byte, after int64) ([]OutboundDelivery, error) {
	rows, err := s.queries(ctx).deliveries.ListOutboundDeliveries(ctx, deliveriesdb.ListOutboundDeliveriesParams{Device: device, Seq: after})
	if err != nil {
		return nil, err
	}
	out := make([]OutboundDelivery, len(rows))
	for i, r := range rows {
		out[i] = OutboundDelivery{Seq: r.Seq, ID: r.DeliveryID, Message: r.Message}
	}
	return out, nil
}

// AckOutboundDelivery forgets the delivery id sent to device, which acknowledged it. An id device wasn't
// sent, or already acknowledged, is ignored.
func (s *Store) AckOutboundDelivery(ctx context.Context, device []byte, id string) error {
	return s.queries(ctx).deliveries.DeleteOutboundDelivery(ctx, deliveriesdb.DeleteOutboundDeliveryParams{Device: device, DeliveryID: id})
}

// HandleDelivery runs handle for the delivery id from sender, unless it was handled already, and
// returns its reply, kept with the record that the delivery was handled, and whether it ran: a delivery
// handled already returns the reply it got then. Store calls handle makes with its ctx join one
// transaction with that record, so a delivery takes effect exactly once: both commit if handle returns
// no error, and neither otherwise. handle must not keep its ctx.
func (s *Store) HandleDelivery(ctx context.Context, sender []byte, id string, handle func(ctx context.Context) ([]byte, error)) (reply []byte, ran bool, err error) {
	err = s.inTx(ctx, func(ctx context.Context, q queries) error {
		var err error
		reply, err = q.deliveries.HandledDelivery(ctx, deliveriesdb.HandledDeliveryParams{Sender: sender, DeliveryID: id})
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if reply, err = handle(ctx); err != nil {
			return err
		}
		ran = true
		return q.deliveries.InsertHandledDelivery(ctx, deliveriesdb.InsertHandledDeliveryParams{Sender: sender, DeliveryID: id, HandledAt: ms(s.now()), Reply: reply})
	})
	if err != nil {
		return nil, false, err
	}
	return reply, ran, nil
}

// DeliveryHandled reports whether the delivery id from sender was handled, as HandleDelivery would
// find it.
func (s *Store) DeliveryHandled(ctx context.Context, sender []byte, id string) (bool, error) {
	_, err := s.queries(ctx).deliveries.HandledDelivery(ctx, deliveriesdb.HandledDeliveryParams{Sender: sender, DeliveryID: id})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// DeleteOldHandledDeliveries forgets the deliveries handled more than HandledDeliveryLifetime ago, and
// those of each sender past its latest KeptHandledDeliveries, and returns how many. A removed browser's
// are kept like any other's: paired again, it may resend one.
func (s *Store) DeleteOldHandledDeliveries(ctx context.Context) (int64, error) {
	q := s.queries(ctx)
	n, err := q.deliveries.DeleteDeliveriesHandledBefore(ctx, ms(s.now().Add(-HandledDeliveryLifetime)))
	if err != nil {
		return n, err
	}
	senders, err := q.deliveries.HandledDeliverySenders(ctx)
	if err != nil {
		return n, err
	}
	for _, sender := range senders {
		past, err := q.deliveries.DeleteHandledDeliveriesPastLatest(ctx, deliveriesdb.DeleteHandledDeliveriesPastLatestParams{Sender: sender, Kept: s.keptHandled})
		n += past
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// DeleteOldOutboundDeliveries forgets the deliveries added more than HandledDeliveryLifetime ago that
// their device hasn't acknowledged, and returns how many. A device away that long may never come back
// (revoked, or its browser storage cleared), and keeping them would grow the database without bound.
func (s *Store) DeleteOldOutboundDeliveries(ctx context.Context) (int64, error) {
	return s.queries(ctx).deliveries.DeleteOutboundDeliveriesCreatedBefore(ctx, ms(s.now().Add(-HandledDeliveryLifetime)))
}
