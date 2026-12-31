// Package settings serves a paired browser the config settings it reads and changes, which the config
// lists.
package settings

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

// RegisterAPI registers GetSettings and SetSetting on r, reading and changing cfg.
func RegisterAPI(r *appapi.Router, cfg *config.Live) {
	a := &api{cfg: cfg}
	// Queries, never commands from the outbox: settings aren't about a review, and a change resent late
	// could undo a newer one.
	appapi.Query(r, "GetSettings", a.get)
	appapi.Query(r, "SetSetting", a.set)
}

type api struct {
	cfg *config.Live
}

func (a *api) get(context.Context, appapi.Call, *appv1.GetSettingsRequest) (*appv1.GetSettingsResponse, error) {
	var res appv1.GetSettingsResponse
	for _, s := range a.cfg.BrowserSettings() {
		v, err := value(s.Value)
		if err != nil {
			return nil, err
		}
		res.Settings = append(res.Settings, &appv1.Setting{Name: s.Name, Value: v})
	}
	return &res, nil
}

func (a *api) set(_ context.Context, _ appapi.Call, req *appv1.SetSettingRequest) (*appv1.SetSettingResponse, error) {
	var v any
	switch k := req.GetValue().GetKind().(type) {
	case *appv1.SettingValue_BoolValue:
		v = k.BoolValue
	case *appv1.SettingValue_StringValue:
		v = k.StringValue
	}
	err := a.cfg.SetBrowserSetting(req.GetName(), v)
	var refused *config.ValueRefused
	switch {
	case errors.As(err, &refused):
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%s", refused.Err)
	case errors.Is(err, config.ErrUnknownSetting):
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_UNKNOWN_SETTING, "%s", err)
	case errors.Is(err, config.ErrWrongSettingType):
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_WRONG_SETTING_TYPE, "%s", err)
	case err != nil:
		// The error names files a paired browser has no business knowing of, so only the log has it.
		slog.Error("saving a browser's setting", "name", req.GetName(), "err", err)
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INTERNAL, "couldn't save the setting in the daemon's config file: its log says why")
	}
	return &appv1.SetSettingResponse{}, nil
}

func value(v any) (*appv1.SettingValue, error) {
	switch v := v.(type) {
	case bool:
		return &appv1.SettingValue{Kind: &appv1.SettingValue_BoolValue{BoolValue: v}}, nil
	case string:
		return &appv1.SettingValue{Kind: &appv1.SettingValue_StringValue{StringValue: v}}, nil
	}
	return nil, fmt.Errorf("a setting's value of type %T has no SettingValue", v)
}
