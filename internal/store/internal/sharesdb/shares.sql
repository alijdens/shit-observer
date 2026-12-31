-- name: InsertShare :exec
INSERT INTO shares (review_id, secret, link_id, created_at, doc_version)
SELECT sqlc.arg(review_id), sqlc.arg(secret), sqlc.arg(link_id), sqlc.arg(created_at),
    CAST(coalesce(max(version), 0) AS INTEGER)
FROM doc_versions WHERE doc_versions.review_id = sqlc.arg(review_id) AND file = 0;

-- name: GetShare :one
SELECT shares.* FROM shares JOIN reviews ON reviews.id = shares.review_id WHERE reviews.handle = ?;

-- name: GetShareByLinkID :one
SELECT sqlc.embed(shares), reviews.handle FROM shares JOIN reviews ON reviews.id = shares.review_id WHERE shares.link_id = ?;

-- name: ListSharedReviews :many
SELECT reviews.handle FROM shares JOIN reviews ON reviews.id = shares.review_id ORDER BY reviews.id;

-- name: ListShareSecrets :many
SELECT secret FROM shares;

-- name: DeleteShare :exec
DELETE FROM shares WHERE review_id = ?;

-- name: InsertGuest :one
INSERT INTO guests (id, review_id, static_key, name, standing, code, asked_at) VALUES (?, ?, ?, ?, 'waiting', ?, ?)
RETURNING *;

-- name: SetGuestStanding :one
UPDATE guests SET standing = ?, let_in_at = ? WHERE id = ?
RETURNING *;

-- name: SetGuestName :one
UPDATE guests SET name = ? WHERE id = ?
RETURNING *;

-- name: ListGuests :many
SELECT guests.* FROM guests JOIN reviews ON reviews.id = guests.review_id WHERE reviews.handle = ?
ORDER BY guests.asked_at, guests.rowid;

-- name: ListGuestsOfKey :many
SELECT sqlc.embed(guests), reviews.handle FROM guests JOIN reviews ON reviews.id = guests.review_id
WHERE guests.static_key = ? ORDER BY guests.review_id;

-- name: ListGuestKeysOfReviewsUnusedSince :many
SELECT reviews.handle, guests.static_key FROM guests JOIN reviews ON reviews.id = guests.review_id
WHERE reviews.last_used_at < ?;

-- name: GetGuestIn :one
SELECT guests.* FROM guests JOIN reviews ON reviews.id = guests.review_id
WHERE guests.static_key = ? AND reviews.handle = ? AND guests.standing = 'in';

-- name: ListReviewsGuestIsIn :many
SELECT reviews.handle FROM guests JOIN reviews ON reviews.id = guests.review_id
WHERE guests.static_key = ? AND guests.standing = 'in';

-- name: DeleteGuestsOfKey :execrows
DELETE FROM guests WHERE static_key = ?;

-- name: DeleteGuestOfKeyIn :execrows
DELETE FROM guests WHERE static_key = ? AND review_id = (SELECT id FROM reviews WHERE handle = ?);

-- name: UpsertAlwaysLetIn :one
INSERT INTO always_let_in (id, static_key, name, since, commented_as)
VALUES (sqlc.arg(id), sqlc.arg(static_key), sqlc.arg(name), sqlc.arg(since), (
    SELECT comments.guest_name FROM comments JOIN guests ON guests.id = comments.guest_id
    WHERE guests.static_key = sqlc.arg(static_key) ORDER BY comments.id DESC LIMIT 1
))
ON CONFLICT (static_key) DO UPDATE SET name = excluded.name
RETURNING *;

-- name: SetAlwaysLetInCommentedAs :exec
UPDATE always_let_in SET commented_as = ?
WHERE static_key = (SELECT guests.static_key FROM guests WHERE guests.id = sqlc.arg(guest));

-- name: DeleteAlwaysLetInOfKey :one
DELETE FROM always_let_in WHERE static_key = ? RETURNING *;

-- name: DeleteAlwaysLetIn :exec
DELETE FROM always_let_in;

-- name: ListAlwaysLetIn :many
SELECT * FROM always_let_in ORDER BY since, rowid;
