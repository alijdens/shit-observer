package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/dynamicpb"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/store"
)

// The comparison with the last release reads the methods the protos declare,
// so the daemon serves exactly those. The owner's router holds
// none of the methods only guests have.
func TestTheDaemonServesTheDeclaredMethods(t *testing.T) {
	r := appapi.NewRouter()
	registerAPI(r, reviews.New(nil, nil), nil, config.NewLive(config.Config{}))
	guests := appv1.File_shit_app_v1_api_proto.Services().ByName("GuestService")
	var services []protoreflect.ServiceDescriptor
	protoregistry.GlobalFiles.RangeFilesByPackage(appv1.File_shit_app_v1_api_proto.Package(), func(f protoreflect.FileDescriptor) bool {
		for i := range f.Services().Len() {
			if s := f.Services().Get(i); s != guests {
				services = append(services, s)
			}
		}
		return true
	})
	for _, m := range r.Mismatches(services...) {
		t.Error(m)
	}
	for i := range guests.Methods().Len() {
		m := guests.Methods().Get(i)
		params := dynamicpb.NewMessage(m.Input())
		if res := askAPI(t, r, string(m.Name()), params, ""); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD {
			t.Errorf("%s, a guests' method, answers the owner %v, want ERROR_CODE_UNKNOWN_METHOD", m.Name(), res)
		}
	}
}

// guestMethods are what a guest may ask of the daemon. A method goes on the list with why a stranger holding a
// share link may have it.
var guestMethods = []string{
	// The owner let the guest in to read this review, which is all these answer about, as a guest gets it.
	"SubscribeReview", "UnsubscribeReview",
	// And to comment on it, on what it reads there: under a guest's name whatever it says, within the guests' own
	// limits, and unheard by the agent until the owner sends it.
	"CreateThread", "Reply",
	// The images the owner put in the doc they shared are part of it. It answers for no other file.
	"GetDocImage",
}

func TestAGuestOfTheDaemonReachesOnlyTheGuestsMethods(t *testing.T) {
	ctx := t.Context()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	owner, guests, svc := appapi.NewRouter(), appapi.NewGuestRouter(), reviews.New(nil, nil)
	registerAPI(owner, svc, nil, config.NewLive(config.Config{}))
	registerGuestAPI(guests, svc)
	conns := newConnections(owner, guests)
	if err := conns.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conns.Close(context.Background()) })

	services := appv1.File_shit_app_v1_api_proto.Services()
	var all []protoreflect.ServiceDescriptor
	declared := map[string]bool{}
	review := channeltest.Review(t, st)
	for i := range services.Len() {
		all = append(all, services.Get(i))
		for j := range services.Get(i).Methods().Len() {
			m := services.Get(i).Methods().Get(j)
			name := string(m.Name())
			declared[name] = true
			devT, instT := channeltest.Pipe()
			go conns.Serve(instT)
			s, err := channel.Initiate(ctx, devT, channeltest.Guest(t, st, review).ECDH, key.PublicKey())
			if err != nil {
				t.Fatal(err)
			}
			params, err := anypb.New(dynamicpb.NewMessage(m.Input()))
			if err != nil {
				t.Fatal(err)
			}
			if err := s.Send(ctx, &appv1.Request{Id: "1", Method: name, Params: params}); err != nil {
				t.Fatal(err)
			}
			a, err := s.Receive(ctx)
			if err != nil {
				t.Fatal(err)
			}
			s.Close()
			var res appv1.Response
			if err := a.UnmarshalTo(&res); err != nil {
				t.Fatal(err)
			}
			if unknown := res.GetError().GetCode() == appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD; unknown == slices.Contains(guestMethods, name) {
				t.Errorf("%s answers a guest %v; the guests' methods are %q", name, &res, guestMethods)
			}
		}
	}
	for _, name := range guestMethods {
		if !declared[name] {
			t.Errorf("%s is on the guests' list but not declared", name)
		}
	}
	for _, m := range guests.Mismatches(all...) {
		t.Error(m)
	}
}

