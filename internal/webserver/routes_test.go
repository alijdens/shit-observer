package webserver

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

func TestForInstanceServesOnlyItsID(t *testing.T) {
	const own = "q3JxV0d8pR2kM4tY7wNc9A"
	id := ""
	mux := http.NewServeMux()
	endpoint := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "endpoint") })
	mux.Handle(ChannelPattern, ForInstance(func() string { return id }, endpoint))
	mux.Handle(PairingPattern, ForInstance(func() string { return id }, endpoint))
	// Learned after the endpoints are registered, as the daemon learns it.
	id = own

	for _, tc := range []struct {
		path string
		want int
	}{
		{"/i/" + own + "/channel", http.StatusOK},
		{"/i/" + own + "/pair/channel", http.StatusOK},
		{"/i/r3JxV0d8pR2kM4tY7wNc9A/channel", http.StatusNotFound},
		{"/i/r3JxV0d8pR2kM4tY7wNc9A/pair/channel", http.StatusNotFound},
		{"/i/" + own + "x/channel", http.StatusNotFound},
		{"/i/q3JxV0d8pR2kM4tY7wNc9/channel", http.StatusNotFound},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if w.Code != tc.want {
			t.Errorf("GET %s = %d, want %d", tc.path, w.Code, tc.want)
		}
	}
}

func TestInstanceSaysTheIDOnceKnown(t *testing.T) {
	id := ""
	mux := http.NewServeMux()
	mux.Handle(InstancePattern, Instance(func() string { return id }))

	w := httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/instance", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("GET /instance before the id is known = %d, want 503", w.Code)
	}

	id = "q3JxV0d8pR2kM4tY7wNc9A"
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/instance", nil))
	if w.Code != http.StatusOK || w.Body.String() != `{"id":"q3JxV0d8pR2kM4tY7wNc9A"}`+"\n" || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("GET /instance = %d %q, Cache-Control %q; want 200 with the id, uncached", w.Code, w.Body, w.Header().Get("Cache-Control"))
	}
}

func TestReviewURL(t *testing.T) {
	got := ReviewURL("https://app.shit.observer", "q3JxV0d8pR2kM4tY7wNc9A", "PUBQAFNG")
	if want := "https://app.shit.observer/v/" + strconv.Itoa(int(Line)) + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG"; got != want {
		t.Errorf("ReviewURL = %s, want %s", got, want)
	}
}

func TestPairURL(t *testing.T) {
	got := PairURL("https://app.shit.observer", "offer")
	if want := "https://app.shit.observer/v/" + strconv.Itoa(int(Line)) + "/pair#offer"; got != want {
		t.Errorf("PairURL = %s, want %s", got, want)
	}
}
