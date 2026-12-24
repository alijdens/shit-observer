-- +goose Up

CREATE TABLE doc_versions_new (
    review_id          INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    version            INTEGER NOT NULL,
    hash               TEXT    NOT NULL,
    recorded_at        INTEGER NOT NULL,
    author             TEXT    NOT NULL CHECK (author IN ('file', 'owner')),
    device_id          TEXT,
    device_description TEXT,
    PRIMARY KEY (review_id, version),
    FOREIGN KEY (review_id, hash) REFERENCES doc_contents (review_id, hash) ON DELETE CASCADE,
    CHECK ((author = 'owner') = (device_id IS NOT NULL)),
    CHECK ((device_id IS NULL) = (device_description IS NULL))
);

INSERT INTO doc_versions_new (review_id, version, hash, recorded_at, author)
SELECT review_id, version, hash, recorded_at, 'file' FROM doc_versions;
DROP TABLE doc_versions;
ALTER TABLE doc_versions_new RENAME TO doc_versions;

CREATE TABLE doc_edits (
    id             INTEGER PRIMARY KEY,
    review_id      INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    before_version INTEGER NOT NULL,
    after_version  INTEGER NOT NULL,
    range_start    INTEGER NOT NULL,
    range_end      INTEGER NOT NULL,
    new_bytes      INTEGER NOT NULL,
    picked_up_at   INTEGER,
    told_at        INTEGER,
    UNIQUE (review_id, after_version),
    FOREIGN KEY (review_id, before_version) REFERENCES doc_versions (review_id, version) ON DELETE CASCADE,
    FOREIGN KEY (review_id, after_version) REFERENCES doc_versions (review_id, version) ON DELETE CASCADE,
    CHECK (before_version < after_version),
    CHECK (0 <= range_start AND range_start <= range_end),
    CHECK (new_bytes >= 0)
);
