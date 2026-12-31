// Package daemon runs the per-user daemon: the local API on its socket, and the parts that start and
// stop with it, registered as hooks.
package daemon

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/pairing"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
)

// stopTimeout bounds stopping: in-flight requests, then the hooks' Stop.
const stopTimeout = 10 * time.Second

// Hook is a part of the daemon that lives as long as it does, such as the store, the web server or the
// connections. Either function may be nil.
type Hook struct {
	Name string
	// Start runs before the API serves its first request, in registration order. Its ctx is canceled
	// when the daemon stops, so it may start work that lasts as long as the daemon.
	Start func(ctx context.Context) error
	// Stop runs after the API has stopped serving, in reverse registration order, for hooks whose Start
	// succeeded. Its ctx bounds how long stopping may take.
	Stop func(ctx context.Context) error
}

// Daemon serves the local API on a unix socket.
type Daemon struct {
	socketPath   string
	version      string
	hooks        []Hook
	config       *runConfig
	reviews      Reviews
	pairings     Pairings
	access       Access
	devices      Devices
	agents       Agents
	integrations Integrations
	relay        Relay
	channel      string
	updates      Updates
	// executable and other are the daemon's executable and whether it isn't the default daemon, which
	// the command line its texts give the agent reaches it with depends on.
	executable string
	other      bool
}

// Reviews serves the API's review operations.
type Reviews interface {
	Share(ctx context.Context, sh reviews.Share) (reviews.Shared, error)
	Wait(ctx context.Context, handle string) (reviews.Woken, error)
	AgentThreads(ctx context.Context, handle string, thread int64) (reviews.AgentRead, error)
	AgentFileComment(ctx context.Context, handle, file, quote, text string, line int) (reviews.AgentOpened, error)
	AgentReply(ctx context.Context, handle string, thread int64, text string) (reviews.AgentPosted, error)
	AgentResolve(ctx context.Context, handle string, thread int64) (reviews.Thread, error)
	Finish(ctx context.Context, handle string, discardWaiting bool) error
	ReviewAgent(ctx context.Context, handle string) (conn, warning string, err error)
	AgentListening(ctx context.Context, handle string) (bool, error)
	UnreadEdits(ctx context.Context, handle string) ([]reviews.AgentEdit, error)
	SetAgentWarning(ctx context.Context, conn, warning string) error
	LabelReview(ctx context.Context, handle, label string) error
	OpenSessionReviews(ctx context.Context, session string) ([]store.Review, error)
	EndSessionReviews(ctx context.Context, session string) error
}

// Pairings serves the API's pairing operations.
type Pairings interface {
	Create() (pairing.Offer, error)
	List() []pairing.OfferStatus
	Status(id string) (pairing.OfferStatus, error)
	Approve(ctx context.Context, ref pairing.Ref) (store.PairedBrowser, error)
	Deny(ref pairing.Ref) (pairing.Request, error)
	Ask(id string, d time.Duration) (pairing.Request, time.Time, error)
}

// WithPairings serves the pairing operations with p. Without it, they fail.
func WithPairings(p Pairings) Option {
	return func(d *Daemon) { d.pairings = p }
}

// Devices serves the API's operations on the paired browsers. Removing one closes its connections and ends all
// sharing.
type Devices interface {
	PairedBrowsers(ctx context.Context) ([]store.PairedBrowser, error)
	RemoveBrowser(ctx context.Context, id string) (connections.Removed, error)
	RemoveBrowsers(ctx context.Context) (connections.Removed, error)
}

// WithDevices serves the operations on the paired browsers with dv. Without it, they fail.
func WithDevices(dv Devices) Option {
	return func(d *Daemon) { d.devices = dv }
}

// Integrations sets up and refreshes the daemon's harness integrations.
type Integrations interface {
	Setup(ctx context.Context, harness, scope, dir string) (integrations.SetupResult, error)
	Undo(ctx context.Context) ([]integrations.Recorded, error)
	Status() integrations.RefreshStatus
}

// WithIntegrations serves the setup and undo operations with i, and reports its refreshes in the config.
// Without it, they fail and the config reports no refresh.
func WithIntegrations(i Integrations) Option {
	return func(d *Daemon) { d.integrations = i }
}

