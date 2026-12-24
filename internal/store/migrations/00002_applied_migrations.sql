-- +goose Up

CREATE TABLE applied_migrations (
    version      INTEGER PRIMARY KEY,
    shit_version TEXT    NOT NULL,
    applied_at   INTEGER NOT NULL
);
