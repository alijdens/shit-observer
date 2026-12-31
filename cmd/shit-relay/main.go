// Command shit-relay is the hosted relay: it serves the web app, and meets instances and the browsers
// that reach them by instance id, from the app's origin, and serves the landing site on a host of its own.
package main

import (
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/alijdens/shit-observer/internal/keptapps"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/version"
	"github.com/alijdens/shit-observer/internal/webserver"
	"github.com/alijdens/shit-observer/site"
	"github.com/alijdens/shit-observer/web"
	"github.com/alijdens/shit-observer/web/kept"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "new-push-key" {
		if err := newPushKey(os.Args[2:], os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, os.Args[1:], os.Stderr, nil)
	stop()
	switch {
	case errors.Is(err, flag.ErrHelp):
	case errors.Is(err, errUsage):
		os.Exit(2)
	case err != nil:
		os.Exit(1)
	}
}

var errUsage = errors.New("usage")

// newPushKey is `shit-relay new-push-key FILE`: it writes a new sender key to FILE, which mustn't exist,
// readable by its owner alone, for --push-key, and prints its public half.
func newPushKey(args []string, stdout io.Writer) error {
	if len(args) != 1 {
		return errors.New("usage: shit-relay new-push-key FILE")
	}
	key, err := relay.NewPushKey()
	if err != nil {
		return err
	}
	b, err := relay.MarshalPushKey(key)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(args[0], os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, base64.RawURLEncoding.EncodeToString(relay.PushPublicKey(key)))
	return err
}

type flags struct {
	listen           string
	appOrigin        string
	siteOrigin       string
	logFile          string
	behindCloudflare bool
	pushKey          string
	limits           relay.Limits
}

func parseFlags(args []string, stderr io.Writer) (flags, error) {
	f := flags{limits: relay.DefaultLimits()}
	fs := flag.NewFlagSet("shit-relay", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.StringVar(&f.listen, "listen", "127.0.0.1:7340", "`address` to listen on, unless systemd hands the relay a socket, or two named relay and health; port 0 picks a free port")
	fs.StringVar(&f.appOrigin, "app-origin", "", "`origin` the app is reached at, such as https://app.shit.observer, whose host is the app host (default http://<the bound address>)")
	fs.StringVar(&f.siteOrigin, "site-origin", "", "`origin` the landing site is reached at, such as https://shit.observer, whose host is the site host (default: no site)")
	fs.StringVar(&f.logFile, "log-file", "", "log `file`, rolled at 5 MiB with 3 older ones kept, with warnings and errors also on stderr (default stderr alone)")
	fs.BoolVar(&f.behindCloudflare, "behind-cloudflare", false, "take each client's IP from the CF-Connecting-IP header, as the relay is reached only through Cloudflare or a proxy that sets that header itself")
	fs.StringVar(&f.pushKey, "push-key", "", "sender key `file` the relay signs notifications with, made by shit-relay new-push-key (default: no notifications)")
	l := &f.limits
	fs.Int64Var(&l.ConnectionsPerIP, "connections-per-ip", l.ConnectionsPerIP, "connections an IP holds open; 0 for no limit")
	fs.Int64Var(&l.NewConnectionsPerIP, "new-connections-per-ip", l.NewConnectionsPerIP, "connections an IP opens a minute; 0 for no limit")
	fs.Int64Var(&l.PairingsPerIP, "pairings-per-ip", l.PairingsPerIP, "pairing connections an IP opens a minute; 0 for no limit")
	fs.Int64Var(&l.BrowsersPerInstance, "browsers-per-instance", l.BrowsersPerInstance, "channel connections open that an instance accepted; 0 for no limit")
	fs.Int64Var(&l.WaitingPerInstance, "waiting-per-instance", l.WaitingPerInstance, "channel connections waiting for an instance's answer; 0 for no limit")
	fs.Int64Var(&l.PairingsPerInstance, "pairings-per-instance", l.PairingsPerInstance, "pairing connections open that an instance accepted; 0 for no limit")
	fs.Int64Var(&l.PairingBytes, "pairing-bytes", l.PairingBytes, "bytes a pairing connection carries in all, both ways; 0 for no limit")
	fs.Int64Var(&l.JoinsPerIP, "joins-per-ip", l.JoinsPerIP, "joins an IP opens a minute; 0 for no limit")
	fs.Int64Var(&l.OpenJoinsPerIP, "open-joins-per-ip", l.OpenJoinsPerIP, "joins an IP holds open; 0 for no limit")
	fs.Int64Var(&l.JoinBytesPerIP, "join-bytes-per-ip", l.JoinBytesPerIP, "bytes copied a day for an IP's joins, a browser's or an instance's; 0 for no limit")
	fs.Int64Var(&l.JoinsPerInstance, "joins-per-instance", l.JoinsPerInstance, "joins open that an instance accepted; 0 for no limit")
	fs.Int64Var(&l.WaitingJoinsPerInstance, "waiting-joins-per-instance", l.WaitingJoinsPerInstance, "joins waiting for an instance's answer; 0 for no limit")
	fs.Int64Var(&l.JoinBytes, "join-bytes", l.JoinBytes, "bytes a join carries in all, both ways; 0 for no limit")
	fs.Int64Var(&l.BrowserMessage, "browser-message-bytes", l.BrowserMessage, "largest message from a browser, in bytes")
	fs.Int64Var(&l.InstanceMessage, "instance-message-bytes", l.InstanceMessage, "largest message from an instance, in bytes")
	fs.Int64Var(&l.BytesPerInstance, "bytes-per-instance", l.BytesPerInstance, "bytes copied a day to and from an instance's browsers; 0 for no limit")
	fs.Int64Var(&l.BytesPerIP, "bytes-per-ip", l.BytesPerIP, "bytes copied a day for an IP, a browser's or an instance's; 0 for no limit")
	fs.Int64Var(&l.PushesPerInstance, "pushes-per-instance", l.PushesPerInstance, "notifications an instance sends a minute; 0 for no limit")
	fs.Int64Var(&l.PushesPerIP, "pushes-per-ip", l.PushesPerIP, "notifications the instances registered from an IP send a minute; 0 for no limit")
	fs.Int64Var(&l.PushesPerRelay, "pushes-per-relay", l.PushesPerRelay, "notifications all instances send a minute; 0 for no limit")
	fs.Int64Var(&l.PushesInFlight, "pushes-in-flight", l.PushesInFlight, "posts to push services waiting for their answer; 0 for no limit")
	fs.Int64Var(&l.MaxConnections, "max-connections", l.MaxConnections, "WebSockets the relay holds open, a browser connection taking two, itself and its dial-back; 0 for no limit")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return f, err
		}
		return f, errUsage
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected argument %q\n", fs.Arg(0))
		fs.Usage()
		return f, errUsage
	}
	return f, nil
}

