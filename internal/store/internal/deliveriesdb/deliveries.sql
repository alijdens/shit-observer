-- name: InsertOutboundDelivery :exec
INSERT INTO outbound_deliveries (delivery_id, device, message, created_at) VALUES (?, ?, ?, ?);

-- name: ListOutboundDeliveries :many
SELECT seq, delivery_id, message FROM outbound_deliveries
WHERE device = ? AND seq > ?
ORDER BY seq;

-- name: DeleteOutboundDelivery :exec
DELETE FROM outbound_deliveries WHERE device = ? AND delivery_id = ?;

-- name: DeleteOutboundDeliveriesTo :exec
DELETE FROM outbound_deliveries WHERE device = ?;

-- name: DeleteOutboundDeliveries :exec
DELETE FROM outbound_deliveries;

-- name: DeleteOutboundDeliveriesCreatedBefore :execrows
DELETE FROM outbound_deliveries WHERE created_at < ?;

-- name: HandledDelivery :one
SELECT reply FROM handled_deliveries WHERE sender = ? AND delivery_id = ?;

-- name: InsertHandledDelivery :exec
INSERT INTO handled_deliveries (sender, delivery_id, handled_at, reply) VALUES (?, ?, ?, ?);

-- name: DeleteDeliveriesHandledBefore :execrows
DELETE FROM handled_deliveries WHERE handled_at < ?;

-- name: HandledDeliverySenders :many
SELECT DISTINCT sender FROM handled_deliveries;

-- name: DeleteHandledDeliveriesPastLatest :execrows
DELETE FROM handled_deliveries WHERE handled_deliveries.sender = sqlc.arg(sender) AND rowid NOT IN (
    SELECT latest.rowid FROM handled_deliveries AS latest WHERE latest.sender = sqlc.arg(sender)
    ORDER BY latest.rowid DESC LIMIT sqlc.arg(kept)
);
