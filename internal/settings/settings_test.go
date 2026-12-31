package settings

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

const merges = "edits.agent_merges_conflicts"

type fixture struct {
	r    *appapi.Router
	live *config.Live
	file string
}

func newFixture(t *testing.T, content string) *fixture {
	t.Helper()
	file := filepath.Join(t.TempDir(), "shit.toml")
	if err := os.WriteFile(file, []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{r: appapi.NewRouter(), live: config.NewLive(cfg), file: file}
	RegisterAPI(f.r, f.live)
	return f
}

// send sends the router a request for method with params, as a paired browser does.
func (f *fixture) send(t *testing.T, method string, params *anypb.Any) *appv1.Response {
	t.Helper()
	req, err := anypb.New(&appv1.Request{Id: "1", Method: method, Params: params})
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.r.Serve(t.Context(), nil, req, "")
	if err != nil {
		t.Fatal(err)
	}
	return res.(*appv1.Response)
}

func (f *fixture) call(t *testing.T, method string, params proto.Message) *appv1.Response {
	t.Helper()
	p, err := anypb.New(params)
	if err != nil {
		t.Fatal(err)
	}
	return f.send(t, method, p)
}

func (f *fixture) settings(t *testing.T) map[string]any {
	t.Helper()
	res := f.call(t, "GetSettings", &appv1.GetSettingsRequest{})
	var got appv1.GetSettingsResponse
	if err := res.GetResult().UnmarshalTo(&got); err != nil {
		t.Fatalf("GetSettings = %v: %v", res, err)
	}
	out := map[string]any{}
	for _, s := range got.GetSettings() {
		switch k := s.GetValue().GetKind().(type) {
		case *appv1.SettingValue_BoolValue:
			out[s.GetName()] = k.BoolValue
		case *appv1.SettingValue_StringValue:
			out[s.GetName()] = k.StringValue
		}
	}
	return out
}

func boolValue(v bool) *appv1.SettingValue {
	return &appv1.SettingValue{Kind: &appv1.SettingValue_BoolValue{BoolValue: v}}
}

func textValue(v string) *appv1.SettingValue {
	return &appv1.SettingValue{Kind: &appv1.SettingValue_StringValue{StringValue: v}}
}

func TestGetSettingsListsTheBrowsersSettingsAlone(t *testing.T) {
	f := newFixture(t, "port = 0\n")
	if got := f.settings(t); !reflect.DeepEqual(got, map[string]any{merges: true, config.OwnerName: ""}) {
		t.Errorf("GetSettings = %v, want %s on by default, and no name, alone", got, merges)
	}
	f = newFixture(t, "[edits]\nagent_merges_conflicts = false\n[owner]\nname = \"Sam\"\n")
	if got := f.settings(t); !reflect.DeepEqual(got, map[string]any{merges: false, config.OwnerName: "Sam"}) {
		t.Errorf("GetSettings = %v, want %s off and the name Sam, as the file says", got, merges)
	}
}

// The setting is written to the file, keeping the rest of it and its mode, and applies at once.
func TestSetSetting(t *testing.T) {
	f := newFixture(t, "# mine\nport = 0 # loopback\n[update]\ncheck = false\n")
	res := f.call(t, "SetSetting", &appv1.SetSettingRequest{Name: merges, Value: boolValue(false)})
	if res.GetError() != nil {
		t.Fatalf("SetSetting = %v", res)
	}
	if got := f.settings(t); got[merges] != false {
		t.Errorf("GetSettings = %v after setting it off", got)
	}
	if f.live.Config().Edits.AgentMergesConflicts {
		t.Error("the daemon's config still has it on")
	}
	want := "# mine\nport = 0 # loopback\n[update]\ncheck = false\n\n[edits]\nagent_merges_conflicts = false\n"
	if b, _ := os.ReadFile(f.file); string(b) != want {
		t.Errorf("file = %q, want %q", b, want)
	}
	if fi, err := os.Stat(f.file); err != nil || fi.Mode().Perm() != 0o640 {
		t.Errorf("mode = %v, %v: want 0640 kept", fi.Mode(), err)
	}
}

// A browser sets a text too, and hears why a value isn't one the setting takes.
func TestSetTheOwnersName(t *testing.T) {
	f := newFixture(t, "# mine\n")
	if res := f.call(t, "SetSetting", &appv1.SetSettingRequest{Name: config.OwnerName, Value: textValue(" Sam ")}); res.GetError() != nil {
		t.Fatalf("SetSetting = %v", res)
	}
	const want = "# mine\n\n[owner]\nname = \"Sam\"\n"
	res := f.call(t, "SetSetting", &appv1.SetSettingRequest{Name: config.OwnerName, Value: textValue(strings.Repeat("a", 61))})
	if e := res.GetError(); e.GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || e.GetMessage() != "a name has at most 60 characters, and this one has 61" {
		t.Errorf("SetSetting of a long name = %v, want FAILED_PRECONDITION saying why", res)
	}
	if b, _ := os.ReadFile(f.file); string(b) != want || f.settings(t)[config.OwnerName] != "Sam" {
		t.Errorf("file = %q and settings %v, want the first name in both", b, f.settings(t))
	}
}

// Whatever a paired browser sends, it changes no setting off its list, and a refused request writes
// nothing.
func TestSetSettingRefusesWritingNothing(t *testing.T) {
	const content = "# mine\ndata_dir = \"/srv/shit\"\nrelay = \"none\"\n[update]\ncheck = true\n"
	malformed := func(b []byte) *anypb.Any {
		return &anypb.Any{TypeUrl: "type.googleapis.com/shit.app.v1.SetSettingRequest", Value: b}
	}
	request := func(name string, v *appv1.SettingValue) *anypb.Any {
		p, err := anypb.New(&appv1.SetSettingRequest{Name: name, Value: v})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	// A value of a kind a newer browser might send, which this daemon's SettingValue doesn't have.
	newerKind := request(merges, nil)
	newerKind.Value = protowire.AppendTag(newerKind.Value, 2, protowire.BytesType)
	newerKind.Value = protowire.AppendBytes(newerKind.Value, protowire.AppendString(protowire.AppendTag(nil, 1000, protowire.BytesType), "yes"))
	otherType, err := anypb.New(wrapperspb.String(merges))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		params *anypb.Any
		code   appv1.ErrorCode
	}{
		{"the data directory", request("data_dir", boolValue(true)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the relay", request("relay", boolValue(true)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the port", request("port", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the update check", request("update.check", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"whether the owner is asked about guests", request(config.ApproveGuests, boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"whether guests' comments go to the agent on arrival", request(config.SendGuestComments, boolValue(true)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the setting's table", request("edits", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"a key under the setting", request(merges+".x", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the setting in capitals", request(strings.ToUpper(merges), boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the setting with a space", request(merges+" ", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the setting quoted", request(`edits."agent_merges_conflicts"`, boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"no name", request("", boolValue(false)), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"no value", request(merges, nil), appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE},
		{"a value of no kind", request(merges, &appv1.SettingValue{}), appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE},
		{"a text for a bool", request(merges, textValue("false")), appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE},
		{"a bool for a text", request(config.OwnerName, boolValue(true)), appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE},
		{"the relay, as text", request("relay", textValue("none")), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"the data directory, as text", request("data_dir", textValue("/tmp")), appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING},
		{"a value of a newer kind", newerKind, appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE},
		{"params that aren't a message", malformed([]byte{0xff, 0xff, 0xff}), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"params of another type", otherType, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t, content)
			before := f.live.Config()
			res := f.send(t, "SetSetting", tc.params)
			if res.GetError().GetCode() != tc.code {
				t.Errorf("SetSetting = %v, want %v", res, tc.code)
			}
			if b, _ := os.ReadFile(f.file); string(b) != content {
				t.Errorf("file = %q, want it unchanged", b)
			}
			if es, _ := os.ReadDir(filepath.Dir(f.file)); len(es) != 1 {
				t.Errorf("directory has %d files, want only the config", len(es))
			}
			if got := f.live.Config(); !reflect.DeepEqual(got, before) {
				t.Errorf("config = %+v, want it unchanged from %+v", got, before)
			}
		})
	}
}

// A file the daemon can't edit is left as it is, and the browser isn't told where it is.
func TestSetSettingInAFileItCantEdit(t *testing.T) {
	const content = "port = 0\nedits = { agent_merges_conflicts = true }\n"
	f := newFixture(t, content)
	res := f.call(t, "SetSetting", &appv1.SetSettingRequest{Name: merges, Value: boolValue(false)})
	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_INTERNAL || strings.Contains(res.GetError().GetMessage(), f.file) {
		t.Errorf("SetSetting = %v, want INTERNAL without the file's path", res)
	}
	if b, _ := os.ReadFile(f.file); string(b) != content {
		t.Errorf("file = %q, want it unchanged", b)
	}
	if !f.live.Config().Edits.AgentMergesConflicts {
		t.Error("the daemon's config has it off, want it as the file still says")
	}
}