// run serves until ctx ends, logging any error it returns. listening, if not nil, gets the bound address
// once the relay serves.
func run(ctx context.Context, args []string, stderr io.Writer, listening func(net.Addr)) error {
	f, err := parseFlags(args, stderr)
	if err != nil {
		return err
	}
	logger, file, err := newLogger(stderr, f.logFile)
	if err != nil {
		slog.New(stderrHandler(stderr, slog.LevelWarn)).Error("can't open the log file", "err", err)
		return err
	}
	defer file.Close()
	slog.SetDefault(logger)
	if err := serve(ctx, f, listening); err != nil {
		slog.Error("relay stopped", "err", err)
		return err
	}
	return nil
}

// listeners are what the relay serves on: everything on main, and /health alone on health, nil unless
// systemd hands the relay a socket for it.
type listeners struct {
	main, health net.Listener
}

func (l listeners) close() {
	for _, ln := range []net.Listener{l.main, l.health} {
		if ln != nil {
			ln.Close()
		}
	}
}

// listen serves on the sockets systemd hands the relay, if it hands any, and on addr otherwise: one socket,
// whatever its name, or two named relay and health. systemd keeps them open across restarts, so
// connections made while no relay runs wait for the next one instead of failing, with no proxy in front
// to retry them.
func listen(addr string) (listeners, error) {
	pid, fds, names := os.Getenv("LISTEN_PID"), os.Getenv("LISTEN_FDS"), os.Getenv("LISTEN_FDNAMES")
	if pid != strconv.Itoa(os.Getpid()) {
		ln, err := net.Listen("tcp", addr)
		return listeners{main: ln}, err
	}
	// They're meant for this process alone, not for anything it starts.
	for _, v := range []string{"LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"} {
		os.Unsetenv(v)
	}
	// systemd's first socket is fd 3, after stdin, stdout and stderr, and the others follow it in the
	// order of their names.
	switch fds {
	case "1":
		ln, err := fileListener(3)
		return listeners{main: ln}, err
	case "2":
		n := strings.Split(names, ":")
		relayAt, healthAt := slices.Index(n, "relay"), slices.Index(n, "health")
		if len(n) != 2 || relayAt < 0 || healthAt < 0 {
			return listeners{}, fmt.Errorf("LISTEN_FDNAMES is %q: of two sockets, the relay wants one named relay, to serve everything on, and one named health, to serve /health alone on", names)
		}
		var l listeners
		var err error
		if l.main, err = fileListener(uintptr(3 + relayAt)); err != nil {
			return listeners{}, err
		}
		if l.health, err = fileListener(uintptr(3 + healthAt)); err != nil {
			l.close()
			return listeners{}, err
		}
		return l, nil
	}
	return listeners{}, fmt.Errorf("LISTEN_FDS is %q: systemd must hand the relay 1 socket, or 2 named relay and health", fds)
}

