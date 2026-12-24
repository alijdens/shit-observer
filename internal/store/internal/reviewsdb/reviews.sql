-- name: InsertReview :exec
INSERT INTO reviews (handle, root_dir, doc_path, agent_connection, agent_warning, agent_name, session_label, created_at, last_used_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetReview :one
SELECT * FROM reviews WHERE handle = ?;

-- name: TouchReview :exec
UPDATE reviews SET last_used_at = ? WHERE id = ?;

-- name: EndReview :execrows
UPDATE reviews SET ended_at = ? WHERE id = ? AND ended_at IS NULL;

-- name: ConnectReview :execrows
UPDATE reviews SET ended_at = NULL WHERE id = ? AND ended_at IS NOT NULL;

-- name: ListOpenReviewsOfAgent :many
SELECT handle FROM reviews WHERE agent_connection = ? AND ended_at IS NULL ORDER BY id;

-- name: ListOpenReviewsOfSession :many
SELECT handle FROM reviews WHERE session_label = ? AND ended_at IS NULL ORDER BY id;

-- name: SetSessionLabel :execrows
UPDATE reviews SET session_label = sqlc.narg(label) WHERE handle = sqlc.arg(handle);

-- name: ListAgentsWithOpenReviews :many
SELECT DISTINCT agent_connection FROM reviews WHERE ended_at IS NULL ORDER BY agent_connection;

-- name: DeleteReview :execrows
DELETE FROM reviews WHERE handle = ?;

-- name: DeleteReviewsUnusedSince :many
DELETE FROM reviews WHERE last_used_at < ?
RETURNING handle, revision;

-- name: NextReviewRevision :one
UPDATE reviews SET revision = revision + 1 WHERE id = ?
RETURNING revision;

-- name: InsertReviewEvent :exec
INSERT INTO review_events (review_id, revision, payload) VALUES (?, ?, ?);

-- name: DeleteReviewEventsUpTo :exec
DELETE FROM review_events WHERE review_id = ? AND revision <= ?;

-- name: ListReviewEventsAfter :many
SELECT revision, payload FROM review_events
WHERE review_id = ? AND revision > ?
ORDER BY revision;

-- name: SetReviewListening :execrows
UPDATE reviews SET listening = sqlc.arg(listening)
WHERE id = sqlc.arg(id) AND listening != sqlc.arg(listening);

-- name: ClearReviewsListening :many
UPDATE reviews SET listening = FALSE WHERE listening
RETURNING handle;

-- name: SetAgentWarning :many
UPDATE reviews SET agent_warning = sqlc.arg(warning)
WHERE agent_connection = sqlc.arg(agent_connection) AND ended_at IS NULL AND agent_warning != sqlc.arg(warning)
RETURNING handle;

-- name: ClearAgentWarnings :many
UPDATE reviews SET agent_warning = '' WHERE agent_warning != ''
RETURNING handle;

-- name: SetDocUnavailable :execrows
UPDATE reviews SET doc_unavailable = sqlc.narg(reason)
WHERE id = sqlc.arg(id) AND doc_unavailable IS NOT sqlc.narg(reason);

-- name: InsertDocContent :exec
INSERT INTO doc_contents (review_id, hash, content) VALUES (?, ?, ?)
ON CONFLICT (review_id, hash) DO NOTHING;

-- name: InsertDocVersion :exec
INSERT INTO doc_versions (review_id, file, version, hash, recorded_at, author, device_id, device_description) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- Versions are numbered per review, whatever their file.
-- name: LastReviewVersion :one
SELECT CAST(COALESCE(MAX(version), 0) AS INTEGER) FROM doc_versions WHERE review_id = ?;

-- name: LatestDocVersion :one
SELECT version, hash, recorded_at, author, device_id, device_description FROM doc_versions
WHERE review_id = ? AND file = ?
ORDER BY version DESC LIMIT 1;

-- name: PreviousDocVersion :one
SELECT CAST(COALESCE(MAX(version), 0) AS INTEGER) FROM doc_versions
WHERE review_id = ? AND file = ? AND version < ?;

-- name: ListDocVersions :many
SELECT version, hash, recorded_at, author, device_id, device_description FROM doc_versions
WHERE review_id = ? AND file = ?
ORDER BY version;

-- name: GetDocVersion :one
SELECT v.version, v.hash, v.recorded_at, v.author, v.device_id, v.device_description, c.content
FROM doc_versions v JOIN doc_contents c ON c.review_id = v.review_id AND c.hash = v.hash
WHERE v.review_id = ? AND v.file = ? AND v.version = ?;

-- name: InsertReviewFile :exec
INSERT INTO review_files (review_id, ordinal, path, real_path)
VALUES (sqlc.arg(review_id), (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM review_files WHERE review_id = sqlc.arg(review_id)), sqlc.arg(path), sqlc.arg(real_path))
ON CONFLICT (review_id, path) DO UPDATE SET real_path = excluded.real_path WHERE review_files.real_path IS NULL;

-- name: GetReviewFileByPath :one
SELECT ordinal, path, unavailable, real_path FROM review_files WHERE review_id = ? AND path = ?;

-- name: ReviewFileExists :one
SELECT EXISTS (SELECT 1 FROM review_files WHERE review_id = ? AND ordinal = ?);

-- name: ListReviewFiles :many
SELECT ordinal, path, unavailable, real_path FROM review_files WHERE review_id = ? ORDER BY ordinal;

-- name: SetFileUnavailable :execrows
UPDATE review_files SET unavailable = sqlc.narg(reason)
WHERE review_id = sqlc.arg(review_id) AND ordinal = sqlc.arg(ordinal) AND unavailable IS NOT sqlc.narg(reason);

-- Each content is stored once, so one the owner's versions share counts once.
-- name: OwnerVersionBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(c.content)), 0) AS INTEGER)
FROM doc_contents c
WHERE c.review_id = sqlc.arg(review_id)
  AND c.hash IN (SELECT v.hash FROM doc_versions v WHERE v.review_id = sqlc.arg(review_id) AND v.author = 'owner');

