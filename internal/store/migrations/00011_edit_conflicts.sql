-- +goose Up

CREATE TEMP TABLE comments_copy AS SELECT * FROM comments;
CREATE TEMP TABLE thread_placements_copy AS SELECT * FROM thread_placements;
DROP TABLE comments;
DROP TABLE thread_placements;

CREATE TABLE threads_new (
    id                   INTEGER PRIMARY KEY,
    review_id            INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    kind                 TEXT    NOT NULL CHECK (kind IN ('comment', 'render_problem', 'edit_conflict')),
    anchor_version       INTEGER NOT NULL,
    anchor_start         INTEGER NOT NULL,
    anchor_end           INTEGER NOT NULL,
    anchor_quote         TEXT    NOT NULL,
    reporter_id          TEXT,
    reporter_description TEXT,
    created_at           INTEGER NOT NULL,
    resolved_at          INTEGER,
    resolved_by          TEXT CHECK (resolved_by IN ('owner', 'agent', 'device')),
    resolved_once        INTEGER NOT NULL DEFAULT 0 CHECK (resolved_once IN (0, 1)),
    conflict_base        TEXT,
    conflict_mine        TEXT,
    conflict_theirs      TEXT,
    picked_up_at         INTEGER,
    CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
    CHECK ((kind = 'render_problem') = (reporter_id IS NOT NULL)),
    CHECK ((reporter_id IS NULL) = (reporter_description IS NULL)),
    CHECK (resolved_by IS NOT 'device' OR kind = 'render_problem'),
    CHECK ((kind = 'edit_conflict') = (conflict_base IS NOT NULL)),
    CHECK ((conflict_base IS NULL) = (conflict_mine IS NULL) AND (conflict_base IS NULL) = (conflict_theirs IS NULL)),
    CHECK (picked_up_at IS NULL OR kind = 'edit_conflict')
);

INSERT INTO threads_new (id, review_id, kind, anchor_version, anchor_start, anchor_end, anchor_quote, reporter_id,
                         reporter_description, created_at, resolved_at, resolved_by, resolved_once)
SELECT id, review_id, kind, anchor_version, anchor_start, anchor_end, anchor_quote, reporter_id,
       reporter_description, created_at, resolved_at, resolved_by, resolved_once
FROM threads;
DROP TABLE threads;
ALTER TABLE threads_new RENAME TO threads;

CREATE INDEX threads_review_id ON threads (review_id);

CREATE TABLE thread_placements (
    thread_id   INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    doc_version INTEGER NOT NULL,
    range_start INTEGER,
    range_end   INTEGER,
    state       TEXT    NOT NULL CHECK (state IN ('unchanged', 'edited', 'rewritten', 'moved', 'detached')),
    lost_at     INTEGER CHECK (lost_at IS NULL OR state = 'detached'),
    PRIMARY KEY (thread_id, doc_version),
    CHECK ((range_start IS NULL) = (state = 'detached')),
    CHECK ((range_start IS NULL) = (range_end IS NULL))
);

INSERT INTO thread_placements (thread_id, doc_version, range_start, range_end, state, lost_at)
SELECT thread_id, doc_version, range_start, range_end, state, lost_at FROM thread_placements_copy;
DROP TABLE thread_placements_copy;

CREATE TABLE comments (
    id                 INTEGER PRIMARY KEY,
    thread_id          INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    author             TEXT    NOT NULL CHECK (author IN ('owner', 'agent', 'device')),
    body               TEXT    NOT NULL,
    created_at         INTEGER NOT NULL,
    picked_up_at       INTEGER,
    device_id          TEXT,
    device_description TEXT,
    CHECK (author != 'agent' OR picked_up_at IS NULL),
    CHECK ((author = 'device') = (device_id IS NOT NULL)),
    CHECK ((device_id IS NULL) = (device_description IS NULL))
);

INSERT INTO comments (id, thread_id, author, body, created_at, picked_up_at, device_id, device_description)
SELECT id, thread_id, author, body, created_at, picked_up_at, device_id, device_description FROM comments_copy;
DROP TABLE comments_copy;

CREATE INDEX comments_thread_id ON comments (thread_id);