func fileListener(fd uintptr) (net.Listener, error) {
	file := os.NewFile(fd, "listener")
	defer file.Close()
	return net.FileListener(file)
}

// loadPushKey reads the sender key at path, or returns nil for no path: no notifications.
func loadPushKey(path string) (*ecdsa.PrivateKey, error) {
	if path == "" {
		return nil, nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("--push-key: %w", err)
	}
	k, err := relay.ParsePushKey(b)
	if err != nil {
		return nil, fmt.Errorf("--push-key %s: %w", path, err)
	}
	return k, nil
}

func serve(ctx context.Context, f flags, listening func(net.Addr)) error {
	pushKey, err := loadPushKey(f.pushKey)
	if err != nil {
		return err
	}
	ls, err := listen(f.listen)
	if err != nil {
		return err
	}
	serving := false
	defer func() {
		if !serving {
			ls.close()
		}
	}()
	// On a Unix socket a request has no address of its own, and the default origin would be a path.
	unix := ls.main.Addr().Network() == "unix"
	if unix && (!f.behindCloudflare || f.appOrigin == "") {
		return errors.New("on a Unix socket the relay takes each client's address from the tunnel's header and has no address of its own: give --behind-cloudflare and --app-origin")
	}
	origin := &url.URL{Scheme: "http", Host: ls.main.Addr().String()}
	if f.appOrigin != "" {
		if origin, err = url.Parse(f.appOrigin); err != nil {
			return fmt.Errorf("--app-origin: %w", err)
		}
	}
	ws, err := webserver.New(web.Dist())
	if err != nil {
		return err
	}
	keptLines, err := keep(ws)
	if err != nil {
		return err
	}
	if f.siteOrigin != "" {
		u, err := url.Parse(f.siteOrigin)
		if err == nil {
			err = ws.HandleSite(u, site.Dist())
		}
		if err != nil {
			return fmt.Errorf("--site-origin: %w", err)
		}
		ws.HandleDownloads(releases, version.Version)
	}
	totals := newTotals()
	r := relay.New(relay.Options{
		Observer: totals, Limits: f.limits, BehindCloudflare: f.behindCloudflare,
		PushKey: pushKey, AppOrigin: origin.String(),
	})
	var pub []byte
	if pushKey != nil {
		pub = relay.PushPublicKey(pushKey)
	}
	routes(ws, r, pub)
	h, err := ws.Handler(origin)
	if err != nil {
		return err
	}
	if unix {
		h = needsClientIP(h)
	}
	ws.Serve(ls.main, h)
	attrs := []any{"addr", ls.main.Addr().String()}
	if len(keptLines) > 0 {
		attrs = append(attrs, "kept_lines", strings.Join(keptLines, ", "))
	}
	if ls.health != nil {
		ws.Serve(ls.health, http.HandlerFunc(healthOnly))
		attrs = append(attrs, "health", ls.health.Addr().String())
	}
	serving = true
	slog.Info("relay listening", append(attrs, "version", version.Version, "commit", version.Commit, "notifications", pushKey != nil)...)
	if listening != nil {
		listening(ls.main.Addr())
	}

	tick := time.NewTicker(time.Hour)
	totals.logEvery(ctx, tick.C)
	tick.Stop()
	// Shutdown doesn't wait for upgraded connections, which the relay closes itself.
	r.Close()
	stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = ws.Stop(stopCtx)
	totals.log()
	return err
}

