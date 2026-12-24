package daemon

import (
	"context"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/update"
	"github.com/alijdens/shit-observer/internal/version"
)

// The notices of a newer shit: the owner and their agent hear of it once, and updating is theirs to run.

// Updates is the daemon's check for a newer shit.
type Updates interface {
	Status() update.Status
	TellOwner() (update.Status, bool)
}

// WithUpdates reports channel, where the daemon's releases are published, and what u's check knows
// through the version operation, and tells the owner and the agents of a newer version. u is nil when
// the daemon doesn't check: a build without a channel, or update.check = false.
func WithUpdates(channel string, u Updates) Option {
	return func(d *Daemon) {
		d.channel = channel
		d.updates = u
	}
}

func (s *server) updateStatus(st update.Status) *api.UpdateStatus {
	res := &api.UpdateStatus{Channel: s.channel, Newer: st.Newer, Breaking: st.Breaking}
	if !st.Checked.IsZero() {
		res.Checked = &st.Checked
	}
	if st.Latest != nil {
		v := st.Latest.String()
		res.Latest = &v
	}
	return res
}

func (s *server) GetVersion(context.Context, api.GetVersionRequestObject) (api.GetVersionResponseObject, error) {
	var st update.Status
	if s.updates != nil {
		st = s.updates.Status()
	}
	return api.GetVersion200JSONResponse{Version: s.version, Commit: version.Commit, Update: s.updateStatus(st)}, nil
}

func (s *server) TakeOwnerNotice(context.Context, api.TakeOwnerNoticeRequestObject) (api.TakeOwnerNoticeResponseObject, error) {
	if s.updates == nil {
		return api.TakeOwnerNotice204Response{}, nil
	}
	st, tell := s.updates.TellOwner()
	if !tell {
		return api.TakeOwnerNotice204Response{}, nil
	}
	return api.TakeOwnerNotice200JSONResponse{Version: s.version, Commit: version.Commit, Update: s.updateStatus(st)}, nil
}

// notice is what the agent connection conn is to be told of a newer shit now: nothing when none is
// known, or once it was told of this one.
func (s *server) notice(conn string) *string {
	if s.updates == nil || s.agents == nil {
		return nil
	}
	st := s.updates.Status()
	if !st.Newer || !s.agents.Notify(conn, st.Latest.String()) {
		return nil
	}
	return optional(agents.UpdateNotice(st.Latest.String(), s.version, st.Breaking, s.isDefault))
}
