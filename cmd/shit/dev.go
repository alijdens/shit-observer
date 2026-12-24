//go:build dev

package main

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"fmt"
	"io"

	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/store"
)

// Only dev builds have these commands: they pair a browser nobody confirmed where the agent runs, a
// shortcut a release must never have. Tests use them to connect
// a browser without going through `shit pair`.
func init() {
	staticKey := argDecl{name: "static-key", description: "the browser's public ECDH key, as a base64 uncompressed P-256 point (WebCrypto's raw export)"}
	commands = append(commands, command{name: "dev", summary: "development shortcuts, in dev builds only", sub: []command{
		{name: "pair", summary: "pair a browser by its static key, without confirming it", run: runDevPair,
			description: "Prints the paired browser's id, the instance key the browser pins, and the instance's id.",
			args:        []argDecl{staticKey, {name: "description", description: `what the browser is shown as; "dev browser" by default`, optional: true}},
			examples:    []example{{"shit dev pair BASE64KEY 'Test browser'", "pair the browser with that key as Test browser"}}},
		{name: "deliver", summary: "queue a text message for a browser, sent on its next connection", run: runDevDeliver,
			description: "Stores text, as a google.protobuf.StringValue, as a delivery to the browser, which the daemon sends on\n" +
				"the browser's next connection. Prints its id.",
			args:     []argDecl{staticKey, {name: "text", description: "the message"}},
			examples: []example{{"shit dev deliver BASE64KEY hello", "queue hello for the browser with that key"}}},
	}, examples: []example{{"shit dev pair BASE64KEY", "pair the browser with that key as a dev browser"}}})
}

func runDevPair(ctx context.Context, stdout io.Writer, v values) error {
	staticKey, err := devStaticKey(v)
	if err != nil {
		return err
	}
	description := v.arg("description")
	if description == "" {
		description = "dev browser"
	}
	st, err := devStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	b, err := st.PairBrowser(ctx, staticKey, description)
	if err != nil {
		return err
	}
	instance, err := st.InstanceKey(ctx)
	if err != nil {
		return err
	}
	pub := instance.PublicKey().Bytes()
	_, err = fmt.Fprintf(stdout, "browser id: %s\ninstance key: %s\ninstance id: %s\n", b.ID, base64.StdEncoding.EncodeToString(pub), channel.InstanceID(pub))
	return err
}

// runDevDeliver gives the instance something to send a browser, so the channel can be exercised both
// ways before the app sends browsers anything.
func runDevDeliver(ctx context.Context, stdout io.Writer, v values) error {
	staticKey, err := devStaticKey(v)
	if err != nil {
		return err
	}
	st, err := devStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	id, err := connections.Queue(ctx, st, staticKey, wrapperspb.String(v.arg("text")))
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, id)
	return err
}

// devStore opens the store the daemon uses; the daemon may have it open too, and SQLite lets both write.
func devStore(ctx context.Context) (*store.Store, error) {
	if path, other := daemonSocket(); other {
		return nil, fmt.Errorf("shit dev opens the default daemon's store, and SHIT_DAEMON names %s: unset it", path)
	}
	cfg, err := config.LoadDefault()
	if err != nil {
		return nil, err
	}
	return store.Open(ctx, store.Path(cfg.DataDir))
}

// devStaticKey is v's <static-key>, or a usage error saying what is wrong with it.
func devStaticKey(v values) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(v.arg("static-key"))
	if err == nil && len(b) != 65 {
		err = fmt.Errorf("%d bytes, want 65 (uncompressed)", len(b))
	}
	if err == nil {
		_, err = ecdh.P256().NewPublicKey(b)
	}
	if err != nil {
		return nil, v.usageError(fmt.Sprintf("static key: %v", err))
	}
	return b, nil
}