// releases is where the files of the public repo's GitHub releases are, the Makefile's RELEASE_DOWNLOADS: tests
// set their own.
var releases = "https://github.com/alijdens/shit-observer/releases/download"

// The kept apps' archives, and the clock the relay serves them by: tests set their own.
var (
	keptArchives = kept.Archives
	now          = time.Now
)

// keep serves the kept apps of replaced lines, each until keptapps.For after its line was replaced, by the
// relay's own clock, so one stops with no deploy; then its line is one the relay doesn't have.
// It returns the lines it serves, each with when it
// stops, so the log shows the stamp the build got. One whose time is over at start isn't held at all.
func keep(ws *webserver.Server) ([]string, error) {
	replaced, err := keptapps.ParseReplaced(keptapps.Replaced)
	if err != nil {
		return nil, err
	}
	archives, err := keptapps.ReadDir(keptArchives(), webserver.Line)
	if err != nil {
		return nil, fmt.Errorf("kept apps: %w", err)
	}
	var lines []string
	for _, a := range archives {
		until := keptapps.Until(replaced, a.Line)
		served := func() bool { return until.IsZero() || now().Before(until) }
		if !served() {
			continue
		}
		if err := ws.Keep(a.Line, a.App, served); err != nil {
			return nil, fmt.Errorf("kept apps: %s: %w", a.Name, err)
		}
		end := "for good"
		if !until.IsZero() {
			end = "until " + until.UTC().Format(time.RFC3339)
		}
		lines = append(lines, fmt.Sprintf("%d %s", a.Line, end))
	}
	return lines, nil
}

// routes serves the relay's endpoints, /health and the sender key pushKey, nil for none, beside the app.
// Instances send no Origin, so their endpoints are exempt from that check; browsers' upgrades still must
// come from the app.
func routes(ws *webserver.Server, r *relay.Relay, pushKey []byte) {
	h := r.Handler()
	ws.HandleForPrograms("/relay/register", h)
	ws.HandleForPrograms("/relay/accept/{token}", h)
	ws.Handle(webserver.ChannelPattern, h)
	ws.Handle(webserver.PairingPattern, h)
	ws.Handle(webserver.JoinPattern, h)
	// Any Host, for a health check on loopback, where it isn't the app's. It tells no more than the public
	// /health.
	ws.HandleAnyHost(webserver.HealthPattern, http.HandlerFunc(webserver.Health))
	ws.Handle(webserver.PushKeyPattern, webserver.PushKey(pushKey))
}

// healthOnly serves the health listener: /health, and 404 for anything else, since any local process
// can reach a loopback one.
func healthOnly(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/health" {
		http.NotFound(w, r)
		return
	}
	webserver.Health(w, r)
}

// needsClientIP refuses a request that has no client address in the tunnel's header. On a Unix socket a
// request has no address of its own, so without the header every such client would count against one.
func needsClientIP(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := relay.HeaderClientIP(r); !ok {
			http.Error(w, "no client address in "+relay.ClientIPHeader, http.StatusBadRequest)
			return
		}
		h.ServeHTTP(w, r)
	})
}
