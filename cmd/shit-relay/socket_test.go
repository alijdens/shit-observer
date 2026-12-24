package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// TestMain lets a test run the relay's main as a subprocess, to hand it a socket as systemd does.
func TestMain(m *testing.M) {
	if os.Getenv("SHIT_TEST_MAIN") == "1" {
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// heldSocket is a loopback socket the test holds open, as systemd holds the relay's, and its address.
func heldSocket(t *testing.T) (*os.File, string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	file, err := ln.(*net.TCPListener).File()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file, ln.Addr().String()
}

// heldUnixSocket is a Unix socket the test holds open, as systemd holds the relay's, and its path.
func heldUnixSocket(t *testing.T) (*os.File, string) {
	t.Helper()
	path := filepath.Join(sockettest.TempDir(t), "relay.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	defer ln.Close()
	file, err := ln.(*net.UnixListener).File()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file, path
}

// startOn starts the relay in a process of its own, handing it socket as systemd does: as fd 3, with
// LISTEN_FDS=1 and LISTEN_PID set to the relay's pid, which sh's exec keeps. Its listen flag names an
// address nothing can listen on, so it serves only on the socket.
func startOn(t *testing.T, socket *os.File) *exec.Cmd {
	t.Helper()
	cmd, _ := command(t, []*os.File{socket}, "")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Kill()
		cmd.Wait()
	})
	return cmd
}

// command is the relay's command with sockets handed over as startOn hands one, named names in
// LISTEN_FDNAMES unless it's empty, and args after its listen flag. Its stderr is logged if the test fails.
func command(t *testing.T, sockets []*os.File, names string, args ...string) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()
	cmd := exec.Command("sh", append([]string{"-c", `LISTEN_PID=$$ exec "$0" "$@"`, os.Args[0], "--listen", "not-an-address"}, args...)...)
	cmd.Env = append(os.Environ(), "SHIT_TEST_MAIN=1", "LISTEN_FDS="+strconv.Itoa(len(sockets)))
	if names != "" {
		cmd.Env = append(cmd.Env, "LISTEN_FDNAMES="+names)
	}
	cmd.ExtraFiles = sockets
	stderr := &bytes.Buffer{}
	cmd.Stderr = stderr
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("the relay's stderr:\n%s", stderr.String())
		}
	})
	return cmd, stderr
}

// checkHealth reads resp as /health's answer, from this relay's version.
func checkHealth(t *testing.T, resp *http.Response) {
	t.Helper()
	defer resp.Body.Close()
	var got struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != http.StatusOK || got.Version != version.Version {
		t.Fatalf("GET /health = %d, %+v, %v; want 200 with version %q", resp.StatusCode, got, err, version.Version)
	}
}

// getHealth gets /health at addr on a connection of its own, which waits on the socket until a relay
// accepts it.
func getHealth(t *testing.T, addr string) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx(t), http.MethodGet, "http://"+addr+"/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	checkHealth(t, resp)
}

