-- +goose Up

-- state and lost_at are the passage's in doc_version, its file's latest version. The range is in placed_version,
-- the last version it was found in: a detached passage is searched for again from there.
CREATE TABLE passages (
    id             INTEGER PRIMARY KEY,
    review_id      INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    file           INTEGER NOT NULL,
    quote          TEXT    NOT NULL,
    doc_version    INTEGER NOT NULL,
    state          TEXT    NOT NULL CHECK (state IN ('unchanged', 'edited', 'rewritten', 'moved', 'detached')),
    lost_at        INTEGER CHECK (lost_at IS NULL OR state = 'detached'),
    placed_version INTEGER NOT NULL,
    range_start    INTEGER NOT NULL,
    range_end      INTEGER NOT NULL,
    CHECK ((placed_version = doc_version) = (state <> 'detached'))
);

CREATE INDEX passages_file ON passages (review_id, file);
