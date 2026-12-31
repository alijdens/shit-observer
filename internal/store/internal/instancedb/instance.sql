-- name: GetInstanceKeyRef :one
SELECT key_ref FROM instance WHERE id = 1;

-- name: SetInstanceKeyRef :exec
INSERT INTO instance (id, key_ref) VALUES (1, ?)
ON CONFLICT (id) DO UPDATE SET key_ref = excluded.key_ref;

-- name: UpsertPairedBrowser :one
INSERT INTO paired_browsers (id, static_key, description, paired_at) VALUES (?, ?, ?, ?)
ON CONFLICT (static_key) DO UPDATE SET description = excluded.description
RETURNING id, static_key, description, paired_at, last_seen_at;

-- name: GetPairedBrowserByKey :one
SELECT id, static_key, description, paired_at, last_seen_at FROM paired_browsers WHERE static_key = ?;

-- GetKeyHolder reads both of a key at once, so that one paired meanwhile is never seen as only a guest's. The
-- browser's columns are NULL unless it is paired.
-- name: GetKeyHolder :one
SELECT paired_browsers.id, paired_browsers.description, paired_browsers.paired_at, paired_browsers.last_seen_at,
    CAST(EXISTS (SELECT 1 FROM guests WHERE guests.static_key = sqlc.arg(static_key) AND standing = 'in') AS BOOLEAN) AS guest
FROM (SELECT 1) AS one LEFT JOIN paired_browsers ON paired_browsers.static_key = sqlc.arg(static_key);

-- name: ListPairedBrowsers :many
SELECT id, static_key, description, paired_at, last_seen_at FROM paired_browsers ORDER BY rowid;

-- name: SetPairedBrowserLastSeen :execrows
UPDATE paired_browsers SET last_seen_at = ? WHERE id = ?;

-- name: DeletePairedBrowser :one
DELETE FROM paired_browsers WHERE id = ?
RETURNING id, static_key, description, paired_at, last_seen_at;

-- name: DeletePairedBrowsers :many
DELETE FROM paired_browsers
RETURNING id, static_key, description, paired_at, last_seen_at;

-- name: UpsertPushSubscription :execrows
INSERT INTO push_subscriptions (browser_id, endpoint, p256dh, auth, updated_at)
SELECT id, @endpoint, @p256dh, @auth, @updated_at FROM paired_browsers WHERE id = @browser_id
ON CONFLICT (browser_id) DO UPDATE SET
    endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, updated_at = excluded.updated_at;

-- name: DeletePushSubscription :exec
DELETE FROM push_subscriptions WHERE browser_id = ?;

-- name: DeletePushSubscriptionsByEndpoint :execrows
DELETE FROM push_subscriptions WHERE endpoint = ?;

-- name: ListPushSubscriptions :many
SELECT browser_id, endpoint, p256dh, auth FROM push_subscriptions ORDER BY browser_id;
