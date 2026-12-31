-- name: InsertThread :one
INSERT INTO threads (review_id, file, kind, anchor_version, anchor_start, anchor_end, anchor_quote, reporter_id, reporter_description, created_at,
                     conflict_base, conflict_mine, conflict_theirs)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING id;

-- name: ListThreads :many
SELECT id, file, kind, anchor_version, anchor_start, anchor_end, anchor_quote, reporter_id, reporter_description, created_at, resolved_at, resolved_by, resolved_once,
       conflict_base, conflict_mine, conflict_theirs, picked_up_at
FROM threads WHERE review_id = ? AND file = ? ORDER BY id;

-- name: GetThread :one
SELECT id, file, kind, anchor_version, anchor_start, anchor_end, anchor_quote, reporter_id, reporter_description, created_at, resolved_at, resolved_by, resolved_once,
       conflict_base, conflict_mine, conflict_theirs, picked_up_at
FROM threads WHERE id = ? AND review_id = ?;

-- name: ListThreadComments :many
SELECT id, thread_id, author, body, created_at, picked_up_at, device_id, device_description,
       guest_id, guest_name, sent_at, sent_by
FROM comments WHERE thread_id = ?
ORDER BY id;

-- name: SetThreadResolved :execrows
UPDATE threads
SET resolved_at = sqlc.arg(resolved_at), resolved_by = sqlc.arg(resolved_by),
    resolved_once = MAX(resolved_once, sqlc.arg(resolved_at) IS NOT NULL)
WHERE id = sqlc.arg(id) AND review_id = sqlc.arg(review_id);

-- name: ThreadInReview :one
SELECT EXISTS (SELECT 1 FROM threads WHERE id = ? AND review_id = ?);

-- name: UpsertPlacement :exec
INSERT INTO thread_placements (thread_id, doc_version, range_start, range_end, state, lost_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (thread_id, doc_version) DO UPDATE
SET range_start = excluded.range_start, range_end = excluded.range_end, state = excluded.state,
    lost_at = excluded.lost_at;

-- name: ListPlacements :many
SELECT p.thread_id, p.doc_version, p.range_start, p.range_end, p.state, p.lost_at
FROM thread_placements p JOIN threads t ON t.id = p.thread_id
WHERE t.review_id = ? AND t.file = ? AND p.doc_version = ?
ORDER BY p.thread_id;

-- name: ListLastPlacements :many
SELECT t.id AS thread_id, t.anchor_quote, p.doc_version, p.range_start, p.range_end, p.state
FROM threads t
LEFT JOIN thread_placements p ON p.thread_id = t.id AND p.doc_version = (
    SELECT MAX(q.doc_version) FROM thread_placements q
    WHERE q.thread_id = t.id AND q.range_start IS NOT NULL AND q.doc_version < sqlc.arg(before)
)
WHERE t.review_id = sqlc.arg(review_id) AND t.file = sqlc.arg(file)
ORDER BY t.id;

-- name: InsertComment :one
INSERT INTO comments (thread_id, author, body, created_at, device_id, device_description, guest_id, guest_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
RETURNING id;

-- name: ListFileComments :many
SELECT c.id, c.thread_id, c.author, c.body, c.created_at, c.picked_up_at, c.device_id, c.device_description,
       c.guest_id, c.guest_name, c.sent_at, c.sent_by
FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE t.review_id = ? AND t.file = ?
ORDER BY c.id;

-- A guest's comment is the agent's to pick up once it is sent.
-- name: ListCommentsNotPickedUp :many
SELECT c.id, c.thread_id, c.author, c.body, c.created_at, c.picked_up_at, c.device_id, c.device_description,
       c.guest_id, c.guest_name, c.sent_at, c.sent_by
FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE t.review_id = ? AND (c.author IN ('owner', 'device') OR c.sent_at IS NOT NULL) AND c.picked_up_at IS NULL
ORDER BY c.id;

-- name: MarkCommentPickedUp :execrows
UPDATE comments SET picked_up_at = ?
WHERE comments.id = sqlc.arg(id) AND (author IN ('owner', 'device') OR sent_at IS NOT NULL) AND picked_up_at IS NULL
  AND thread_id IN (SELECT t.id FROM threads t WHERE t.review_id = sqlc.arg(review_id));

-- name: SendGuestComment :execrows
UPDATE comments SET sent_at = sqlc.arg(sent_at), sent_by = sqlc.arg(sent_by)
WHERE comments.id = sqlc.arg(id) AND author = 'guest' AND sent_at IS NULL
  AND thread_id IN (SELECT t.id FROM threads t WHERE t.review_id = sqlc.arg(review_id));

-- name: GuestCommentInReview :one
SELECT EXISTS (SELECT 1 FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE c.id = ? AND c.author = 'guest' AND t.review_id = ?);

-- name: CountWaitingComments :one
SELECT COUNT(*) FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE t.review_id = ? AND c.author = 'guest' AND c.sent_at IS NULL;

-- name: ListConflictsNotPickedUp :many
SELECT id FROM threads
WHERE review_id = ? AND kind = 'edit_conflict' AND picked_up_at IS NULL
ORDER BY id;

-- name: MarkConflictPickedUp :execrows
UPDATE threads SET picked_up_at = ?
WHERE id = sqlc.arg(id) AND review_id = sqlc.arg(review_id) AND kind = 'edit_conflict' AND picked_up_at IS NULL;

-- name: CountThreadComments :one
SELECT COUNT(CASE WHEN author = 'guest' THEN 1 END) AS from_guests, COUNT(CASE WHEN author <> 'guest' THEN 1 END) AS from_rest
FROM comments WHERE thread_id = ?;

-- name: CountReviewThreads :one
SELECT COUNT(*) FROM threads WHERE review_id = ?;

-- name: CountGuestThreads :one
SELECT COUNT(*) FROM threads t
WHERE t.review_id = ?
  AND (SELECT c.author FROM comments c WHERE c.thread_id = t.id ORDER BY c.id LIMIT 1) = 'guest';

-- A text's length cast as a blob is its UTF-8 bytes; as text it would be its characters.
-- name: DeviceCommentBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(CAST(c.body AS BLOB))), 0) AS INTEGER)
FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE t.review_id = ? AND c.author IN ('owner', 'device');