func TestTheDaemonAnswersSharingAsMethodsItLacks(t *testing.T) {
	r := appapi.NewRouter()
	registerAPI(r, reviews.New(nil, nil), nil, config.NewLive(config.Config{}))
	for _, c := range []struct {
		method, delivery string
		params           proto.Message
	}{
		{"ShareReview", "", &appv1.ShareReviewRequest{Review: "r1"}},
		{"StopSharing", "", &appv1.StopSharingRequest{Review: "r1"}},
		{"GetShare", "", &appv1.GetShareRequest{Review: "r1"}},
		{"AnswerGuest", "", &appv1.AnswerGuestRequest{Review: "r1", Asking: "a1", Name: "Ana", Answer: appv1.GuestAnswer_GUEST_ANSWER_ONCE}},
		{"RemoveGuest", "", &appv1.RemoveGuestRequest{Review: "r1", Guest: "a1"}},
		{"SendGuestComments", "d1", &appv1.SendGuestCommentsRequest{Review: "r1", Comments: []uint64{1}}},
	} {
		if res := askAPI(t, r, c.method, c.params, c.delivery); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD {
			t.Errorf("%s = %v, want ERROR_CODE_UNKNOWN_METHOD", c.method, res)
		}
	}
}

// The [files] settings the owner sets from the terminal decide what OpenFile opens, at once.
func TestOpenFileFollowsTheFilesSettings(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	file := filepath.Join(dir, "shit.toml")
	writeFile(t, file, "")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	live := config.NewLive(cfg)
	svc := newReviews(live, func(string) string { return "" }, appapi.NewBus(connections.New(appapi.NewRouter().Serve)))
	st, err := store.Open(ctx, filepath.Join(dir, "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if err := svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Stop)
	work := filepath.Join(dir, "work")
	writeFile(t, filepath.Join(work, "plan.md"), "# Plan")
	writeFile(t, filepath.Join(work, "AGENTS.md"), "# Agents")
	sh, err := svc.Share(ctx, reviews.Share{WorkingDir: work, Path: "plan.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	var asks *reviews.Waiting
	if _, err := svc.OpenFile(ctx, sh.Handle, "", "AGENTS.md", store.DeviceRef{}, false); !errors.As(err, &asks) {
		t.Fatalf("OpenFile of AGENTS.md by default = %v, want it to ask", err)
	}
	if err := live.SetSetting("files.ask", []string{}); err != nil {
		t.Fatal(err)
	}
	if f, err := svc.OpenFile(ctx, sh.Handle, "", "AGENTS.md", store.DeviceRef{}, false); err != nil || f.Path != "AGENTS.md" {
		t.Errorf("OpenFile of AGENTS.md with files.ask = [] = %v, %v; want it open", f.Path, err)
	}
}

// A paired browser's settings and `shit config` change the one config the daemon runs with: each sees
// what the other set, and the file keeps both, with what the owner wrote in it meanwhile.
func TestBrowserSettingsAndShitConfigKeepEachOthersChanges(t *testing.T) {
	setSocketEnv(t)
	file := filepath.Join(t.TempDir(), "shit.toml")
	writeFile(t, file, "# mine\nport = 0\n")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	live := config.NewLive(cfg)
	startLiveConfigDaemon(t, live)
	r := appapi.NewRouter()
	registerAPI(r, reviews.New(nil, nil), nil, live)
	browserValue := func() bool {
		t.Helper()
		var res appv1.GetSettingsResponse
		serveAPI(t, r, "GetSettings", &appv1.GetSettingsRequest{}, &res)
		if len(res.GetSettings()) == 0 || res.GetSettings()[0].GetName() != "edits.agent_merges_conflicts" {
			t.Fatalf("GetSettings = %v, want edits.agent_merges_conflicts first", &res)
		}
		return res.GetSettings()[0].GetValue().GetBoolValue()
	}
	configLine := func() string {
		t.Helper()
		var out bytes.Buffer
		if err := run(t.Context(), &out, []string{"config"}); err != nil {
			t.Fatal(err)
		}
		for l := range strings.Lines(out.String()) {
			if strings.HasPrefix(l, "edits ") {
				return l
			}
		}
		t.Fatalf("config = %q, want an edits line", out.String())
		return ""
	}

	if err := run(t.Context(), &bytes.Buffer{}, []string{"config", "set", "edits.agent_merges_conflicts", "false"}); err != nil {
		t.Fatal(err)
	}
	if browserValue() {
		t.Error("after `shit config set ... false`, the browser reads true")
	}
	// The owner edits the file by hand while the daemon runs.
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, file, string(b)+"# theirs\n")
	serveAPI(t, r, "SetSetting", &appv1.SetSettingRequest{Name: "edits.agent_merges_conflicts",
		Value: &appv1.SettingValue{Kind: &appv1.SettingValue_BoolValue{BoolValue: true}}}, &appv1.SetSettingResponse{})
	if l := configLine(); !strings.Contains(l, "edits.agent_merges_conflicts = true") {
		t.Errorf("after the browser set it, `shit config` prints %q", l)
	}
	want := "# mine\nport = 0\n\n[edits]\nagent_merges_conflicts = true\n# theirs\n"
	if b, _ := os.ReadFile(file); string(b) != want {
		t.Errorf("file = %q, want %q", b, want)
	}
}

// A terminal setting is set with `shit config set`, through the daemon's local API, and applies at once; a
// paired browser neither reads nor changes it.
func TestTerminalSettingIsSetFromTheTerminalAlone(t *testing.T) {
	setSocketEnv(t)
	value := config.DeclareTestTerminalSetting(t)
	file := filepath.Join(t.TempDir(), "shit.toml")
	writeFile(t, file, "# mine\n")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	live := config.NewLive(cfg)
	startLiveConfigDaemon(t, live)
	r := appapi.NewRouter()
	registerAPI(r, reviews.New(nil, nil), nil, live)

	p, err := anypb.New(&appv1.SetSettingRequest{Name: config.TestTerminalSetting,
		Value: &appv1.SettingValue{Kind: &appv1.SettingValue_BoolValue{BoolValue: true}}})
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: "1", Method: "SetSetting", Params: p})
	if err != nil {
		t.Fatal(err)
	}
	res, err := r.Serve(t.Context(), nil, req, "")
	if err != nil {
		t.Fatal(err)
	}
	if code := res.(*appv1.Response).GetError().GetCode(); code != appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING {
		t.Errorf("the browser's SetSetting = %v, want ERROR_CODE_UNKNOWN_SETTING", res)
	}
	if b, _ := os.ReadFile(file); string(b) != "# mine\n" || *value {
		t.Errorf("after the browser's change, file = %q and the running value %v, want both unchanged", b, *value)
	}
	var settings appv1.GetSettingsResponse
	serveAPI(t, r, "GetSettings", &appv1.GetSettingsRequest{}, &settings)
	for _, s := range settings.GetSettings() {
		if s.GetName() == config.TestTerminalSetting {
			t.Errorf("GetSettings = %v, lists the terminal setting", &settings)
		}
	}

	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{"config", "set", config.TestTerminalSetting, "true"}); err != nil {
		t.Fatal(err)
	}
	if want := config.TestTerminalSetting + " = true, saved in " + file + "\n"; out.String() != want {
		t.Errorf("config set printed %q, want %q", out.String(), want)
	}
	if b, _ := os.ReadFile(file); string(b) != "# mine\n\n[test]\nterminal = true\n" {
		t.Errorf("file = %q, want the key added", b)
	}
	if !*value {
		t.Error("the running daemon doesn't use the value set")
	}
}