// Relay is the client of the relay that the config names, which browsers reach the daemon through.
type Relay interface {
	State() relay.ClientState
}

// WithRelay reports r's state in the config, when the config names a relay. Without it, the config
// reports the relay as not connected.
func WithRelay(r Relay) Option {
	return func(d *Daemon) { d.relay = r }
}

// Option configures New.
type Option func(*Daemon)

type runConfig struct {
	// cfg is the config the daemon started with, which keeps its data dir and transport while it runs.
	cfg       config.Config
	live      *config.Live
	isDefault bool
	port      func() int
}

// WithConfig runs the daemon with cfg's config: Run creates its data dir and holds a lock on it, and the
// config operations report and change cfg, with the web app's port from port, which it calls once the
// daemon serves. isDefault tells whether this is the default daemon. Without it, the config operations
// fail.
func WithConfig(cfg *config.Live, isDefault bool, port func() int) Option {
	return func(d *Daemon) { d.config = &runConfig{cfg: cfg.Config(), live: cfg, isDefault: isDefault, port: port} }
}

// WithReviews serves the review operations with r. Without it, they fail.
func WithReviews(r Reviews) Option {
	return func(d *Daemon) { d.reviews = r }
}

// WithExecutable has the texts the daemon gives the agent name the command line that reaches it: shit from
// PATH for the default daemon, isDefault, and exe with SHIT_DAEMON set for another. Without it, they name
// the default daemon's.
func WithExecutable(exe string, isDefault bool) Option {
	return func(d *Daemon) { d.executable, d.other = exe, !isDefault }
}

// command is the command line that reaches the daemon. Its socket alone doesn't tell the default daemon,
// whose integration reaches it with SHIT_DAEMON empty.
func (d *Daemon) command() string {
	if !d.other {
		return cmdline.Default
	}
	return cmdline.For(d.socketPath, d.executable)
}

// New returns a daemon that listens on socketPath and reports version through the API.
func New(socketPath, version string, opts ...Option) *Daemon {
	d := &Daemon{socketPath: socketPath, version: version}
	for _, o := range opts {
		o(d)
	}
	return d
}

// Register adds a hook. It is called before Run.
func (d *Daemon) Register(h Hook) {
	d.hooks = append(d.hooks, h)
}

var (
	// ErrAlreadyRunning is returned by Run when another daemon holds the socket's lock.
	ErrAlreadyRunning = errors.New("a daemon is already running")
	// ErrDataDirInUse is returned by Run when another daemon holds the data dir's lock.
	ErrDataDirInUse = errors.New("another daemon uses the data dir")
)

