package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// buildCLI builds the CLI into dir with the extra go build flags, and returns its path.
func buildCLI(t *testing.T, dir, name string, flags ...string) string {
	t.Helper()
	out := filepath.Join(dir, name)
	cmd := exec.Command("go", append(append([]string{"build", "-o", out}, flags...), ".")...)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build %v: %v\n%s", flags, err, b)
	}
	return out
}

// TestDevCommandsOnlyInDevBuilds builds the CLI as a release does, and with the dev tag: only the dev
// build can pair a browser nobody confirmed, since no shortcut makes access wider.
func TestDevCommandsOnlyInDevBuilds(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the CLI twice")
	}
	dir := t.TempDir()
	release := buildCLI(t, dir, "shit")
	dev := buildCLI(t, dir, "shit-dev", "-tags", "dev")

	// The dev build shows these are what a release build would hold if it had the commands.
	markers := [][]byte{[]byte("main.runDevPair"), []byte("main.runDevDeliver")}
	for path, want := range map[string]bool{release: false, dev: true} {
		bin, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range markers {
			if got := bytes.Contains(bin, m); got != want {
				t.Errorf("%s holds %q: %v, want %v", filepath.Base(path), m, got, want)
			}
		}
	}

	ecdhKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	staticKey := base64.StdEncoding.EncodeToString(ecdhKey.PublicKey().Bytes())
	env := socketEnv(t)
	cli := func(path string, args ...string) (string, string, error) {
		cmd := exec.Command(path, args...)
		cmd.Env = append(os.Environ(), env...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		return stdout.String(), stderr.String(), err
	}

	pair := []string{"dev", "pair", staticKey, "Test browser"}
	_, stderr, err := cli(release, pair...)
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 2 || !strings.Contains(stderr, `unknown command "dev"`) {
		t.Errorf("release build: shit dev pair = %v %q, want an unknown command", err, stderr)
	}
	if _, err := os.Stat(dbPath(env)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the release build touched the database (%v)", err)
	}

	// They open the default daemon's store, which isn't the one SHIT_DAEMON's daemon uses.
	for _, args := range [][]string{pair, {"dev", "deliver", staticKey, "text"}} {
		cmd := exec.Command(dev, args...)
		cmd.Env = append(append(os.Environ(), env...), "SHIT_DAEMON=/tmp/elsewhere/daemon.sock")
		if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "SHIT_DAEMON names /tmp/elsewhere/daemon.sock: unset it") {
			t.Errorf("shit %s with SHIT_DAEMON = %v %q, want a refusal", args[:2], err, out)
		}
	}
	if _, err := os.Stat(dbPath(env)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("shit dev with SHIT_DAEMON touched the database (%v)", err)
	}

	stdout, stderr, err := cli(dev, pair...)
	if err != nil {
		t.Fatalf("dev build: shit dev pair = %v %q", err, stderr)
	}
	printed := devOutput(stdout)
	rawInstanceKey, err := base64.StdEncoding.DecodeString(printed["instance key"])
	if err != nil {
		t.Fatalf("instance key: %v (output %q)", err, stdout)
	}
	instanceKey, err := ecdh.P256().NewPublicKey(rawInstanceKey)
	if err != nil {
		t.Fatalf("instance key: %v (output %q)", err, stdout)
	}
	if want := channel.InstanceID(rawInstanceKey); printed["instance id"] != want {
		t.Errorf("instance id %q, want %q, the printed key's (output %q)", printed["instance id"], want, stdout)
	}

	// The browser can now open a channel to the instance.
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	st, err := store.Open(ctx, dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if b, err := st.PairedBrowser(ctx, ecdhKey.PublicKey().Bytes()); err != nil || b.ID != printed["browser id"] || b.Description != "Test browser" {
		t.Fatalf("paired browser %+v (%v), want the printed id and the description given", b, err)
	}
	reg := connections.New(nil)
	if err := reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	defer reg.Close(ctx)
	devT, instT := channeltest.Pipe()
	go reg.Serve(instT)
	if _, stderr, err := cli(dev, "dev", "deliver", staticKey, "from the instance"); err != nil {
		t.Fatalf("dev build: shit dev deliver = %v %q", err, stderr)
	}
	session, err := channel.Initiate(ctx, devT, ecdhKey, instanceKey)
	if err != nil {
		t.Fatalf("handshake with the paired key: %v", err)
	}
	// The instance pushes deliveries once the device's first message shows it is there.
	if err := session.Send(ctx, wrapperspb.String("from the device")); err != nil {
		t.Fatal(err)
	}
	m, err := session.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var d channelv1.Delivery
	var text wrapperspb.StringValue
	if err := m.UnmarshalTo(&d); err != nil {
		t.Fatalf("the instance sent %v, want the delivery: %v", m.GetTypeUrl(), err)
	}
	if err := d.GetMessage().UnmarshalTo(&text); err != nil || text.GetValue() != "from the instance" {
		t.Errorf("delivered %v (%v), want the text dev deliver queued", d.GetMessage(), err)
	}
}

// devOutput reads the "name: value" lines dev pair prints.
func devOutput(stdout string) map[string]string {
	printed := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(stdout), "\n") {
		k, v, _ := strings.Cut(line, ": ")
		printed[k] = v
	}
	return printed
}

// TestDevPairConcurrently runs several dev pair at once on a fresh database, as the browser tests'
// projects do: each pairs its browser, and all print the same instance key. The runs also open the
// store at the same time, so a failure comes from either race, creating the instance key or
// store.Open, and its stderr says which. Neither can be forced, so a pass doesn't prove they can't be lost.
func TestDevPairConcurrently(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the CLI")
	}
	dev := buildCLI(t, t.TempDir(), "shit-dev", "-tags", "dev")
	env := socketEnv(t)
	// Migrated first, as the browser tests' daemon does, since migrating isn't safe to run concurrently.
	st, err := store.Open(t.Context(), dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	var cmds []*exec.Cmd
	for range 8 {
		ecdhKey, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(dev, "dev", "pair", base64.StdEncoding.EncodeToString(ecdhKey.PublicKey().Bytes()))
		cmd.Env = append(os.Environ(), env...)
		cmds = append(cmds, cmd)
	}
	outs := make([][]byte, len(cmds))
	errs := make([]error, len(cmds))
	var wg sync.WaitGroup
	for i, cmd := range cmds {
		wg.Go(func() { outs[i], errs[i] = cmd.Output() })
	}
	wg.Wait()

	instanceKeys := map[string]bool{}
	for i, err := range errs {
		if err != nil {
			var stderr []byte
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				stderr = exit.Stderr
			}
			t.Fatalf("dev pair = %v %q, stderr %q", err, outs[i], stderr)
		}
		instanceKeys[devOutput(string(outs[i]))["instance key"]] = true
	}
	if len(instanceKeys) != 1 {
		t.Errorf("the runs printed instance keys %v, want one", instanceKeys)
	}
	st, err = store.Open(t.Context(), dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if bs, err := st.PairedBrowsers(t.Context()); err != nil || len(bs) != len(cmds) {
		t.Errorf("%d paired browsers (%v), want %d", len(bs), err, len(cmds))
	}
}
