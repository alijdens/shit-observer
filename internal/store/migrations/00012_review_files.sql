-- +goose Up

CREATE TABLE review_files (
    review_id   INTEGER NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
    ordinal     INTEGER NOT NULL CHECK (ordinal > 0),
    path        TEXT    NOT NULL,
    unavailable TEXT,
    PRIMARY KEY (review_id, ordinal),
    UNIQUE (review_id, path)
);

ALTER TABLE doc_versions ADD COLUMN file INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN file INTEGER NOT NULL DEFAULT 0;

CREATE INDEX doc_versions_file ON doc_versions (review_id, file, version);
