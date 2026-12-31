package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/store"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
)

// nameDaemon runs a daemon on a config file with content, which SHIT_DAEMON points at.
func nameDaemon(t *testing.T, content string) (*config.Live, string) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "shit.toml")
	writeFile(t, file, content)
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	live := config.NewLive(cfg)
	startLiveConfigDaemon(t, live)
	return live, file
}

// gitSays puts first on PATH a git that runs script, or leaves PATH without one when script is empty.
func gitSays(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	if script == "" {
		t.Setenv("PATH", dir)
		return
	}
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/usr/bin:/bin")
}

// Setup takes the name git has for every repository, else asks on a terminal, else has the agent ask, and
// never fails for want of one.
func TestSetupNamesTheOwner(t *testing.T) {
	const (
		git   = `[ "$*" = "config --global user.name" ] && echo "Sam Lee"`
		asks  = "What name do you want others to see"
		agent = "Ask them what name they want others to see there, then run `"
		none  = "No name set."
	)
	old := gitTimeout
	t.Cleanup(func() { gitTimeout = old })
	for _, tc := range []struct {
		name, git string
		// typed is what the owner types on their terminal, and noTerminal has none.
		typed      string
		noTerminal bool
		asked      bool
		saved      string
		says       []string
	}{
		{name: "git's name", git: git, saved: "Sam Lee", says: []string{"Your name in reviews you share: Sam Lee (change it with "}},
		{name: "git's name without a terminal", git: git, noTerminal: true, saved: "Sam Lee"},
		{name: "git has none", git: "exit 1", typed: " Ana \n", asked: true, saved: "Ana", says: []string{asks, "Your name in reviews you share: Ana (change it with "}},
		{name: "git has an empty one", git: "echo", typed: "Ana\n", asked: true, saved: "Ana", says: []string{asks}},
		{name: "git's name breaks the rules", git: `printf 'Sam\033[31m\n'`, typed: "Ana\n", asked: true, saved: "Ana", says: []string{asks}},
		{name: "git's name is too long", git: "echo " + strings.Repeat("a", 61), typed: "Ana\n", asked: true, saved: "Ana", says: []string{asks}},
		{name: "git fails though it says a name", git: "echo Sam; exit 128", typed: "\n", asked: true, says: []string{asks, none}},
		{name: "git is missing", typed: "\n", asked: true, says: []string{asks, none}},
		{name: "git is slow", git: "sleep 20; echo Sam", typed: "\n", asked: true, says: []string{asks, none}},
		{name: "the terminal closes", git: "exit 1", asked: true, says: []string{asks, none}},
		{name: "a name that breaks the rules is asked again", git: "exit 1", typed: strings.Repeat("a", 61) + "\nAna\n", asked: true, saved: "Ana", says: []string{"at most 60 characters", asks}},
		{name: "a name with quotes", git: "exit 1", typed: "\"Ana\"\n", asked: true, saved: `"Ana"`},
		{name: "a name that reads as a bool", git: "echo true", saved: "true"},
		{name: "no terminal", git: "exit 1", noTerminal: true, says: []string{agent, ` config set owner.name "..."` + "`"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gitTimeout = waitTimeout
			if tc.name == "git is slow" {
				gitTimeout = 50 * time.Millisecond
			}
			live, file := nameDaemon(t, "# mine\n")
			if tc.noTerminal {
				fakeTerminal(t, false)
			} else {
				fakeTerminalInput(t, tc.typed, tc.asked)
			}
			c, err := connect(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			gitSays(t, tc.git)
			var out bytes.Buffer
			start := time.Now()
			if err := nameOwner(t.Context(), &out, c); err != nil {
				t.Fatalf("nameOwner: %v", err)
			}
			if d := time.Since(start); d > 15*time.Second {
				t.Errorf("it took %v, waiting for git", d)
			}
			for _, want := range tc.says {
				if !strings.Contains(out.String(), want) {
					t.Errorf("output lacks %q:\n%s", want, &out)
				}
			}
			if got := live.Config().Owner.Name; got != tc.saved {
				t.Errorf("the daemon's name = %q, want %q", got, tc.saved)
			}
			c2, err := config.Load(file)
			if err != nil || c2.Owner.Name != tc.saved {
				t.Errorf("the file's name = %q, %v, want %q", c2.Owner.Name, err, tc.saved)
			}
		})
	}
}

// A name set already, also by hand since the daemon started, is never touched.
func TestSetupKeepsTheOwnersName(t *testing.T) {
	gitSays(t, "echo Git")
	const named = "[owner]\nname = \"Sam\"\n"
	for _, before := range []string{named, ""} {
		_, file := nameDaemon(t, before)
		writeFile(t, file, named)
		c, err := connect(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if err := nameOwner(t.Context(), &out, c); err != nil || out.Len() > 0 {
			t.Errorf("nameOwner = %v, printing %q, want nothing", err, out.String())
		}
		if got, _ := os.ReadFile(file); string(got) != named {
			t.Errorf("file = %q, want it unchanged", got)
		}
	}
}

// A name that can't be saved is said, and doesn't fail setup.
func TestSetupSaysANameItCantSave(t *testing.T) {
	gitSays(t, "echo Sam")
	const content = "owner = { }\n"
	_, file := nameDaemon(t, content)
	c, err := connect(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := nameOwner(t.Context(), &out, c); err != nil || !strings.Contains(out.String(), "Couldn't save your name") || !strings.Contains(out.String(), "by hand") {
		t.Errorf("nameOwner = %v, printing %q, want it to say why", err, out.String())
	}
	if got, _ := os.ReadFile(file); string(got) != content {
		t.Errorf("file = %q, want it unchanged", got)
	}
}

// Setup names the owner only with a relay, which sharing needs.
func TestSetupNamesTheOwnerOnlyToShare(t *testing.T) {
	const relay = `relay = "http://127.0.0.1:1"`
	for _, tc := range []struct {
		name, relay string
		args        []string
		want        bool
	}{
		{"with a relay", relay, nil, true},
		{"with the relay turned off now", relay, []string{"--relay", "none"}, false},
		{"without a relay", `relay = "none"`, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newSetupEnv(t, os.Args[0], true)
			e.setupConfig(t, tc.relay)
			if err := os.WriteFile(filepath.Join(e.bin, "git"), []byte("#!/bin/sh\necho Sam\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			out, stderr, err := e.run(t, "", append(append([]string{"setup"}, tc.args...), "claude-code")...)
			if err != nil || !strings.Contains(out, "Set up the Claude Code integration") {
				t.Fatalf("setup = %q, %v\n%s", out, err, stderr)
			}
			const line = "Your name in reviews you share: Sam (change it with shit config set owner.name \"...\")\n"
			if strings.Contains(out, line) != tc.want || strings.Contains(out, "name in reviews") != tc.want {
				t.Errorf("setup = %q, want it to name the owner: %v", out, tc.want)
			}
			b, _ := os.ReadFile(configPath(e.env))
			if strings.Contains(string(b), "[owner]\nname = \"Sam\"\n") != tc.want {
				t.Errorf("config = %q, want the name in it: %v", b, tc.want)
			}
		})
	}
}

// `shit config set` takes a name as the shell passes it and says how it was saved, and `shit config` and the
// help show the setting.
func TestConfigOfTheOwnersName(t *testing.T) {
	_, file := nameDaemon(t, "")
	for _, tc := range []struct{ arg, literal, shown string }{
		{"true", `"true"`, "true"},
		{" Sam Lee ", `"Sam Lee"`, "Sam Lee"},
		{"", `""`, "none"},
	} {
		out, err := runOutput(t, t.Context(), "config", "set", "owner.name", tc.arg)
		if want := "owner.name = " + tc.literal + ", saved in " + file + "\n"; err != nil || out != want {
			t.Errorf("config set %q = %q, %v, want %q", tc.arg, out, err, want)
		}
		out, err = runOutput(t, t.Context(), "config")
		if want := "\nname         " + tc.shown + ", used only in the reviews you share (owner.name = " + tc.literal + ")\n"; err != nil || !strings.Contains(out, want) {
			t.Errorf("config = %q, %v, want the line %q", out, err, want)
		}
	}
	if _, err := runOutput(t, t.Context(), "config", "set", "owner.name", strings.Repeat("a", 61)); err == nil || !strings.Contains(err.Error(), "at most 60 characters") {
		t.Errorf("config set of 61 characters = %v, want why it's refused", err)
	}
	const example = "owner.name = \"\" (default)\n      Takes text.\n"
	if help := settingsHelp(); !strings.Contains(help, example) || !strings.Contains(help, "used only in the reviews you share") ||
		!strings.Contains(help, "Example: shit config set owner.name 'Sam Lee'\n") {
		t.Errorf("help = %q, want the setting explained", help)
	}
	if !strings.Contains(setupDescription, "git config --global user.name") {
		t.Error("setup's help doesn't say where it takes the name from")
	}
}

// Whoever changes a setting the reviews show, a review's device hears it: newReviews follows the running config.
func TestADeviceHearsASettingChange(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	file := filepath.Join(dir, "shit.toml")
	writeFile(t, file, "")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	live := config.NewLive(cfg)
	r := appapi.NewRouter()
	conns := connections.New(r.Serve)
	svc := newReviews(live, func(string) string { return "" }, appapi.NewBus(conns))
	st, err := store.Open(ctx, filepath.Join(dir, "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	registerAPI(r, svc, func() *store.Store { return st }, live)
	if err := svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Stop)
	if err := conns.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conns.Close(context.Background()) })
	writeFile(t, filepath.Join(dir, "plan.md"), "# Plan")
	sh, err := svc.Share(ctx, reviews.Share{WorkingDir: dir, Path: "plan.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	devT, instT := channeltest.Pipe()
	go conns.Serve(instT)
	ctx, cancel := context.WithTimeout(ctx, waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, channeltest.Pair(t, st).ECDH, key.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	params, err := anypb.New(&appv1.SubscribeReviewRequest{Review: sh.Handle})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &appv1.Request{Id: "1", Method: "SubscribeReview", Params: params}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Receive(ctx); err != nil {
		t.Fatal(err)
	}

	hears := func(want proto.Message) {
		t.Helper()
		m, err := s.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var ev appv1.Event
		if err := m.UnmarshalTo(&ev); err != nil {
			t.Fatal(err)
		}
		if got, err := ev.GetPayload().UnmarshalNew(); err != nil || !proto.Equal(got, want) {
			t.Errorf("event %v, %v, want %v", &ev, err, want)
		}
	}
	if err := live.SetSetting("owner.name", "Sam"); err != nil {
		t.Fatal(err)
	}
	hears(&appv1.OwnerNameChanged{Name: "Sam"})
	if err := live.SetSetting("sharing.approve_guests", false); err != nil {
		t.Fatal(err)
	}
	hears(&appv1.AsksOwnerChanged{})
	if err := live.SetSetting("sharing.send_guest_comments", true); err != nil {
		t.Fatal(err)
	}
	hears(&appv1.SendsOnArrivalChanged{SendsOnArrival: true})
	// Another setting's change is no event, so the next one is the browser's name.
	if err := live.SetSetting("files.ask", []string{}); err != nil {
		t.Fatal(err)
	}
	serveAPI(t, r, "SetSetting", &appv1.SetSettingRequest{Name: "owner.name",
		Value: &appv1.SettingValue{Kind: &appv1.SettingValue_StringValue{StringValue: "Ana"}}}, &appv1.SetSettingResponse{})
	hears(&appv1.OwnerNameChanged{Name: "Ana"})
}

// `shit config set` changes whether the owner is asked about guests, and `shit config` and the help show it.
func TestConfigOfApprovingGuests(t *testing.T) {
	_, file := nameDaemon(t, "")
	line := func() string {
		t.Helper()
		out, err := runOutput(t, t.Context(), "config")
		if err != nil {
			t.Fatal(err)
		}
		_, after, _ := strings.Cut(out, "\njoining      ")
		l, _, _ := strings.Cut(after, "\n")
		return l
	}
	if got, want := line(), "you're asked about each person who opens the link of a review you share (sharing.approve_guests = true)"; got != want {
		t.Errorf("config says %q, want %q", got, want)
	}
	out, err := runOutput(t, t.Context(), "config", "set", "sharing.approve_guests", "false")
	if want := "sharing.approve_guests = false, saved in " + file + "\n"; err != nil || out != want {
		t.Errorf("config set = %q, %v, want %q", out, err, want)
	}
	if got, want := line(), "anyone with the link of a review you share gets in without asking you (sharing.approve_guests = false)"; got != want {
		t.Errorf("config says %q, want %q", got, want)
	}
	if help := settingsHelp(); !strings.Contains(help, "sharing.approve_guests = true (default)\n") || !strings.Contains(help, "Example: shit config set sharing.approve_guests false\n") {
		t.Errorf("help = %q, want the setting explained", help)
	}
}

// `shit config set` changes whether guests' comments go to the agent on arrival, and `shit config` and the help
// show it.
func TestConfigOfGuestsComments(t *testing.T) {
	_, file := nameDaemon(t, "")
	line := func() string {
		t.Helper()
		out, err := runOutput(t, t.Context(), "config")
		if err != nil {
			t.Fatal(err)
		}
		_, after, _ := strings.Cut(out, "\nguests       ")
		l, _, _ := strings.Cut(after, "\n")
		return l
	}
	if got, want := line(), "the agent gets their comments once you send them (sharing.send_guest_comments = false)"; got != want {
		t.Errorf("config says %q, want %q", got, want)
	}
	out, err := runOutput(t, t.Context(), "config", "set", "sharing.send_guest_comments", "true")
	if want := "sharing.send_guest_comments = true, saved in " + file + "\n"; err != nil || out != want {
		t.Errorf("config set = %q, %v, want %q", out, err, want)
	}
	if got, want := line(), "the agent gets their comments as they arrive, unchecked (sharing.send_guest_comments = true)"; got != want {
		t.Errorf("config says %q, want %q", got, want)
	}
	if help := settingsHelp(); !strings.Contains(help, "sharing.send_guest_comments = false (default)\n") || !strings.Contains(help, "Example: shit config set sharing.send_guest_comments true\n") {
		t.Errorf("help = %q, want the setting explained", help)
	}
}
