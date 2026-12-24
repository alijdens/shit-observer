package main

import (
	"context"
	"database/sql"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/version"
)

// newerData sets up the test's environment with a database a newer shit, 9.9.9, migrated one past this
// binary's last migration, and returns the message the owner gets for it.
func newerData(t *testing.T) (env []string, message string) {
	t.Helper()
	env = setSocketEnv(t)
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	ctx := context.Background()
	st, err := store.Open(ctx, dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	db, err := sql.Open("sqlite", dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var known int64
	if err := db.QueryRow("SELECT MAX(version_id) FROM goose_db_version").Scan(&known); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)", known+1); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO applied_migrations (version, shit_version, applied_at) VALUES (?, '9.9.9', 0)", known+1); err != nil {
		t.Fatal(err)
	}
	return env, newerDataMessage(&store.NewerSchemaError{Schema: known + 1, AppliedBy: "9.9.9", Known: known}, version.Version)
}

func TestNewerDataMessage(t *testing.T) {
	for _, tc := range []struct {
		appliedBy, backup, want string
	}{
		{appliedBy: "0.4.0", want: "this data was written by a newer shit (schema 6, by 0.4.0); this shit (0.3.2) knows up to schema 4.\n" +
			"  Install 0.4.0 or later,\n  or start over with `shit reset --only data`."},
		{want: "this data was written by a newer shit (schema 6); this shit (0.3.2) knows up to schema 4.\n" +
			"  Install a newer shit,\n  or start over with `shit reset --only data`."},
		{appliedBy: "0.4.0", backup: "/data/shit.db.schema-4.bak", want: "this data was written by a newer shit (schema 6, by 0.4.0); this shit (0.3.2) knows up to schema 4.\n" +
			"  Install 0.4.0 or later,\n" +
			"  or go back to the copy taken before the upgrade with `shit data restore` (loses what changed since),\n" +
			"  or start over with `shit reset --only data`."},
	} {
		if got := newerDataMessage(&store.NewerSchemaError{Schema: 6, AppliedBy: tc.appliedBy, Known: 4, Backup: tc.backup}, "0.3.2"); got != tc.want {
			t.Errorf("message applied by %q with copy %q = %q, want %q", tc.appliedBy, tc.backup, got, tc.want)
		}
	}
}

// A command that starts the daemon on newer data fails at once with the daemon's refusal, which the
// daemon wrote last in its log, without retrying.
func TestCommandOnNewerData(t *testing.T) {
	_, message := newerData(t)
	// The daemon the command starts is this test binary, which runs main with it.
	t.Setenv("SHIT_TEST_MAIN", "1")

	err := run(context.Background(), io.Discard, []string{"config"})
	if err == nil || err.Error() != message {
		t.Fatalf("config = %v, want the error %q", err, message)
	}
	logPath, err := daemonclient.LogPath()
	if err != nil {
		t.Fatal(err)
	}
	log, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix("\n"+string(log), "\n"+message+"\n") || strings.Count(string(log), message) != 1 {
		t.Errorf("daemon log = %q, want it to end with the message, written once", log)
	}
}

// `shit mcp` stays up on newer data, and its tool calls fail with the daemon's refusal.
func TestMCPOnNewerData(t *testing.T) {
	_, message := newerData(t)
	_, session := startMCP(t, t.TempDir(), nil)
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: "share_doc", Arguments: map[string]any{"path": "spec.md"}})
	if err != nil {
		t.Fatal(err)
	}
	if out := res.Content[0].(*mcp.TextContent).Text; !res.IsError || out != message {
		t.Errorf("share_doc = %q (error %v), want the error %q", out, res.IsError, message)
	}
}
