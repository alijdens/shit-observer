-- +goose Up

ALTER TABLE review_files ADD COLUMN real_path TEXT;