func TestAConnectionMadeDuringARestartWaitsForTheNextRelay(t *testing.T) {
	socket, addr := heldSocket(t)
	first := startOn(t, socket)
	if !t.Run("serves on the socket systemd hands it", func(t *testing.T) { getHealth(t, addr) }) {
		t.FailNow()
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	first.Wait()

	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial while no relay serves: %v", err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, "GET /health HTTP/1.1\r\nHost: "+addr+"\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	startOn(t, socket)
	// Only a guard against a hang: the read waits for the second relay to answer.
	conn.SetDeadline(time.Now().Add(10 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("the waiting connection got no answer: %v", err)
	}
	checkHealth(t, resp)
}

// runWithEnv runs the relay in this process, with LISTEN_PID, LISTEN_FDS and LISTEN_FDNAMES set to pid,
// fds and names, until it serves or fails.
func runWithEnv(t *testing.T, pid, fds, names string) (net.Addr, string, error) {
	t.Helper()
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	t.Setenv("LISTEN_PID", pid)
	t.Setenv("LISTEN_FDS", fds)
	t.Setenv("LISTEN_FDNAMES", names)
	c, cancel := context.WithCancel(context.Background())
	bound := make(chan net.Addr, 1)
	done := make(chan error, 1)
	var stderr bytes.Buffer
	go func() { done <- run(c, []string{"--listen", "127.0.0.1:0"}, &stderr, func(a net.Addr) { bound <- a }) }()
	select {
	case a := <-bound:
		t.Cleanup(func() { cancel(); <-done })
		return a, "", nil
	case err := <-done:
		cancel()
		return nil, stderr.String(), err
	}
}

// Both errors come before the relay touches a socket, so these tests run in this process, whose fds 3 and 4
// aren't sockets.
func TestListenFDSOtherThanOneOrTwoIsAnError(t *testing.T) {
	for _, fds := range []string{"", "0", "3"} {
		_, stderr, err := runWithEnv(t, strconv.Itoa(os.Getpid()), fds, "relay:health")
		if err == nil || !strings.Contains(err.Error(), "LISTEN_FDS") || !strings.Contains(stderr, "LISTEN_FDS") {
			t.Errorf("LISTEN_FDS=%q: run = %v, stderr %q; want an error naming LISTEN_FDS", fds, err, stderr)
		}
		for _, v := range []string{"LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"} {
			if _, set := os.LookupEnv(v); set {
				t.Errorf("LISTEN_FDS=%q: %s is still set, so what the relay starts would inherit it", fds, v)
			}
		}
	}
}

func TestTwoSocketsNamedOtherwiseAreAnError(t *testing.T) {
	for _, names := range []string{"", "relay", "relay:relay", "relay:other", "a:b", "relay:health:other"} {
		_, stderr, err := runWithEnv(t, strconv.Itoa(os.Getpid()), "2", names)
		if err == nil || !strings.Contains(stderr, "named relay") || !strings.Contains(stderr, "named health") {
			t.Errorf("LISTEN_FDNAMES=%q: run = %v, stderr %q; want an error naming relay and health", names, err, stderr)
		}
	}
}

// LISTEN_PID naming another process means the socket isn't the relay's, as when its parent was handed it.
func TestListensOnItsFlagWhenTheSocketIsForAnotherProcess(t *testing.T) {
	addr, stderr, err := runWithEnv(t, "1", "1", "")
	if err != nil {
		t.Fatalf("run: %v\n%s", err, stderr)
	}
	getHealth(t, addr.String())
}

// unixClient sends its requests to the Unix socket at path, whatever their URL's host.
func unixClient(path string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", path)
		},
	}}
}

