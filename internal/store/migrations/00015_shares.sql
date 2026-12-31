-- +goose Up

-- link_id is what the share's link names it by. doc_version is the shared doc's latest version when it was shared, 0
-- when it had none.
CREATE TABLE shares (
    review_id   INTEGER PRIMARY KEY REFERENCES reviews (id) ON DELETE CASCADE,
    secret      BLOB    NOT NULL,
    link_id     BLOB    NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL,
    doc_version INTEGER NOT NULL
);

-- id is the asking's, made anew at each one. The ids of guests and of always_let_in are random and start differently, so
-- neither is used again nor taken for the other.
CREATE TABLE guests (
    id         TEXT    PRIMARY KEY CHECK (id GLOB 'ask-?*'),
    review_id  INTEGER NOT NULL REFERENCES shares (review_id) ON DELETE CASCADE,
    static_key BLOB    NOT NULL,
    name       TEXT    NOT NULL,
    standing   TEXT    NOT NULL CHECK (standing IN ('waiting', 'in', 'denied')),
    code       TEXT    NOT NULL,
    asked_at   INTEGER NOT NULL,
    let_in_at  INTEGER,
    UNIQUE (review_id, static_key),
    UNIQUE (review_id, code),
    CHECK ((let_in_at IS NOT NULL) = (standing = 'in'))
);

CREATE INDEX guests_static_key ON guests (static_key);

CREATE TABLE always_let_in (
    id         TEXT    PRIMARY KEY CHECK (id GLOB 'always-?*'),
    static_key BLOB    NOT NULL UNIQUE,
    name       TEXT    NOT NULL,
    since      INTEGER NOT NULL
);

-- What guests' commands leave, apart from the paired browsers' handled_deliveries: a key can have been both.
CREATE TABLE guest_deliveries (
    seq         INTEGER PRIMARY KEY,
    sender      BLOB    NOT NULL,
    delivery_id TEXT    NOT NULL,
    reply       BLOB,
    UNIQUE (sender, delivery_id)
);

CREATE INDEX guest_deliveries_sender ON guest_deliveries (sender, seq);

-- A trigger, so that it holds however the guest goes: with its review and its share too, which SQLite deletes by the
-- foreign keys.
-- +goose StatementBegin
CREATE TRIGGER guest_deliveries_go_with_the_guest AFTER DELETE ON guests
WHEN NOT EXISTS (SELECT 1 FROM guests WHERE static_key = OLD.static_key)
BEGIN
    DELETE FROM guest_deliveries WHERE sender = OLD.static_key;
END;
-- +goose StatementEnd
