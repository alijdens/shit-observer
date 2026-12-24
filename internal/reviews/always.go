package reviews

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
)

// An approval can reach beyond the one file in its review: always allow the file, its folder, or lift
// the reason it asked, saved in the config file and applied at once.
// Only the owner's answer through the local API makes one, as it does any approval.

// FileSettings changes the [files] settings in the config file, keeping the rest of it, and applies the
// change at once. A *config.Live is one.
type FileSettings interface {
	AddToList(name, value string) error
	RemoveFromList(name, value string) error
	SetSetting(name string, value any) error
	// Path is the config file a change is saved in.
	Path() (string, error)
}

// Always is how far an approval reaches beyond the file in its review.
type Always int

const (
	// JustThisTime approves the file in its review alone.
	JustThisTime Always = iota
	// AlwaysFile adds the file to files.allow.
	AlwaysFile
	// AlwaysFolder adds the file's folder to files.allow.
	AlwaysFolder
	// AlwaysOutside sets files.open_outside, for a file that asks for being outside.
	AlwaysOutside
	// AlwaysType adds the file's extension to files.open, for a file that asks for matching no pattern
	// of it.
	AlwaysType
	// AlwaysAsk removes the pattern the file matched from files.ask.
	AlwaysAsk
)

var alwaysNames = map[Always]string{
	JustThisTime:  "once",
	AlwaysFile:    "file",
	AlwaysFolder:  "folder",
	AlwaysOutside: "outside",
	AlwaysType:    "type",
	AlwaysAsk:     "ask",
}

func (a Always) String() string {
	if n, ok := alwaysNames[a]; ok {
		return n
	}
	return fmt.Sprintf("Always(%d)", int(a))
}

// ParseAlways is the Always String names name, and whether there is one.
func ParseAlways(name string) (Always, bool) {
	for a, n := range alwaysNames {
		if n == name {
			return a, true
		}
	}
	return 0, false
}

// ChangeOp is how a SettingChange changes its setting.
type ChangeOp int

const (
	// AddTo adds the value to the list setting.
	AddTo ChangeOp = iota + 1
	// RemoveFrom removes the value from the list setting.
	RemoveFrom
	// SetTo sets the setting to the value, as the config file writes it.
	SetTo
)

// SettingChange is a change to one of the [files] settings.
type SettingChange struct {
	// Setting is its name, such as files.allow.
	Setting string
	Op      ChangeOp
	Value   string
}

// AccessChoice is a way to approve a request beyond this once, and the change it makes.
type AccessChoice struct {
	Always Always
	Change SettingChange
}

// choices are the AccessChoices r offers: the file and its folder always, and the one that lifts the
// reason it asked when there is one. The paths are real, so allowing them can't later lead through a
// symlink elsewhere.
func choices(r *accessRequest) []AccessChoice {
	out := []AccessChoice{
		{AlwaysFile, SettingChange{"files.allow", AddTo, r.real}},
		{AlwaysFolder, SettingChange{"files.allow", AddTo, filepath.Dir(r.real)}},
	}
	switch {
	case r.Reason == files.Outside:
		out = append(out, AccessChoice{AlwaysOutside, SettingChange{"files.open_outside", SetTo, "true"}})
	case r.Reason == files.NotInOpen && r.Ext != "":
		out = append(out, AccessChoice{AlwaysType, SettingChange{"files.open", AddTo, "*" + escapeGlob(r.Ext)}})
	case r.Reason == files.MatchesAsk:
		out = append(out, AccessChoice{AlwaysAsk, SettingChange{"files.ask", RemoveFrom, r.Pattern}})
	}
	return out
}