// The [files] keys are set with `shit config set`, apply at once and show in `shit config`; a paired
// browser neither reads nor changes them.
func TestFilesSettingsAreTheTerminals(t *testing.T) {
	setSocketEnv(t)
	file := filepath.Join(t.TempDir(), "shit.toml")
	writeFile(t, file, "# mine\n")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	live := config.NewLive(cfg)
	startLiveConfigDaemon(t, live)
	r := appapi.NewRouter()
	registerAPI(r, reviews.New(nil, nil), nil, live)

	p, err := anypb.New(&appv1.SetSettingRequest{Name: "files.open_outside",
		Value: &appv1.SettingValue{Kind: &appv1.SettingValue_BoolValue{BoolValue: true}}})
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: "1", Method: "SetSetting", Params: p})
	if err != nil {
		t.Fatal(err)
	}
	res, err := r.Serve(t.Context(), nil, req, "")
	if err != nil {
		t.Fatal(err)
	}
	if code := res.(*appv1.Response).GetError().GetCode(); code != appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING {
		t.Errorf("the browser's SetSetting = %v, want ERROR_CODE_UNKNOWN_SETTING", res)
	}
	if b, _ := os.ReadFile(file); string(b) != "# mine\n" || live.Config().Files.OpenOutside {
		t.Errorf("after the browser's change, file = %q and open_outside %v, want both unchanged", b, live.Config().Files.OpenOutside)
	}
	var settings appv1.GetSettingsResponse
	serveAPI(t, r, "GetSettings", &appv1.GetSettingsRequest{}, &settings)
	for _, s := range settings.GetSettings() {
		if strings.HasPrefix(s.GetName(), "files.") {
			t.Errorf("GetSettings = %v, lists %s", &settings, s.GetName())
		}
	}

	for _, args := range [][]string{
		{"config", "set", "files.open_outside", "true"},
		{"config", "set", "files.allow", `["/srv/notes.md"]`},
	} {
		if err := run(t.Context(), &bytes.Buffer{}, args); err != nil {
			t.Fatal(err)
		}
	}
	if err := run(t.Context(), &bytes.Buffer{}, []string{"config", "set", "files.open", `["docs/*"]`}); err == nil ||
		!strings.Contains(err.Error(), "files.open") {
		t.Errorf("config set files.open to a path = %v, want an error naming the key", err)
	}
	if err := run(t.Context(), &bytes.Buffer{}, []string{"config", "set", "update.check", "false"}); err == nil ||
		!strings.Contains(err.Error(), "only in the config file") || !strings.Contains(err.Error(), "\n[update]\ncheck = false\n") {
		t.Errorf("config set of a setting only the file changes = %v, want an error with the lines to write", err)
	}
	if b, _ := os.ReadFile(file); string(b) == "# mine\n" {
		t.Error("the file is unchanged, want the keys saved")
	}
	if f := live.Config().Files; !f.OpenOutside || len(f.Allow) != 1 || f.Allow[0] != "/srv/notes.md" {
		t.Errorf("the running [files] = %+v, want the values set", f)
	}
	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	want := "\nfiles        which files a review opens, changed from the terminal only, in " + file + "\n" +
		"files.open = [\"*\"]\nfiles.ask = [\"AGENTS.md\", \"CLAUDE.md\", \"GEMINI.md\", \".*\"]\nfiles.open_outside = true\nfiles.allow = [\"/srv/notes.md\"]\n"
	if !strings.HasSuffix(out.String(), want) {
		t.Errorf("config = %q, want it to end with %q", out.String(), want)
	}
}

// askAPI sends r the request for method with params as a paired browser does, in the delivery named unless
// that is empty, and returns the answer.
func askAPI(t *testing.T, r *appapi.Router, method string, params proto.Message, delivery string) *appv1.Response {
	t.Helper()
	p, err := anypb.New(params)
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: "1", Method: method, Params: p})
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.Serve(t.Context(), nil, req, delivery)
	if err != nil {
		t.Fatal(err)
	}
	return out.(*appv1.Response)
}

// serveAPI is askAPI for a query, reading its result into res and failing the test on an error.
func serveAPI(t *testing.T, r *appapi.Router, method string, params, res proto.Message) {
	t.Helper()
	got := askAPI(t, r, method, params, "")
	if got.GetError() != nil {
		t.Fatalf("%s: %v", method, got.GetError())
	}
	if err := got.GetResult().UnmarshalTo(res); err != nil {
		t.Fatal(err)
	}
}
