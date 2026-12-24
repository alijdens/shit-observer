package appapi

import (
	"context"
	"fmt"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/known/wrapperspb"
)

const (
	stringValue = "google.protobuf.StringValue"
	bytesValue  = "google.protobuf.BytesValue"
)

// rpc is a method declaration taking in and answering out, at level.
func rpc(name, in, out string, level descriptorpb.MethodOptions_IdempotencyLevel) *descriptorpb.MethodDescriptorProto {
	return &descriptorpb.MethodDescriptorProto{
		Name: proto.String(name), InputType: proto.String("." + in), OutputType: proto.String("." + out),
		Options: &descriptorpb.MethodOptions{IdempotencyLevel: level.Enum()},
	}
}

func queryRPC(name, in, out string) *descriptorpb.MethodDescriptorProto {
	return rpc(name, in, out, descriptorpb.MethodOptions_NO_SIDE_EFFECTS)
}

func commandRPC(name, in, out string) *descriptorpb.MethodDescriptorProto {
	return rpc(name, in, out, descriptorpb.MethodOptions_IDEMPOTENCY_UNKNOWN)
}

// services declares one service per list of methods, in a file of their own.
func services(t *testing.T, methods ...[]*descriptorpb.MethodDescriptorProto) []protoreflect.ServiceDescriptor {
	t.Helper()
	f := &descriptorpb.FileDescriptorProto{
		Name: proto.String("test.proto"), Package: proto.String("test"), Syntax: proto.String("proto3"),
		Dependency: []string{"google/protobuf/wrappers.proto"},
	}
	for i, ms := range methods {
		f.Service = append(f.Service, &descriptorpb.ServiceDescriptorProto{Name: proto.String(fmt.Sprintf("S%dService", i)), Method: ms})
	}
	fd, err := protodesc.NewFile(f, protoregistry.GlobalFiles)
	if err != nil {
		t.Fatal(err)
	}
	var out []protoreflect.ServiceDescriptor
	for i := range fd.Services().Len() {
		out = append(out, fd.Services().Get(i))
	}
	return out
}

func TestMismatchesHoldTheRouterToTheDeclaration(t *testing.T) {
	add := func(context.Context, Call, *wrapperspb.StringValue) (*wrapperspb.BytesValue, error) { return nil, nil }
	echoRPC, addRPC := queryRPC("Echo", stringValue, stringValue), commandRPC("Add", stringValue, bytesValue)
	for _, c := range []struct {
		name     string
		declared [][]*descriptorpb.MethodDescriptorProto
		extra    bool
		want     []string
	}{
		{name: "the same methods", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, addRPC}}},
		{name: "across services", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC}, {addRPC}}},
		{name: "a method registered but not declared", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, addRPC}}, extra: true,
			want: []string{"Nope is registered but not declared"}},
		{name: "a method declared but not registered", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, addRPC, queryRPC("Gone", stringValue, stringValue)}},
			want: []string{"Gone is declared but not registered"}},
		{name: "another request type", declared: [][]*descriptorpb.MethodDescriptorProto{{queryRPC("Echo", bytesValue, stringValue), addRPC}},
			want: []string{"Echo takes google.protobuf.StringValue, but is declared taking google.protobuf.BytesValue"}},
		{name: "another response type", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, commandRPC("Add", stringValue, stringValue)}},
			want: []string{"Add answers google.protobuf.BytesValue, but is declared answering google.protobuf.StringValue"}},
		{name: "a query declared as a command", declared: [][]*descriptorpb.MethodDescriptorProto{{commandRPC("Echo", stringValue, stringValue), addRPC}},
			want: []string{"Echo is registered as a query, but declared as a command"}},
		{name: "a command declared as a query", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, queryRPC("Add", stringValue, bytesValue)}},
			want: []string{"Add is registered as a command, but declared as a query"}},
		{name: "an idempotency level that is no kind", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, rpc("Add", stringValue, bytesValue, descriptorpb.MethodOptions_IDEMPOTENT)}},
			want: []string{"Add is declared IDEMPOTENT, which is neither a query nor a command"}},
		{name: "a method declared twice", declared: [][]*descriptorpb.MethodDescriptorProto{{echoRPC, addRPC}, {commandRPC("Echo", stringValue, stringValue)}},
			want: []string{"Echo is declared twice"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := NewRouter()
			Query(r, "Echo", echo)
			Command(r, "Add", add)
			if c.extra {
				Query(r, "Nope", echo)
			}
			if got := r.Mismatches(services(t, c.declared...)...); !slices.Equal(got, c.want) {
				t.Errorf("mismatches %q, want %q", got, c.want)
			}
		})
	}
}

func TestMismatchesRefuseAStreamingDeclaration(t *testing.T) {
	r := NewRouter()
	Query(r, "Echo", echo)
	m := queryRPC("Echo", stringValue, stringValue)
	m.ServerStreaming = proto.Bool(true)
	want := []string{"Echo is declared streaming, which the envelope doesn't carry"}
	if got := r.Mismatches(services(t, []*descriptorpb.MethodDescriptorProto{m})...); !slices.Equal(got, want) {
		t.Errorf("mismatches %q, want %q", got, want)
	}
}
