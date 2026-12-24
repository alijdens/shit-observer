-- +goose Up

CREATE TABLE instance (
    id      INTEGER PRIMARY KEY CHECK (id = 1),
    key_ref TEXT
);

CREATE TABLE paired_browsers (
    id           TEXT    PRIMARY KEY,
    static_key   BLOB    NOT NULL UNIQUE,
    description  TEXT    NOT NULL,
    paired_at    INTEGER NOT NULL,
    last_seen_at INTEGER
);

CREATE TABLE reviews (
    id               INTEGER PRIMARY KEY,
    handle           TEXT    NOT NULL UNIQUE,
    root_dir         TEXT    NOT NULL,
    doc_path         TEXT    NOT NULL,
    agent_connection TEXT    NOT NULL,
    created_at       INTEGER NOT NULL,
    ended_at         INTEGER,
    last_used_at     INTEGER NOT NULL,
    revision         INTEGER NOT NULL DEFAULT 0,
    listening        BOOLEAN NOT NULL DEFAULT FALSE,
    agent_warning    TEXT    NOT NULL DEFAULT '',
    doc_unavailable  TEXT
);

CREATE INDEX reviews_last_used_at ON reviews (last_used_at);

CREATE TABLE doc_contents (
    review_id INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    hash      TEXT    NOT NULL,
    content   BLOB    NOT NULL,
    PRIMARY KEY (review_id, hash)
);

CREATE TABLE doc_versions (
    review_id   INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    hash        TEXT    NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (review_id, version),
    FOREIGN KEY (review_id, hash) REFERENCES doc_contents (review_id, hash) ON DELETE CASCADE
);

CREATE TABLE review_events (
    review_id INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    revision  INTEGER NOT NULL,
    payload   BLOB    NOT NULL,
    PRIMARY KEY (review_id, revision)
);

CREATE TABLE threads (
    id             INTEGER PRIMARY KEY,
    review_id      INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    anchor_version INTEGER NOT NULL,
    anchor_start   INTEGER NOT NULL,
    anchor_end     INTEGER NOT NULL,
    anchor_quote   TEXT    NOT NULL,
    created_at     INTEGER NOT NULL,
    resolved_at    INTEGER,
    resolved_by    TEXT CHECK (resolved_by IN ('owner', 'agent')),
    CHECK ((resolved_at IS NULL) = (resolved_by IS NULL))
);

CREATE INDEX threads_review_id ON threads (review_id);

CREATE TABLE thread_placements (
    thread_id   INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    doc_version INTEGER NOT NULL,
    range_start INTEGER,
    range_end   INTEGER,
    state       TEXT    NOT NULL CHECK (state IN ('unchanged', 'edited', 'rewritten', 'moved', 'detached')),
    PRIMARY KEY (thread_id, doc_version),
    CHECK ((range_start IS NULL) = (state = 'detached')),
    CHECK ((range_start IS NULL) = (range_end IS NULL))
);

CREATE TABLE comments (
    id           INTEGER PRIMARY KEY,
    thread_id    INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    author       TEXT    NOT NULL CHECK (author IN ('owner', 'agent')),
    body         TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    picked_up_at INTEGER,
    CHECK (author = 'owner' OR picked_up_at IS NULL)
);

CREATE INDEX comments_thread_id ON comments (thread_id);

CREATE TABLE outbound_deliveries (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id TEXT    NOT NULL UNIQUE,
    device      BLOB    NOT NULL,
    message     BLOB    NOT NULL,
    created_at  INTEGER NOT NULL
);

CREATE INDEX outbound_deliveries_device ON outbound_deliveries (device, seq);

CREATE TABLE handled_deliveries (
    sender      BLOB    NOT NULL,
    delivery_id TEXT    NOT NULL,
    handled_at  INTEGER NOT NULL,
    reply       BLOB,
    PRIMARY KEY (sender, delivery_id)
);

CREATE INDEX handled_deliveries_handled_at ON handled_deliveries (handled_at);