// Run serves the API until ctx is canceled or a client asks it to shut down, then stops cleanly. It
// refuses to start when the socket's directory can't be kept private to the current user, returns
// ErrAlreadyRunning when another daemon holds the socket's lock, and ErrDataDirInUse when another
// daemon holds its data dir's. It never stops on its own when idle.
func (d *Daemon) Run(ctx context.Context) error {
	if d.config != nil {
		for _, k := range d.config.cfg.Ignored {
			slog.Warn("ignoring a config key this version doesn't know", "file", d.config.cfg.File, "key", k)
		}
		// The socket of a daemon run with --config is in its data dir, which may not exist yet.
		if err := os.MkdirAll(d.config.cfg.DataDir, 0o700); err != nil {
			return fmt.Errorf("create data directory: %w", err)
		}
	}
	if err := socket.EnsurePrivateDir(filepath.Dir(d.socketPath)); err != nil {
		return err
	}
	lock, err := socket.TryLock(socket.LockPath(d.socketPath))
	if errors.Is(err, socket.ErrLocked) {
		return fmt.Errorf("%w on %s", ErrAlreadyRunning, d.socketPath)
	}
	if err != nil {
		return err
	}
	// Released after the socket is removed, so whoever takes it next finds no socket of ours.
	defer lock.Unlock()
	if d.config != nil {
		// Taken after the socket's lock, so of two daemons racing for one socket, the loser says so.
		dataLock, err := socket.TryLock(DataLockPath(d.config.cfg.DataDir))
		if errors.Is(err, socket.ErrLocked) {
			return fmt.Errorf("%w %s", ErrDataDirInUse, d.config.cfg.DataDir)
		}
		if err != nil {
			return err
		}
		defer dataLock.Unlock()
	}
	// Holding the lock, a socket already there is one a crashed daemon left.
	if err := removeStaleSocket(d.socketPath); err != nil {
		return err
	}
	ln, err := net.Listen("unix", d.socketPath)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", d.socketPath, err)
	}
	// Closing the listener removes the socket.
	defer ln.Close()
	// The directory already keeps others out; this keeps the socket private if it is ever moved.
	if err := os.Chmod(d.socketPath, 0o600); err != nil {
		return err
	}

	life, endLife := context.WithCancel(context.WithoutCancel(ctx))
	defer endLife()
	started, err := d.start(life)
	if err != nil {
		stopCtx, cancel := context.WithTimeout(context.Background(), stopTimeout)
		defer cancel()
		endLife()
		return errors.Join(err, stop(stopCtx, started))
	}

	shutdown := make(chan struct{}, 1)
	serving, stopServing := context.WithCancel(context.Background())
	defer stopServing()
	srv := &http.Server{
		Handler: handler(&server{
			version:      d.version,
			socket:       d.socketPath,
			config:       d.config,
			reviews:      d.reviews,
			pairings:     d.pairings,
			access:       d.access,
			devices:      d.devices,
			agents:       d.agents,
			integrations: d.integrations,
			relay:        d.relay,
			channel:      d.channel,
			updates:      d.updates,
			command:      d.command(),
			isDefault:    !d.other,
			serving:      serving,
			shutdown: func() {
				select {
				case shutdown <- struct{}{}:
				default:
				}
			},
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	// Shutdown waits for in-flight requests, which pending waits would hold up until stopTimeout.
	srv.RegisterOnShutdown(stopServing)
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ln) }()
	slog.Info("daemon listening", "socket", d.socketPath, "version", d.version)

	var runErr error
	select {
	case <-ctx.Done():
		slog.Info("daemon stopping", "reason", context.Cause(ctx))
	case <-shutdown:
		slog.Info("daemon stopping", "reason", "shutdown requested")
	case runErr = <-served:
		runErr = fmt.Errorf("serve: %w", runErr)
	}

	stopCtx, cancel := context.WithTimeout(context.Background(), stopTimeout)
	defer cancel()
	// Shutdown waits for in-flight requests, so a shutdown request gets its response.
	err = errors.Join(runErr, srv.Shutdown(stopCtx))
	endLife()
	err = errors.Join(err, stop(stopCtx, started))
	slog.Info("daemon stopped")
	return err
}

// DataLockPath is the lock file a running daemon holds in its data dir dataDir, so two daemons never
// share a database. It isn't the socket's lock, which is in the data dir too for a daemon run with --config.
func DataLockPath(dataDir string) string {
	return filepath.Join(dataDir, "data.lock")
}

// removeStaleSocket removes a socket at path. Anything else there is left for Listen to refuse.
func removeStaleSocket(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode().Type() != fs.ModeSocket {
		return nil
	}
	slog.Info("removing stale socket", "socket", path)
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("remove stale socket: %w", err)
	}
	return nil
}

// start runs the hooks' Start in order, and returns the hooks it started, up to the first failure.
func (d *Daemon) start(ctx context.Context) ([]Hook, error) {
	for i, h := range d.hooks {
		if h.Start == nil {
			continue
		}
		if err := h.Start(ctx); err != nil {
			return d.hooks[:i], fmt.Errorf("start %s: %w", h.Name, err)
		}
	}
	return d.hooks, nil
}

func stop(ctx context.Context, hooks []Hook) error {
	var errs []error
	for i := len(hooks) - 1; i >= 0; i-- {
		h := hooks[i]
		if h.Stop == nil {
			continue
		}
		if err := h.Stop(ctx); err != nil {
			errs = append(errs, fmt.Errorf("stop %s: %w", h.Name, err))
		}
	}
	return errors.Join(errs...)
}

