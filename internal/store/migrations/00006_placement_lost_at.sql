-- +goose Up

ALTER TABLE thread_placements ADD COLUMN lost_at INTEGER CHECK (lost_at IS NULL OR state = 'detached');
