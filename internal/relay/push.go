package relay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

// The relay is the one sender of notifications: an instance encrypts each one to a browser's subscription
// and hands it over on its control connection, and the relay signs it with its sender key (VAPID, RFC
// 8292) and posts it to the subscription's push service, never reading it.

const (
	// maxPushPayload is the largest body every push service takes (RFC 8030, section 7.2).
	maxPushPayload = 4096
	// maxPushTopic is the longest topic, of base64url characters (RFC 8030, section 5.4).
	maxPushTopic = 32
	// vapidLife is how long a VAPID token is valid: push services refuse more than 24 hours.
	vapidLife = 12 * time.Hour
	// pushTimeout bounds a post to a push service.
	pushTimeout = 30 * time.Second
)

// pushHosts are the hosts of the push services browsers subscribe with: Google's (Chrome, Edge on
// Android), Mozilla's and Apple's, and Microsoft's (Edge on Windows), which spreads over many
// subdomains. The relay posts nowhere else, so an instance can't use it to reach an arbitrary host.
var (
	pushHosts       = []string{"fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"}
	pushHostDomains = []string{"notify.windows.com"}
)

// pushService is the relay's name for the push service at host, the entry of pushHosts or pushHostDomains
// it matches, or "" for none. A subdomain is the instance's choice, so it is one the relay logs by its
// domain alone: only lowercase letters, digits, hyphens and dots, which an error names as they are.
func pushService(host string) string {
	for _, h := range pushHosts {
		if host == h {
			return h
		}
	}
	for _, d := range pushHostDomains {
		if sub, ok := strings.CutSuffix(host, "."+d); ok && sub != "" && strings.Trim(sub, "abcdefghijklmnopqrstuvwxyz0123456789-.") == "" {
			return d
		}
	}
	return ""
}

// NewPushKey makes a sender key: a P-256 key pair, as VAPID signs with.
func NewPushKey() (*ecdsa.PrivateKey, error) {
	return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
}

// MarshalPushKey writes key as a PEM PKCS #8 private key, as ParsePushKey reads it.
func MarshalPushKey(key *ecdsa.PrivateKey) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// ParsePushKey reads a sender key written by MarshalPushKey.
func ParsePushKey(b []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(b)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("not a PEM private key")
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := k.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("not a P-256 key")
	}
	return key, nil
}

// PushPublicKey is key's public half, uncompressed, as browsers subscribe with it and VAPID's k
// parameter carries it.
func PushPublicKey(key *ecdsa.PrivateKey) []byte {
	pub, err := key.PublicKey.ECDH()
	if err != nil {
		// A P-256 key ParsePushKey or NewPushKey returned always converts.
		panic(err)
	}
	return pub.Bytes()
}

// pusher signs and posts the instances' notifications.
type pusher struct {
	key *ecdsa.PrivateKey
	// k is the public key, base64url, for the Authorization header.
	k string
	// subject is who push services contact about the relay's pushes: the app's origin.
	subject string
	client  *http.Client
}

func newPusher(key *ecdsa.PrivateKey, subject string, client *http.Client) *pusher {
	c := &http.Client{Timeout: pushTimeout}
	if client != nil {
		*c = *client
	}
	// A redirect would take the post to a host the relay didn't check.
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &pusher{key: key, k: base64.RawURLEncoding.EncodeToString(PushPublicKey(key)), subject: subject, client: c}
}

// checkPush returns p's endpoint and the relay's name for its push service, or false when the relay
// doesn't send p.
func checkPush(p *relayv1.Push) (*url.URL, string, bool) {
	u, err := url.Parse(p.GetEndpoint())
	if err != nil || u.Scheme != "https" || u.User != nil || (u.Port() != "" && u.Port() != "443") {
		return nil, "", false
	}
	service := pushService(u.Hostname())
	if service == "" {
		return nil, "", false
	}
	if n := len(p.GetPayload()); n == 0 || n > maxPushPayload {
		return nil, "", false
	}
	if t := p.GetTopic(); len(t) > maxPushTopic || strings.Trim(t, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") != "" {
		return nil, "", false
	}
	return u, service, true
}

