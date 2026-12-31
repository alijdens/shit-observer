package reviews

import (
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/appapi"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// guestFields says of each message a guest is sent which fields guestView fills, and which it never does. A field
// added to one goes on either side, sent only with why a stranger holding the link may have it.
var guestFields = map[protoreflect.Name]struct{ sent, withheld string }{
	"ReviewSnapshot": {
		"revision doc_path doc unavailable listening ended threads agent_name bounds stays_open sharing",
		"agent_warning unread_edits takes_edits access_requests files takes_shares",
	},
	"ReviewEvents": {"revision events sharing", "access_requests takes_shares"},
	"Event":        {"scope revision payload", ""},
	"Scope":        {"review", ""},
	"Sharing":      {"guest owner_name", "shared asks_owner sends_on_arrival asking"},
	"ContentBounds": {
		"comment quote", "",
	},
	"DocVersion":     {"info content placements passages", ""},
	"DocVersionInfo": {"number hash recorded_at author", "device"},
	"DocUnavailable": {"reason", ""},
	"Thread": {
		"id anchor placement created_at resolved_by resolved_at comments kind",
		"reporter conflict picked_up",
	},
	"Anchor":          {"version start end quote", ""},
	"ThreadPlacement": {"thread version state start end lost_at", ""},
	"Passage":         {"id version state start end lost_at", ""},
	// A guest sees who wrote what, as everyone in the review does, and whether its own waits.
	"Comment": {"id thread author text created_at picked_up own guest_name waiting", "device"},

	"DocChanged":      {"version unavailable", ""},
	"ThreadCreated":   {"thread passages", ""},
	"ThreadUpdated":   {"thread resolved_by resolved_at", ""},
	"CommentAdded":    {"comment passages", ""},
	"CommentPickedUp": {"comments", "threads"},
	// Of its own alone, which it was told wait.
	"GuestCommentsSent": {"comments", ""},
	"ListeningChanged":  {"listening", ""},
	"ReviewEnded":       {"", ""},
	"ReviewConnected":   {"", ""},
	"OwnerNameChanged":  {"name", ""},
}

// filled returns a new message of m's type with every field set, and of each oneof the field with index pick
// among its own. Every number is 1, so what names a thread or a comment names the first.
func filled(t *testing.T, m protoreflect.Message, pick int) protoreflect.Message {
	t.Helper()
	switch m.Interface().(type) {
	case *anypb.Any:
		a, err := anypb.New(filled(t, (&appv1.CommentAdded{}).ProtoReflect(), pick).Interface())
		if err != nil {
			t.Fatal(err)
		}
		return a.ProtoReflect()
	case *timestamppb.Timestamp:
		return timestamppb.Now().ProtoReflect()
	}
	out := m.New()
	value := func(fd protoreflect.FieldDescriptor, message func() protoreflect.Message) protoreflect.Value {
		switch fd.Kind() {
		case protoreflect.MessageKind:
			return protoreflect.ValueOfMessage(filled(t, message(), pick))
		case protoreflect.EnumKind:
			return protoreflect.ValueOfEnum(1)
		case protoreflect.BoolKind:
			return protoreflect.ValueOfBool(true)
		case protoreflect.StringKind:
			return protoreflect.ValueOfString("x")
		case protoreflect.BytesKind:
			return protoreflect.ValueOfBytes([]byte("x"))
		case protoreflect.Uint32Kind:
			return protoreflect.ValueOfUint32(1)
		case protoreflect.Uint64Kind:
			return protoreflect.ValueOfUint64(1)
		}
		t.Fatalf("no value for %s, a %s", fd.FullName(), fd.Kind())
		return protoreflect.Value{}
	}
	fields := m.Descriptor().Fields()
	for i := range fields.Len() {
		fd := fields.Get(i)
		if o := fd.ContainingOneof(); o != nil && !o.IsSynthetic() && o.Fields().Get(pick%o.Fields().Len()) != fd {
			continue
		}
		if fd.IsList() {
			l := out.Mutable(fd).List()
			l.Append(value(fd, func() protoreflect.Message { return l.NewElement().Message() }))
			continue
		}
		out.Set(fd, value(fd, func() protoreflect.Message { return out.NewField(fd).Message() }))
	}
	return out
}

// sentFields adds to sent the fields m has, and those of the messages in it.
func sentFields(t *testing.T, m protoreflect.Message, sent map[protoreflect.Name]map[string]bool) {
	t.Helper()
	switch in := m.Interface().(type) {
	case *anypb.Any:
		payload, err := in.UnmarshalNew()
		if err != nil {
			t.Fatal(err)
		}
		sentFields(t, payload.ProtoReflect(), sent)
		return
	case *timestamppb.Timestamp:
		return
	}
	name := m.Descriptor().Name()
	if sent[name] == nil {
		sent[name] = map[string]bool{}
	}
	m.Range(func(fd protoreflect.FieldDescriptor, v protoreflect.Value) bool {
		sent[name][string(fd.Name())] = true
		switch {
		case fd.Kind() != protoreflect.MessageKind:
		case fd.IsList():
			for i := range v.List().Len() {
				sentFields(t, v.List().Get(i).Message(), sent)
			}
		default:
			sentFields(t, v.Message(), sent)
		}
		return true
	})
}

// Whatever the owner's messages hold, a guest is sent the fields guestFields says, and guestFields says of every
// field, so one added to a message fails here until it is decided about.
func TestEveryFieldOfWhatAGuestIsSentIsDecided(t *testing.T) {
	g := store.Guest{ID: "ask-1"}
	v := newGuestView(g, []store.Thread{{ID: 1, Kind: store.CommentThread, Comments: []store.Comment{{ID: 1, Guest: store.GuestRef{ID: g.ID}}}}}, "x")
	sent := map[protoreflect.Name]map[string]bool{}
	for pick := range 2 {
		in := func(m proto.Message) proto.Message { return filled(t, m.ProtoReflect(), pick).Interface() }
		sentFields(t, v.snapshot(in(&appv1.ReviewSnapshot{}).(*appv1.ReviewSnapshot), store.Review{RootDir: "/work", DocPath: "x"}).ProtoReflect(), sent)
		sentFields(t, v.events(in(&appv1.ReviewEvents{}).(*appv1.ReviewEvents)).ProtoReflect(), sent)
		// Of all the messages declared, the guest gets as events those guestFields lists.
		protoregistry.GlobalFiles.RangeFilesByPackage(appv1.File_shit_app_v1_api_proto.Package(), func(f protoreflect.FileDescriptor) bool {
			for i := range f.Messages().Len() {
				mt, err := protoregistry.GlobalTypes.FindMessageByName(f.Messages().Get(i).FullName())
				if err != nil {
					t.Fatal(err)
				}
				if out := v.event(in(mt.Zero().Interface())); out != nil {
					sentFields(t, out.ProtoReflect(), sent)
				}
			}
			return true
		})
	}
	for name := range sent {
		if _, ok := guestFields[name]; !ok {
			t.Errorf("a guest is sent %s, which guestFields doesn't list", name)
		}
	}
	for name, decided := range guestFields {
		d := appv1.File_shit_app_v1_api_proto.Package().Append(name)
		mt, err := protoregistry.GlobalTypes.FindMessageByName(d)
		if err != nil {
			t.Fatal(err)
		}
		if sent[name] == nil {
			t.Errorf("no guest is sent %s, which guestFields lists", name)
		}
		gets, never := strings.Fields(decided.sent), strings.Fields(decided.withheld)
		fields := mt.Descriptor().Fields()
		for i := range fields.Len() {
			f := string(fields.Get(i).Name())
			switch {
			case slices.Contains(gets, f) == slices.Contains(never, f):
				t.Errorf("guestFields doesn't decide whether a guest gets %s.%s", name, f)
			case slices.Contains(gets, f) != sent[name][f]:
				t.Errorf("a guest is sent %s.%s: %v, want %v", name, f, sent[name][f], !sent[name][f])
			}
		}
		if n := len(gets) + len(never); n != fields.Len() {
			t.Errorf("guestFields lists %d fields of %s, which has %d", n, name, fields.Len())
		}
	}
}

// Whether the agent has a comment, or it waits, is told only of the guest's own, and only its own are marked so.
func TestAGuestIsToldWhichCommentsAreItsOwn(t *testing.T) {
	g := store.Guest{ID: "ask-1"}
	v := newGuestView(g, []store.Thread{
		{ID: 1, Kind: store.CommentThread, Comments: []store.Comment{{ID: 1, Author: store.Owner}, {ID: 2, Guest: store.GuestRef{ID: g.ID}}, {ID: 3, Guest: store.GuestRef{ID: "ask-2"}}}},
	}, "")
	th := &appv1.Thread{Id: 1}
	for id := range uint64(3) {
		th.Comments = append(th.Comments, &appv1.Comment{Id: id + 1, Thread: 1, PickedUp: true, Waiting: true})
	}
	for _, c := range v.thread(th).GetComments() {
		if own := c.GetId() == 2; c.GetOwn() != own || c.GetPickedUp() != own || c.GetWaiting() != own {
			t.Errorf("comment %d is sent as own %v, picked up %v, waiting %v; want all %v", c.GetId(), c.GetOwn(), c.GetPickedUp(), c.GetWaiting(), own)
		}
	}
	if m, _ := v.event(&appv1.CommentPickedUp{Comments: []uint64{1, 2, 3}}).(*appv1.CommentPickedUp); !slices.Equal(m.GetComments(), []uint64{2}) {
		t.Errorf("picking up all three tells the guest of %v, want its own", m.GetComments())
	}
}

// A shit rolled back from a newer one may hold events it doesn't know.
func TestAnEventTheInstanceDoesntKnowTellsItsRevision(t *testing.T) {
	v := newGuestView(store.Guest{}, nil, "")
	in := &appv1.ReviewEvents{Revision: 7, Events: []*appv1.Event{{
		Scope: appapi.Review("r1"), Revision: 7, Payload: &anypb.Any{TypeUrl: "type.googleapis.com/shit.app.v1.Newer", Value: []byte("secret")},
	}}}
	want := &appv1.Event{Scope: appapi.Review("r1"), Revision: 7}
	if got := v.events(in).GetEvents(); len(got) != 1 || !proto.Equal(got[0], want) {
		t.Errorf("events = %v, want %v", got, want)
	}
}
