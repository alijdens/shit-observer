-- +goose Up

ALTER TABLE reviews ADD COLUMN agent_name TEXT NOT NULL DEFAULT '';