-- name: InsertDocEdit :one
INSERT INTO doc_edits (review_id, before_version, after_version, range_start, range_end, new_bytes)
VALUES (?, ?, ?, ?, ?, ?)
RETURNING id;

-- name: ListDocEdits :many
SELECT e.id, e.before_version, e.after_version, e.range_start, e.range_end, e.new_bytes, e.picked_up_at, e.told_at,
       v.recorded_at, v.device_id, v.device_description
FROM doc_edits e JOIN doc_versions v ON v.review_id = e.review_id AND v.version = e.after_version
WHERE e.review_id = ?
ORDER BY e.id;

-- name: ListDocEditsNotPickedUp :many
SELECT e.id, e.before_version, e.after_version, e.range_start, e.range_end, e.new_bytes, e.picked_up_at, e.told_at,
       v.recorded_at, v.device_id, v.device_description
FROM doc_edits e JOIN doc_versions v ON v.review_id = e.review_id AND v.version = e.after_version
WHERE e.review_id = ? AND e.picked_up_at IS NULL
ORDER BY e.id;

-- name: CountDocEditsUntold :one
SELECT COUNT(*) FROM doc_edits WHERE review_id = ? AND picked_up_at IS NULL AND told_at IS NULL;

-- name: CountDocEditsUnread :one
SELECT COUNT(*) FROM doc_edits WHERE review_id = ? AND picked_up_at IS NULL;

-- name: MarkDocEditPickedUp :execrows
UPDATE doc_edits SET picked_up_at = ?
WHERE id = sqlc.arg(id) AND review_id = sqlc.arg(review_id) AND picked_up_at IS NULL;

-- name: MarkDocEditsTold :execrows
UPDATE doc_edits SET told_at = ?
WHERE review_id = sqlc.arg(review_id) AND picked_up_at IS NULL AND told_at IS NULL;

-- name: DocEditBytes :one
SELECT CAST(COALESCE(SUM(new_bytes), 0) AS INTEGER) FROM doc_edits WHERE review_id = ?;
