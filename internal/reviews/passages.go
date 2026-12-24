package reviews

import (
	"context"
	"fmt"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// A review keeps the passages its comments link:
// each has an id and follows its text through the versions of its file as a thread does. Only where it is in
// the latest version is kept and sent.

// createPassage keeps the passage at r in a version of a file of the review, and places it in every version
// from then to the latest. It emits nothing: a comment's text holds the ids of its passages, so they are made
// first, in the comment's transaction, and go to the devices with the comment's event (AddComment, placeNew).
// It refuses a version the file doesn't have, and a range with no text in it, with a *Refusal.
func (s *Service) createPassage(ctx context.Context, st *store.Store, handle string, file, version int64, r placement.Range) (store.Passage, error) {
	a := store.Anchor{Version: version, Start: int64(r.Start), End: int64(r.End)}
	v, err := anchorVersion(ctx, st, handle, file, a)
	if err != nil {
		return store.Passage{}, err
	}
	content := string(v.Content)
	var ok bool
	if a.Quote, ok = placement.Slice(content, r); !ok || a.Quote == "" {
		return store.Passage{}, &Refusal{fmt.Errorf("version %d has no passage from %d to %d", version, r.Start, r.End)}
	}
	p, err := st.CreatePassage(ctx, handle, file, a)
	if err != nil {
		return store.Passage{}, err
	}
	at, err := placeOnwards(ctx, st, handle, file, a, content)
	if err != nil {
		return store.Passage{}, err
	}
	for _, pos := range at[1:] {
		if err := st.SetPassagePosition(ctx, handle, p.ID, pos); err != nil {
			return store.Passage{}, err
		}
	}
	return st.Passage(ctx, handle, p.ID)
}

func passageMessages(ps []store.Passage) []*appv1.Passage {
	var out []*appv1.Passage
	for _, p := range ps {
		m := &appv1.Passage{
			Id:      uint64(p.ID),
			Version: uint64(p.Version),
			State:   placementStates[p.State],
			Start:   uint64(p.Start),
			End:     uint64(p.End),
		}
		if p.LostAt != nil {
			m.LostAt = proto.Uint64(uint64(*p.LostAt))
		}
		out = append(out, m)
	}
	return out
}