var urgencies = map[relayv1.Push_Urgency]string{
	relayv1.Push_URGENCY_VERY_LOW: "very-low",
	relayv1.Push_URGENCY_LOW:      "low",
	relayv1.Push_URGENCY_NORMAL:   "normal",
	relayv1.Push_URGENCY_HIGH:     "high",
}

// send posts p to endpoint u, signed for u's origin, and returns the push service's status. Its error
// names the host by service, the relay's name for it.
func (s *pusher) send(ctx context.Context, u *url.URL, service string, p *relayv1.Push) (int, error) {
	// The endpoint's origin, without the default port checkPush allows.
	token, err := s.token("https://"+u.Hostname(), time.Now())
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(p.GetPayload()))
	if err != nil {
		return 0, err
	}
	h := req.Header
	h.Set("Authorization", "vapid t="+token+", k="+s.k)
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Encoding", "aes128gcm")
	h.Set("TTL", strconv.FormatUint(uint64(p.GetTtl()), 10))
	if v, ok := urgencies[p.GetUrgency()]; ok {
		h.Set("Urgency", v)
	}
	if t := p.GetTopic(); t != "" {
		h.Set("Topic", t)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		// The URL error names the whole endpoint, and the one it wraps may still name the host, a subdomain
		// the instance chose.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return 0, errors.New(strings.ReplaceAll(err.Error(), u.Hostname(), service))
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
	return resp.StatusCode, nil
}

// token is a VAPID token for audience, the push service's origin, signed with ES256 (RFC 8292, section 2).
func (s *pusher) token(audience string, now time.Time) (string, error) {
	claims, err := json.Marshal(struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}{audience, now.Add(vapidLife).Unix(), s.subject})
	if err != nil {
		return "", err
	}
	b64 := base64.RawURLEncoding.EncodeToString
	signed := b64([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + b64(claims)
	digest := sha256.Sum256([]byte(signed))
	r, sig, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		return "", err
	}
	// JWS's ES256 is r and s as 32 bytes each, not ASN.1.
	raw := make([]byte, 64)
	r.FillBytes(raw[:32])
	sig.FillBytes(raw[32:])
	return signed + "." + b64(raw), nil
}

// push sends p for inst in the background, unless p isn't one the relay sends or it would go over a
// limit. Neither closes the control connection: that would cut the instance off from its browsers. p is
// checked before the limits, and they all at once, so that a dropped push spends none of them.
func (r *Relay) push(inst *Instance, p *relayv1.Push) {
	u, service, ok := checkPush(p)
	if !ok {
		r.observer.PushRefused()
		return
	}
	if !r.track() {
		return
	}
	done, hit := r.limiter.pushed(inst.id, inst.ip)
	if hit != 0 {
		r.wg.Done()
		r.observer.Limited(hit)
		return
	}
	go func() {
		defer r.wg.Done()
		code, err := r.pusher.send(r.ctx, u, service, p)
		done()
		switch {
		case err != nil:
			if r.ctx.Err() == nil {
				r.observer.PushFailed(service, 0, err)
			}
		case code == http.StatusNotFound || code == http.StatusGone:
			r.pushGone(inst.id, p.GetEndpoint())
		case code < 200 || code > 299:
			r.observer.PushFailed(service, code, nil)
		}
	}()
}

// pushGone tells the instance registered under id, by now maybe on a newer control connection, that the
// subscription at endpoint is gone.
func (r *Relay) pushGone(id, endpoint string) {
	inst, ok := r.Lookup(id)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.ctx, r.tokenLife)
	defer cancel()
	err := inst.send(ctx, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_PushGone{PushGone: &relayv1.PushGone{Endpoint: endpoint}}})
	if err != nil {
		slog.Debug("relay couldn't send PushGone", "err", err)
	}
}
