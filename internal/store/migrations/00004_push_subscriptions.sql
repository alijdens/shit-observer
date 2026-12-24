-- +goose Up

CREATE TABLE push_subscriptions (
    browser_id TEXT    PRIMARY KEY REFERENCES paired_browsers (id) ON DELETE CASCADE,
    endpoint   TEXT    NOT NULL,
    p256dh     BLOB    NOT NULL,
    auth       BLOB    NOT NULL,
    updated_at INTEGER NOT NULL
);