type server struct {
	version      string
	socket       string
	config       *runConfig
	reviews      Reviews
	pairings     Pairings
	access       Access
	devices      Devices
	agents       Agents
	integrations Integrations
	relay        Relay
	channel      string
	updates      Updates
	// command is the command line that reaches the daemon (cmdline.For), and isDefault whether it is the
	// default daemon.
	command   string
	isDefault bool
	// serving is canceled once the daemon stops serving requests.
	serving  context.Context
	shutdown func()
}

// errNoReviews is the review operations' error on a daemon without WithReviews.
var errNoReviews = errors.New("review operations aren't served")

func (s *server) ShareDoc(ctx context.Context, req api.ShareDocRequestObject) (api.ShareDocResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	if s.agents == nil {
		return nil, errNoAgents
	}
	// A review is shared through a connection whose end the daemon follows, to end the review.
	var info agents.Info
	if conn := req.Body.AgentConnection; conn != "" {
		var ok bool
		if info, ok = s.agents.Info(conn); !ok {
			return api.ShareDoc404JSONResponse{UnknownAgentJSONResponse: unknownAgent(conn)}, nil
		}
	}
	// A share that can't say its session, as from a server that reads none from the call, is labelled
	// with the session its connection gave.
	label := info.Session
	if l := req.Body.SessionLabel; l != nil && *l != "" {
		label = *l
	}
	sh, err := s.reviews.Share(ctx, reviews.Share{
		WorkingDir:      req.Body.WorkingDir,
		Path:            req.Body.Path,
		AgentConnection: req.Body.AgentConnection,
		AgentWarning:    info.Warning(s.version, s.command),
		AgentName:       info.Name,
		SessionLabel:    label,
	})
	var refusal *reviews.Refusal
	if errors.As(err, &refusal) {
		return api.ShareDoc422JSONResponse{Message: refusal.Error()}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.ShareDoc201JSONResponse{Handle: sh.Handle, Link: sh.Link}, nil
}

var (
	errNoPairings = errors.New("pairing operations aren't served")
	errNoDevices  = errors.New("device operations aren't served")
)

func (s *server) CreatePairingOffer(context.Context, api.CreatePairingOfferRequestObject) (api.CreatePairingOfferResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	o, err := s.pairings.Create()
	if err != nil {
		return nil, err
	}
	return api.CreatePairingOffer201JSONResponse{Id: o.ID, Link: o.Link, ExpiresAt: o.ExpiresAt}, nil
}

func (s *server) ListPairingRequests(context.Context, api.ListPairingRequestsRequestObject) (api.ListPairingRequestsResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	offers := s.pairings.List()
	res := api.ListPairingRequests200JSONResponse{Offers: make([]api.PairingOfferStatus, len(offers))}
	for i, o := range offers {
		res.Offers[i] = offerStatus(o)
	}
	return res, nil
}

func (s *server) GetPairingOffer(_ context.Context, req api.GetPairingOfferRequestObject) (api.GetPairingOfferResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	o, err := s.pairings.Status(req.Id)
	if errors.Is(err, pairing.ErrNotFound) {
		return api.GetPairingOffer404Response{}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.GetPairingOffer200JSONResponse(offerStatus(o)), nil
}

func (s *server) ApprovePairing(ctx context.Context, req api.ApprovePairingRequestObject) (api.ApprovePairingResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	ref, err := pairingRef(req.Body)
	if err != nil {
		return api.ApprovePairing422JSONResponse{Message: err.Error()}, nil
	}
	b, err := s.pairings.Approve(ctx, ref)
	if errors.Is(err, pairing.ErrNoRequest) {
		return api.ApprovePairing404JSONResponse{Message: err.Error()}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.ApprovePairing200JSONResponse(device(b)), nil
}

func (s *server) DenyPairing(_ context.Context, req api.DenyPairingRequestObject) (api.DenyPairingResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	ref, err := pairingRef(req.Body)
	if err != nil {
		return api.DenyPairing422JSONResponse{Message: err.Error()}, nil
	}
	r, err := s.pairings.Deny(ref)
	if errors.Is(err, pairing.ErrNoRequest) {
		return api.DenyPairing404JSONResponse{Message: err.Error()}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.DenyPairing200JSONResponse(pairingRequest(r)), nil
}

func (s *server) AskPairing(_ context.Context, req api.AskPairingRequestObject) (api.AskPairingResponseObject, error) {
	if s.pairings == nil {
		return nil, errNoPairings
	}
	r, until, err := s.pairings.Ask(req.Body.Id, time.Duration(max(req.Body.ForMs, 1))*time.Millisecond)
	switch {
	case errors.Is(err, pairing.ErrNoRequest):
		return api.AskPairing404JSONResponse{Message: err.Error()}, nil
	case errors.Is(err, pairing.ErrAsked):
		return api.AskPairing409JSONResponse{Message: err.Error()}, nil
	case err != nil:
		return nil, err
	}
	return api.AskPairing200JSONResponse{Request: pairingRequest(r), Until: until}, nil
}

// pairingRef is the pending request body names, by its code or by its id.
func pairingRef(body *api.PairingRequestRef) (pairing.Ref, error) {
	var code, id string
	if body.Code != nil {
		code = *body.Code
	}
	if body.Id != nil {
		id = *body.Id
	}
	switch {
	case code != "" && id != "":
		return pairing.Ref{}, errors.New("name the pairing request by its code or by its id, not both")
	case code != "":
		return pairing.ByCode(code), nil
	case id != "":
		return pairing.ByID(id), nil
	default:
		return pairing.Ref{}, errors.New("name the pairing request by its code or by its id")
	}
}

func offerStatus(o pairing.OfferStatus) api.PairingOfferStatus {
	st := api.PairingOfferStatus{
		Id:        o.ID,
		State:     api.PairingOfferStatusState(o.State),
		ExpiresAt: o.ExpiresAt,
		Requests:  make([]api.PairingRequest, len(o.Requests)),
	}
	for i, r := range o.Requests {
		st.Requests[i] = pairingRequest(r)
	}
	if o.State == pairing.Approved {
		d := device(o.Paired)
		st.Paired = &d
	}
	return st
}

func pairingRequest(r pairing.Request) api.PairingRequest {
	return api.PairingRequest{Id: r.ID, Code: r.Code, Description: r.Description, Address: r.Host, RequestedAt: r.At}
}

func (s *server) ListDevices(ctx context.Context, _ api.ListDevicesRequestObject) (api.ListDevicesResponseObject, error) {
	if s.devices == nil {
		return nil, errNoDevices
	}
	bs, err := s.devices.PairedBrowsers(ctx)
	if err != nil {
		return nil, err
	}
	return api.ListDevices200JSONResponse(devices(bs)), nil
}

func (s *server) RevokeDevice(ctx context.Context, req api.RevokeDeviceRequestObject) (api.RevokeDeviceResponseObject, error) {
	if s.devices == nil {
		return nil, errNoDevices
	}
	removed, err := s.devices.RemoveBrowser(ctx, req.Id)
	if errors.Is(err, store.ErrNotFound) {
		return api.RevokeDevice404JSONResponse{Message: fmt.Sprintf("no paired browser with id %q", req.Id)}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.RevokeDevice200JSONResponse(revocation(removed)), nil
}

func (s *server) RevokeAllDevices(ctx context.Context, _ api.RevokeAllDevicesRequestObject) (api.RevokeAllDevicesResponseObject, error) {
	if s.devices == nil {
		return nil, errNoDevices
	}
	removed, err := s.devices.RemoveBrowsers(ctx)
	if err != nil {
		return nil, err
	}
	return api.RevokeAllDevices200JSONResponse(revocation(removed)), nil
}

func revocation(r connections.Removed) api.Revocation {
	return api.Revocation{
		Devices:         devices(r.Browsers).Devices,
		StoppedShares:   len(r.Sharing.Reviews),
		ForgottenGuests: len(r.Sharing.AlwaysLetIn),
	}
}

func devices(bs []store.PairedBrowser) api.Devices {
	ds := api.Devices{Devices: make([]api.Device, len(bs))}
	for i, b := range bs {
		ds.Devices[i] = device(b)
	}
	return ds
}

func device(b store.PairedBrowser) api.Device {
	d := api.Device{Id: b.ID, Description: b.Description, PairedAt: b.PairedAt}
	if !b.LastSeen.IsZero() {
		d.LastSeen = &b.LastSeen
	}
	return d
}

var errNoConfig = errors.New("the config operation isn't served")

func (s *server) GetConfig(context.Context, api.GetConfigRequestObject) (api.GetConfigResponseObject, error) {
	if s.config == nil {
		return nil, errNoConfig
	}
	cfg := s.config.cfg
	live := s.config.live.Config()
	// A setting written since the start makes the file one the daemon runs with.
	file := live.File
	res := api.GetConfig200JSONResponse{
		Default:              s.config.isDefault,
		File:                 file,
		FileFound:            file != "",
		RelaySet:             cfg.RelaySet,
		DataDir:              cfg.DataDir,
		Socket:               s.socket,
		Transport:            api.DaemonConfigTransportLoopback,
		UpdateCheck:          cfg.Update.Check,
		AgentMergesConflicts: live.Edits.AgentMergesConflicts,
		OwnerName:            live.Owner.Name,
		OwnerNameSet:         s.config.live.OwnerNameSet(),
		ApproveGuests:        live.Guests.Approve,
		SendGuestComments:    live.Guests.SendComments,
		Files: api.FilesConfig{
			Open:        append([]string{}, live.Files.Open...),
			Ask:         append([]string{}, live.Files.Ask...),
			OpenOutside: live.Files.OpenOutside,
			Allow:       append([]string{}, live.Files.Allow...),
		},
		Refresh:     api.IntegrationsRefresh{Setups: []api.RefreshedSetup{}},
		IgnoredKeys: append([]string{}, cfg.Ignored...),
	}
	if cfg.Relay == "" {
		port := s.config.port()
		res.Port = &port
	} else {
		res.Transport = api.DaemonConfigTransportRelay
		res.Relay = &api.RelayStatus{Url: cfg.Relay}
		if s.relay != nil {
			st := s.relay.State()
			res.Relay.Connected = st.Connected
			if st.Refusal != "" {
				res.Relay.Refusal = &st.Refusal
			}
		}
	}
	if s.integrations != nil {
		st := s.integrations.Status()
		res.Refresh = api.IntegrationsRefresh{Running: st.Running, Setups: refreshedSetups(st.Refreshed)}
		if st.Err != nil {
			msg := st.Err.Error()
			res.Refresh.Error = &msg
		}
	}
	// Only the default daemon runs without a file: it looked for one where config.LoadDefault does.
	if file == "" {
		path, err := config.DefaultPath()
		if err != nil {
			return nil, err
		}
		res.File = path
	}
	return res, nil
}

// SetRelay writes the key to the file the daemon read, or where it looks for one when it read none. The
// running daemon keeps its transport: the next start uses the key.
func (s *server) SetRelay(_ context.Context, req api.SetRelayRequestObject) (api.SetRelayResponseObject, error) {
	if s.config == nil {
		return nil, errNoConfig
	}
	path, err := s.config.live.SetRelay(req.Body.Relay)
	if err != nil {
		return api.SetRelay422JSONResponse{Message: err.Error()}, nil
	}
	return api.SetRelay200JSONResponse{File: path}, nil
}

// SetSetting writes a setting of either kind, the browser's or the terminal's, to the file the daemon
// read, or where it looks for one when it read none, and applies it at once.
func (s *server) SetSetting(_ context.Context, req api.SetSettingRequestObject) (api.SetSettingResponseObject, error) {
	if s.config == nil {
		return nil, errNoConfig
	}
	v, err := config.ParseSetting(req.Name, req.Body.Value)
	if err == nil {
		err = s.config.live.SetSetting(req.Name, v)
	}
	if err != nil {
		return api.SetSetting422JSONResponse{Message: err.Error()}, nil
	}
	path, err := s.config.live.Path()
	if err != nil {
		return nil, err
	}
	value, err := config.Literal(v)
	if err != nil {
		return nil, err
	}
	return api.SetSetting200JSONResponse{File: path, Value: value}, nil
}

var errNoIntegrations = errors.New("the setup operation isn't served")

func (s *server) SetupHarness(ctx context.Context, req api.SetupHarnessRequestObject) (api.SetupHarnessResponseObject, error) {
	if s.integrations == nil {
		return nil, errNoIntegrations
	}
	if !filepath.IsAbs(req.Body.Dir) {
		return api.SetupHarness422JSONResponse{Message: fmt.Sprintf("the directory %q isn't an absolute path", req.Body.Dir)}, nil
	}
	// A daemon that stops ends the harness's tooling rather than leave it running without the record's lock.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.serving, cancel)()
	scope := ""
	if req.Body.Scope != nil {
		scope = *req.Body.Scope
	}
	r, err := s.integrations.Setup(ctx, req.Harness, scope, req.Body.Dir)
	if err != nil && s.serving.Err() != nil {
		return api.SetupHarness422JSONResponse{Message: "the daemon stopped during the setup: run it again"}, nil
	}
	if errors.Is(err, integrations.ErrUnknownHarness) {
		return api.SetupHarness404JSONResponse{Message: err.Error()}, nil
	}
	if err != nil {
		return api.SetupHarness422JSONResponse{Message: err.Error()}, nil
	}
	notes := r.Notes
	if notes == nil {
		notes = []string{}
	}
	return api.SetupHarness200JSONResponse{
		Title:     r.Harness.Title(),
		Target:    target(r.Target),
		Version:   r.Version,
		Changed:   r.Changed,
		Notes:     notes,
		Refreshed: refreshedSetups(r.Refreshed),
	}, nil
}

func (s *server) UndoSetups(ctx context.Context, _ api.UndoSetupsRequestObject) (api.UndoSetupsResponseObject, error) {
	if s.integrations == nil {
		return nil, errNoIntegrations
	}
	// As for a setup: a daemon that stops ends the harness's tooling.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.serving, cancel)()
	done, err := s.integrations.Undo(ctx)
	if err != nil && s.serving.Err() != nil {
		return api.UndoSetups422JSONResponse{Message: "the daemon stopped while undoing the setups: run it again"}, nil
	}
	if err != nil {
		return api.UndoSetups422JSONResponse{Message: err.Error()}, nil
	}
	res := api.UndoSetups200JSONResponse{Setups: []api.UndoneSetup{}}
	for _, r := range done {
		u := api.UndoneSetup{Harness: r.Harness.Name(), Title: r.Harness.Title(), Target: target(r.Settings.Target())}
		if r.Err != nil {
			msg := r.Err.Error()
			u.Error = &msg
		}
		res.Setups = append(res.Setups, u)
	}
	return res, nil
}

func target(t integrations.Target) api.IntegrationTarget {
	res := api.IntegrationTarget{Plugin: t.Plugin, Scope: t.Scope}
	if t.Project != "" {
		res.Project = &t.Project
	}
	return res
}

func refreshedSetups(rs []integrations.Refreshed) []api.RefreshedSetup {
	out := make([]api.RefreshedSetup, len(rs))
	for i, r := range rs {
		out[i] = api.RefreshedSetup{
			Harness: r.Harness.Name(),
			Title:   r.Harness.Title(),
			Target:  target(r.Settings.Target()),
			Command: r.Settings.Command(),
			Outcome: api.RefreshedSetupOutcomeUpdated,
		}
		switch {
		case r.Skipped:
			out[i].Outcome = api.RefreshedSetupOutcomeSkipped
		case errors.Is(r.Err, integrations.ErrNotInstalled):
			out[i].Outcome = api.RefreshedSetupOutcomeRemoved
		case r.Err != nil:
			out[i].Outcome = api.RefreshedSetupOutcomeFailed
			msg := r.Err.Error()
			out[i].Error = &msg
		}
	}
	return out
}

func (s *server) Shutdown(context.Context, api.ShutdownRequestObject) (api.ShutdownResponseObject, error) {
	s.shutdown()
	return api.Shutdown202Response{}, nil
}
