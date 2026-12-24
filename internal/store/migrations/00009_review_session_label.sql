-- +goose Up

ALTER TABLE reviews ADD COLUMN session_label TEXT;

CREATE INDEX reviews_session_label ON reviews (session_label) WHERE session_label IS NOT NULL;