-- An edit conflict's quote is its theirs text, which DeviceConflictBytes counts.
-- name: DeviceQuoteBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(CAST(t.anchor_quote AS BLOB))), 0) AS INTEGER)
FROM threads t
WHERE t.review_id = ? AND t.kind <> 'edit_conflict'
  AND (SELECT c.author FROM comments c WHERE c.thread_id = t.id ORDER BY c.id LIMIT 1) IN ('owner', 'device');

-- name: GuestCommentBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(CAST(c.body AS BLOB)) + LENGTH(CAST(c.guest_name AS BLOB))), 0) AS INTEGER)
FROM comments c JOIN threads t ON t.id = c.thread_id
WHERE t.review_id = ? AND c.author = 'guest';

-- name: GuestQuoteBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(CAST(t.anchor_quote AS BLOB))), 0) AS INTEGER)
FROM threads t
WHERE t.review_id = ?
  AND (SELECT c.author FROM comments c WHERE c.thread_id = t.id ORDER BY c.id LIMIT 1) = 'guest';

-- name: ListLatestGuestNames :many
SELECT c.guest_id, c.guest_name FROM comments c
WHERE c.id IN (
    SELECT MAX(l.id) FROM comments l JOIN threads t ON t.id = l.thread_id
    WHERE t.review_id = ? AND l.guest_id IS NOT NULL
    GROUP BY l.guest_id
);

-- name: DeviceConflictBytes :one
SELECT CAST(COALESCE(SUM(LENGTH(CAST(conflict_base AS BLOB)) + LENGTH(CAST(conflict_mine AS BLOB))
                         + LENGTH(CAST(conflict_theirs AS BLOB))), 0) AS INTEGER)
FROM threads
WHERE review_id = ? AND kind = 'edit_conflict';

-- name: FindOpenRenderProblem :one
SELECT t.id FROM threads t JOIN thread_placements p ON p.thread_id = t.id
WHERE t.review_id = sqlc.arg(review_id) AND t.kind = 'render_problem' AND t.resolved_at IS NULL
  AND p.doc_version = sqlc.arg(doc_version) AND p.range_start = sqlc.arg(range_start) AND p.range_end = sqlc.arg(range_end)
ORDER BY t.id LIMIT 1;

-- name: InsertPassage :one
INSERT INTO passages (review_id, file, quote, doc_version, state, placed_version, range_start, range_end)
VALUES (sqlc.arg(review_id), sqlc.arg(file), sqlc.arg(quote), sqlc.arg(version), 'unchanged', sqlc.arg(version), sqlc.arg(range_start), sqlc.arg(range_end))
RETURNING id;

-- name: PlacePassage :execrows
UPDATE passages
SET doc_version = sqlc.arg(version), state = sqlc.arg(state), lost_at = NULL,
    placed_version = sqlc.arg(version), range_start = sqlc.arg(range_start), range_end = sqlc.arg(range_end)
WHERE id = sqlc.arg(id) AND review_id = sqlc.arg(review_id);

-- name: DetachPassage :execrows
UPDATE passages SET doc_version = sqlc.arg(version), state = 'detached', lost_at = sqlc.arg(lost_at)
WHERE id = sqlc.arg(id) AND review_id = sqlc.arg(review_id);

-- name: GetPassage :one
SELECT id, review_id, file, quote, doc_version, state, lost_at, placed_version, range_start, range_end
FROM passages WHERE id = ? AND review_id = ?;

-- name: ListPassages :many
SELECT id, review_id, file, quote, doc_version, state, lost_at, placed_version, range_start, range_end
FROM passages WHERE review_id = ? AND file = ? ORDER BY id;
