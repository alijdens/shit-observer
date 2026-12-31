package webserver

import (
	"encoding/base64"
	"encoding/json"
	"net/http"

	"github.com/alijdens/shit-observer/internal/version"
)

// Every URL names the instance by its id, on loopback as on a relay, so one origin serves many instances.
// The pair link names none: its page derives the
// id from the instance key in its fragment.
const (
	ChannelPattern = "/i/{instance}/channel"
	PairingPattern = "/i/{instance}/pair/channel"
	// JoinPattern is the relay's alone: a review is shared only through one.
	JoinPattern = "/i/{instance}/join/channel"
)

// ReviewURL is the page of review on the instance named id, at origin, in the app of the line this
// binary speaks.
func ReviewURL(origin, id, review string) string {
	return origin + LinePath(Line) + "/i/" + id + "/r/" + review
}

// PairURL is the pair page at origin, in the app of the line this binary speaks, with the offer in
// fragment.
func PairURL(origin, fragment string) string {
	return origin + LinePath(Line) + "/pair#" + fragment
}

// JoinURL is the page that asks into a shared review, at origin, in the app of the line this binary speaks,
// with the share link's key and secret in fragment.
func JoinURL(origin, fragment string) string {
	return origin + LinePath(Line) + "/join#" + fragment
}

// AccessURL is the approval page of the access request with id, at origin, a loopback one,
// or "" without an origin, where no page is served.
func AccessURL(origin, id string) string {
	if origin == "" {
		return ""
	}
	return origin + "/access/" + id
}

// ForInstance serves h on ChannelPattern or PairingPattern for the instance id returns, and Not Found
// for any other. id is called on each request, so it may be learned after the endpoint is registered.
func ForInstance(id func() string, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("instance") != id() {
			http.NotFound(w, r)
			return
		}
		h.ServeHTTP(w, r)
	})
}

// InstancePattern is where the daemon's web server says which instance it is, answered by Instance. A
// page pinned to another instance learns from it that shit was reset here; the relay has no such answer.
const InstancePattern = "GET /instance"

// Instance answers InstancePattern with the instance id returns, as {"id": "<id>"}, or 503 while it is
// empty. id is called on each request, so it may be learned after the endpoint is registered.
func Instance(id func() string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		own := id()
		if own == "" {
			http.Error(w, "instance not started", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		// A new instance must show at once, after a reset.
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(struct {
			ID string `json:"id"`
		}{own})
	})
}

// HealthPattern is where a server tells its version and Line, the line of the latest app it serves, as
// {"version", "commit", "protocol_version"}, answered by Health. An app of an older line than the relay's
// says from it that shit needs updating.
const HealthPattern = "GET /health"

// Health answers HealthPattern.
func Health(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(struct {
		Version         string `json:"version"`
		Commit          string `json:"commit"`
		ProtocolVersion uint32 `json:"protocol_version"`
	}{version.Version, version.Commit, Line})
}

// PushKeyPattern is where the app learns the sender key to subscribe browsers with, answered by PushKey.
const PushKeyPattern = "GET /push/key"

// PushKey answers PushKeyPattern with key, the relay's sender public key, uncompressed, as
// {"key": "<base64url>"}, or {"key": null} for nil: no notifications, as on loopback.
func PushKey(key []byte) http.Handler {
	var k *string
	if key != nil {
		s := base64.RawURLEncoding.EncodeToString(key)
		k = &s
	}
	body, _ := json.Marshal(struct {
		Key *string `json:"key"`
	}{k})
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		// A new key must reach browsers at once, so they subscribe with it.
		w.Header().Set("Cache-Control", "no-store")
		w.Write(body)
	})
}
