-- +goose Up

-- guest_id is none once the guest is gone, with its share; the comment stays under the name it came with. sent_at and
-- sent_by say when and how a guest's comment was sent to the agent: until then it waits, and no agent picks it up.
CREATE TABLE comments_new (
    id                 INTEGER PRIMARY KEY,
    thread_id          INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    author             TEXT    NOT NULL CHECK (author IN ('owner', 'agent', 'device', 'guest')),
    body               TEXT    NOT NULL,
    created_at         INTEGER NOT NULL,
    picked_up_at       INTEGER,
    device_id          TEXT,
    device_description TEXT,
    guest_id           TEXT REFERENCES guests (id) ON DELETE SET NULL,
    guest_name         TEXT,
    sent_at            INTEGER,
    sent_by            TEXT CHECK (sent_by IN ('owner', 'arrival')),
    CHECK (author != 'agent' OR picked_up_at IS NULL),
    CHECK ((author = 'device') = (device_id IS NOT NULL)),
    CHECK ((device_id IS NULL) = (device_description IS NULL)),
    CHECK ((author = 'guest') = (guest_name IS NOT NULL)),
    CHECK (author = 'guest' OR (guest_id IS NULL AND sent_at IS NULL)),
    CHECK ((sent_at IS NULL) = (sent_by IS NULL)),
    CHECK (author != 'guest' OR picked_up_at IS NULL OR sent_at IS NOT NULL)
);

INSERT INTO comments_new (id, thread_id, author, body, created_at, picked_up_at, device_id, device_description)
SELECT id, thread_id, author, body, created_at, picked_up_at, device_id, device_description FROM comments;
DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;

CREATE INDEX comments_thread_id ON comments (thread_id);
CREATE INDEX comments_guest_id ON comments (guest_id);

-- The name they last commented under in any review, kept here since a comment is no guest's once its share ends.
ALTER TABLE always_let_in ADD COLUMN commented_as TEXT;
