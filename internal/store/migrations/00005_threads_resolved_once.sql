-- +goose Up

ALTER TABLE threads ADD COLUMN resolved_once INTEGER NOT NULL DEFAULT 0 CHECK (resolved_once IN (0, 1));
UPDATE threads SET resolved_once = 1 WHERE resolved_at IS NOT NULL;
