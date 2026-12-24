// Package protogen holds the Go code generated from the .proto files in proto/, one package per proto
// package (shit/channel/v1 is the channel's handshake payloads, frames and acknowledged delivery;
// shit/app/v1 the envelope of requests, responses and events it carries; shit/relay/v1 the hosted
// relay's control connection).
package protogen

// buf at the version proto/buf.version pins ($DOLLAR is go generate's "$").
//go:generate sh -c "go run github.com/bufbuild/buf/cmd/buf@$DOLLAR(cat ../../proto/buf.version) generate --template ../../proto/buf.gen.yaml ../../proto"
