package store

//go:generate go tool sqlc generate
//go:generate env SHIT_WRITE_SCHEMA_LOCK=1 go test -count=1 -run ^TestSchemaLock$ .