// do sends method path to the app host through client, from clientIP in the tunnel's header unless it's
// empty.
func do(t *testing.T, client *http.Client, base, method, path, clientIP string) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx(t), method, base+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = appHost
	if clientIP != "" {
		req.Header.Set(relay.ClientIPHeader, clientIP)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// waitExit waits for cmd to exit, and fails the test if it hasn't within a bound.
func waitExit(t *testing.T, cmd *exec.Cmd, exited <-chan error) error {
	t.Helper()
	select {
	case err := <-exited:
		return err
	case <-time.After(10 * time.Second):
		cmd.Process.Kill()
		t.Fatal("the relay didn't exit")
		return nil
	}
}

// The tunnel's socket is handed over second, so the relay goes by the sockets' names, not their order.
func TestServesEverythingOnTheRelaySocketAndHealthAloneOnTheOther(t *testing.T) {
	health, healthAddr := heldSocket(t)
	tunnel, path := heldUnixSocket(t)
	cmd, _ := command(t, []*os.File{health, tunnel}, "health:relay", "--behind-cloudflare", "--app-origin", app, "--pairings-per-ip", "1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	t.Cleanup(func() { cmd.Process.Kill() })

	t.Run("the health socket answers /health", func(t *testing.T) { getHealth(t, healthAddr) })
	t.Run("the health socket answers nothing else", func(t *testing.T) {
		plain := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
		for _, r := range []struct{ method, path string }{
			{http.MethodPost, "/health"}, {http.MethodHead, "/health"}, {http.MethodGet, "/health/"},
			{http.MethodGet, "/"}, {http.MethodGet, "/push/key"}, {http.MethodGet, "/relay/register"},
		} {
			if resp := do(t, plain, "http://"+healthAddr, r.method, r.path, ""); resp.StatusCode != http.StatusNotFound {
				t.Errorf("%s %s on the health socket = %d, want 404", r.method, r.path, resp.StatusCode)
			}
		}
	})

	tunnelClient := unixClient(path)
	t.Run("the relay socket serves everything", func(t *testing.T) {
		checkHealth(t, do(t, tunnelClient, "http://"+appHost, http.MethodGet, "/health", "192.0.2.9"))
		if resp := do(t, tunnelClient, "http://"+appHost, http.MethodGet, "/push/key", "192.0.2.9"); resp.StatusCode != http.StatusOK {
			t.Errorf("GET /push/key on the relay socket = %d, want 200", resp.StatusCode)
		}
	})
	// Only the daemon says which instance it is: a page served by the relay learns none.
	t.Run("the relay socket says no instance", func(t *testing.T) {
		if resp := do(t, tunnelClient, "http://"+appHost, http.MethodGet, "/instance", "192.0.2.9"); resp.StatusCode != http.StatusNotFound {
			t.Errorf("GET /instance on the relay socket = %d, want 404", resp.StatusCode)
		}
	})
	t.Run("the relay socket refuses a request without a client address", func(t *testing.T) {
		for _, ip := range []string{"", "not-an-address"} {
			if resp := do(t, tunnelClient, "http://"+appHost, http.MethodGet, "/health", ip); resp.StatusCode != http.StatusBadRequest {
				t.Errorf("GET /health with %q in the header = %d, want 400", ip, resp.StatusCode)
			}
		}
	})
	t.Run("the relay socket counts each client by the header's address", func(t *testing.T) {
		_, id := newID(t)
		pair := func(ip string) relayv1.CloseCode {
			h := http.Header{}
			h.Set("Origin", app)
			h.Set(relay.ClientIPHeader, ip)
			c, _, err := websocket.Dial(ctx(t), "ws://"+appHost+"/i/"+id+"/pair/channel", &websocket.DialOptions{HTTPClient: tunnelClient, HTTPHeader: h})
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			return closeCode(t, c)
		}
		for _, step := range []struct {
			ip   string
			want relayv1.CloseCode
		}{
			{"192.0.2.1", relayv1.CloseCode_CLOSE_CODE_OFFLINE},
			{"192.0.2.1", relayv1.CloseCode_CLOSE_CODE_LIMITED},
			{"192.0.2.2", relayv1.CloseCode_CLOSE_CODE_OFFLINE},
		} {
			if got := pair(step.ip); got != step.want {
				t.Errorf("pairing from %s closed with %v, want %v", step.ip, got, step.want)
			}
		}
	})

	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := waitExit(t, cmd, exited); err != nil {
		t.Errorf("the relay stopped with %v, want a clean exit", err)
	}
}

func TestRefusesAUnixSocketWithoutTheTunnelsFlags(t *testing.T) {
	for _, args := range [][]string{{"--app-origin", app}, {"--behind-cloudflare"}} {
		tunnel, _ := heldUnixSocket(t)
		cmd, stderr := command(t, []*os.File{tunnel}, "", args...)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		exited := make(chan error, 1)
		go func() { exited <- cmd.Wait() }()
		if err := waitExit(t, cmd, exited); err == nil || !strings.Contains(stderr.String(), "give --behind-cloudflare and --app-origin") {
			t.Errorf("with %q: the relay exited with %v, stderr %q; want an error asking for both flags", args, err, stderr)
		}
	}
}