// escapeGlob is s matching itself alone as a glob.
func escapeGlob(s string) string {
	var b strings.Builder
	for _, c := range s {
		if strings.ContainsRune(`*?[\`, c) {
			b.WriteByte('\\')
		}
		b.WriteRune(c)
	}
	return b.String()
}

// Approval is an approved request, and what the approval changed.
type Approval struct {
	Request AccessRequest
	// Change is the change to the settings it saved, nil for JustThisTime, and File the config file it
	// saved it in.
	Change *SettingChange
	File   string
	// Also are the other waiting requests the change opens, approved with it.
	Also []AccessRequest
}

// ChoiceRefused refuses an Always the request doesn't offer: one that doesn't lift the reason it asked.
type ChoiceRefused struct {
	Request AccessRequest
	Always  Always
}

func (e *ChoiceRefused) Error() string {
	var offered []string
	for _, c := range e.Request.Choices {
		offered = append(offered, c.Always.String())
	}
	return fmt.Sprintf("request %d for %s asks because %s, which %q doesn't lift: it takes %s",
		e.Request.Number, e.Request.Path, why(e.Request), e.Always.String(), orList(offered))
}

func why(r AccessRequest) string {
	switch r.Reason {
	case files.Outside:
		return "it's outside the project"
	case files.MatchesAsk:
		return fmt.Sprintf("it matches %q in files.ask", r.Pattern)
	case files.NotInOpen:
		if r.Ext == "" {
			return "it matches no files.open pattern, and has no extension to add"
		}
		return "it matches no files.open pattern"
	}
	return fmt.Sprintf("of reason %d", int(r.Reason))
}

func orList(items []string) string {
	if len(items) < 2 {
		return strings.Join(items, "")
	}
	return strings.Join(items[:len(items)-1], ", ") + " or " + items[len(items)-1]
}

// SettingNotSaved refuses an approval whose change to the settings couldn't be saved.
type SettingNotSaved struct {
	Request AccessRequest
	Change  SettingChange
	Err     error
}

func (e *SettingNotSaved) Error() string {
	return fmt.Sprintf("request %d for %s isn't approved: changing %s: %v", e.Request.Number, e.Request.Path, e.Change.Setting, e.Err)
}

func (e *SettingNotSaved) Unwrap() error { return e.Err }

// saveSetting saves c with s.fileSettings, and returns the config file it's in.
func (s *Service) saveSetting(c SettingChange) (string, error) {
	if s.fileSettings == nil {
		return "", fmt.Errorf("this daemon saves no settings")
	}
	var err error
	switch c.Op {
	case AddTo:
		err = s.fileSettings.AddToList(c.Setting, c.Value)
	case RemoveFrom:
		err = s.fileSettings.RemoveFromList(c.Setting, c.Value)
	case SetTo:
		var v any
		if v, err = config.ParseSetting(c.Setting, c.Value); err == nil {
			err = s.fileSettings.SetSetting(c.Setting, v)
		}
	default:
		err = fmt.Errorf("unknown change %d", c.Op)
	}
	if err != nil {
		return "", err
	}
	return s.fileSettings.Path()
}

// approveOpened approves the waiting requests whose files the rules now open, as a settings change
// makes them, and returns them. s.answering is held.
func (s *Service) approveOpened(ctx context.Context) []AccessRequest {
	s.accessMu.Lock()
	waiting := make([]*accessRequest, 0, len(s.waitingFor))
	for _, r := range s.waitingFor {
		waiting = append(waiting, r)
	}
	s.accessMu.Unlock()
	slices.SortFunc(waiting, func(a, b *accessRequest) int { return a.Number - b.Number })

	rules := s.fileRules()
	var out []AccessRequest
	for _, r := range waiting {
		rev, err := s.db().Review(ctx, r.Review)
		if err != nil {
			// A review deleted meanwhile took its requests with it.
			slog.Debug("deciding a waiting request again", "review", r.Review, "request", r.Number, "err", err)
			continue
		}
		if !files.Decide(rules, rev.RootDir, r.real).Opens {
			continue
		}
		if s.endAccess(ctx, r, AccessApproved) {
			out = append(out, s.publicOf(r))
		}
	}
	return out
}
