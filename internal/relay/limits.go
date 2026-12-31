package relay

import (
	"fmt"
	"net/netip"
	"sync"
	"time"
)

// Limits bound what an IP or an instance takes of the relay, so that none floods it, guesses pairings
// through it, or uses it as a free pipe, while staying generous for reviewing docs.
// A zero bounds nothing, but for message sizes, which take
// DefaultLimits', since they protect the receiver, which holds a message whole.
type Limits struct {
	// ConnectionsPerIP bounds the connections an IP holds open, and NewConnectionsPerIP those it opens a
	// minute: control connections and browsers', not dial-backs.
	ConnectionsPerIP    int64
	NewConnectionsPerIP int64
	// PairingsPerIP bounds the pairing connections an IP opens a minute.
	PairingsPerIP int64
	// BrowsersPerInstance bounds the channel connections an instance id accepted that are open.
	BrowsersPerInstance int64
	// WaitingPerInstance bounds the channel connections waiting for an instance id's answer.
	WaitingPerInstance int64
	// PairingsPerInstance bounds the pairing connections an instance id accepted that are open, and
	// PairingBytes the bytes one of their splices carries in all.
	PairingsPerInstance, PairingBytes int64
	// JoinsPerIP bounds the joins an IP opens a minute, OpenJoinsPerIP those it holds open, and
	// JoinBytesPerIP the bytes the relay copies a day for its joins, a browser's or an instance's. Joins
	// count towards no other limit of an IP or an instance.
	JoinsPerIP, OpenJoinsPerIP, JoinBytesPerIP int64
	// JoinsPerInstance bounds the joins an instance id accepted that are open, WaitingJoinsPerInstance
	// those waiting for its answer, and JoinBytes the bytes one of their splices carries in all.
	JoinsPerInstance, WaitingJoinsPerInstance, JoinBytes int64
	// BrowserMessage and InstanceMessage bound a message from a browser and from an instance, in bytes.
	BrowserMessage, InstanceMessage int64
	// BytesPerInstance bounds the bytes the relay copies a day to and from an instance id's browsers, and
	// BytesPerIP those it copies for an IP, a browser's or an instance's.
	BytesPerInstance, BytesPerIP int64
	// PushesPerInstance bounds the notifications an instance id sends a minute, PushesPerIP those the
	// instances registered from an IP send, and PushesPerRelay those of every instance.
	PushesPerInstance, PushesPerIP, PushesPerRelay int64
	// PushesInFlight bounds the posts to push services waiting for their answer.
	PushesInFlight int64
	// MaxConnections bounds the WebSockets the relay holds open, whatever the addresses they come from.
	MaxConnections int64
}

const (
	// browserReadLimit bounds a message from a browser, which sends requests and comments, never a doc.
	browserReadLimit = 1 << 20
	// instanceReadLimit bounds a message from an instance, which sends a doc whole.
	instanceReadLimit = 16 << 20
)

// DefaultLimits are the relay's starting limits.
func DefaultLimits() Limits {
	return Limits{
		ConnectionsPerIP:    20,
		NewConnectionsPerIP: 60,
		PairingsPerIP:       10,
		BrowsersPerInstance: 32,
		WaitingPerInstance:  8,
		PairingsPerInstance: 8,
		PairingBytes:        64 << 10,
		// A page that waits for the owner joins again four times a minute, and several people may share
		// an address.
		JoinsPerIP:     60,
		OpenJoinsPerIP: 20,
		// A whole join is about a pairing's size, under 1 KiB, so a day of them at that rate is under
		// 100 MiB.
		JoinBytesPerIP:          128 << 20,
		JoinsPerInstance:        8,
		WaitingJoinsPerInstance: 8,
		JoinBytes:               64 << 10,
		BrowserMessage:          browserReadLimit,
		InstanceMessage:         instanceReadLimit,
		BytesPerInstance:        1 << 30,
		BytesPerIP:              1 << 30,
		PushesPerInstance:       60,
		PushesPerIP:             300,
		PushesPerRelay:          3000,
		PushesInFlight:          64,
		MaxConnections:          4000,
	}
}

// Limit is one of the relay's limits, which a connection went over.
type Limit int

const (
	LimitConnectionsPerIP Limit = iota + 1
	LimitNewConnectionsPerIP
	LimitPairingsPerIP
	LimitBrowsersPerInstance
	LimitWaitingPerInstance
	LimitPairingsPerInstance
	LimitPairingBytes
	LimitJoinsPerIP
	LimitOpenJoinsPerIP
	LimitJoinBytesPerIP
	LimitJoinsPerInstance
	LimitWaitingJoinsPerInstance
	LimitJoinBytes
	LimitMessageSize
	LimitBytesPerInstance
	LimitBytesPerIP
	LimitPushesPerInstance
	LimitPushesPerIP
	LimitPushesPerRelay
	LimitPushesInFlight
	LimitMaxConnections
)

// AllLimits lists every limit.
var AllLimits = []Limit{
	LimitConnectionsPerIP, LimitNewConnectionsPerIP, LimitPairingsPerIP, LimitBrowsersPerInstance,
	LimitWaitingPerInstance, LimitPairingsPerInstance, LimitPairingBytes,
	LimitJoinsPerIP, LimitOpenJoinsPerIP, LimitJoinBytesPerIP, LimitJoinsPerInstance, LimitWaitingJoinsPerInstance, LimitJoinBytes,
	LimitMessageSize, LimitBytesPerInstance, LimitBytesPerIP,
	LimitPushesPerInstance, LimitPushesPerIP, LimitPushesPerRelay, LimitPushesInFlight, LimitMaxConnections,
}

// String names l in the log.
func (l Limit) String() string {
	switch l {
	case LimitConnectionsPerIP:
		return "connections_per_ip"
	case LimitNewConnectionsPerIP:
		return "new_connections_per_ip"
	case LimitPairingsPerIP:
		return "pairings_per_ip"
	case LimitBrowsersPerInstance:
		return "browsers_per_instance"
	case LimitWaitingPerInstance:
		return "waiting_per_instance"
	case LimitPairingsPerInstance:
		return "pairings_per_instance"
	case LimitPairingBytes:
		return "pairing_bytes"
	case LimitJoinsPerIP:
		return "joins_per_ip"
	case LimitOpenJoinsPerIP:
		return "open_joins_per_ip"
	case LimitJoinBytesPerIP:
		return "join_bytes_per_ip"
	case LimitJoinsPerInstance:
		return "joins_per_instance"
	case LimitWaitingJoinsPerInstance:
		return "waiting_joins_per_instance"
	case LimitJoinBytes:
		return "join_bytes"
	case LimitMessageSize:
		return "message_size"
	case LimitBytesPerInstance:
		return "bytes_per_instance"
	case LimitBytesPerIP:
		return "bytes_per_ip"
	case LimitPushesPerInstance:
		return "pushes_per_instance"
	case LimitMaxConnections:
		return "max_connections"
	case LimitPushesPerIP:
		return "pushes_per_ip"
	case LimitPushesPerRelay:
		return "pushes_per_relay"
	case LimitPushesInFlight:
		return "pushes_in_flight"
	}
	return fmt.Sprintf("limit(%d)", int(l))
}

// reason is the close reason a connection over l gets. It names neither the IP nor the id.
func (l Limit) reason() string {
	switch l {
	case LimitConnectionsPerIP:
		return "too many connections open from this address"
	case LimitNewConnectionsPerIP:
		return "too many new connections from this address"
	case LimitPairingsPerIP:
		return "too many pairing attempts from this address"
	case LimitBrowsersPerInstance:
		return "too many browsers connected to this instance"
	case LimitWaitingPerInstance, LimitWaitingJoinsPerInstance:
		// A browser gets it before the instance accepted it, so it tells nothing of the instance.
		return "too many connections waiting, try again later"
	case LimitPairingsPerInstance:
		return "too many browsers pairing with this instance"
	case LimitPairingBytes:
		return "too much traffic for a pairing"
	case LimitJoinsPerIP:
		return "too many joins from this address"
	case LimitOpenJoinsPerIP:
		return "too many joins open from this address"
	case LimitJoinBytesPerIP:
		return "this address's traffic for joins is used up for the day"
	case LimitJoinsPerInstance:
		return "too many browsers joining through this instance"
	case LimitJoinBytes:
		return "too much traffic for a join"
	case LimitMessageSize:
		return "message too big"
	case LimitBytesPerInstance:
		return "this instance's traffic for the day is used up"
	case LimitBytesPerIP:
		return "this address's traffic for the day is used up"
	case LimitPushesPerInstance:
		return "too many notifications from this instance"
	case LimitMaxConnections:
		return "the relay is full"
	case LimitPushesPerIP:
		return "too many notifications from this address"
	case LimitPushesPerRelay, LimitPushesInFlight:
		return "the relay is sending too many notifications"
	}
	return "over the relay's limits"
}

const (
	minute = time.Minute
	day    = 24 * time.Hour
	// sweepEvery is how often the limiter forgets the counters whose windows passed.
	sweepEvery = time.Minute
)

// limiter keeps the counters the limits need, in memory: an entry per IP and per instance id, which it
// forgets once nothing holds it open and its windows have passed.
type limiter struct {
	l Limits

	mu    sync.Mutex
	ips   map[string]*ipCounts
	ids   map[string]*idCounts
	swept time.Time
	// pushes counts every instance's notifications, and posting the posts to push services in flight.
	pushes  window
	posting int64
}

type ipCounts struct {
	// ipBudget counts every connection but joins, which joins counts apart.
	ipBudget
	joins            ipBudget
	pairings, pushes window
}

// ipBudget is what an IP's connections spend, its joins or all the others: someone holding a share link
// must not take, from an address the owner's browsers share, what those need.
type ipBudget struct {
	open          int64
	conns, copied window
	// attempts counts every connection attempt, refused ones too, which conns stops counting at its
	// limit.
	attempts window
}

// quiet reports whether nothing holds b open and its windows have passed.
func (b *ipBudget) quiet(now time.Time) bool {
	return b.open == 0 && b.conns.count(now, minute) == 0 && b.attempts.count(now, minute) == 0 && b.copied.count(now, day) == 0
}

// budget returns what connections of kind spend.
func (c *ipCounts) budget(kind Kind) *ipBudget {
	if kind == KindJoin {
		return &c.joins
	}
	return &c.ipBudget
}

// ipLimits bound an ipBudget, each with the Limit that going over it hits.
type ipLimits struct {
	open, conns, copied          int64
	openHit, connsHit, copiedHit Limit
}

// perIP returns the limits of an IP's connections of kind.
func (l *limiter) perIP(kind Kind) ipLimits {
	if kind == KindJoin {
		return ipLimits{
			l.l.OpenJoinsPerIP, l.l.JoinsPerIP, l.l.JoinBytesPerIP,
			LimitOpenJoinsPerIP, LimitJoinsPerIP, LimitJoinBytesPerIP,
		}
	}
	return ipLimits{
		l.l.ConnectionsPerIP, l.l.NewConnectionsPerIP, l.l.BytesPerIP,
		LimitConnectionsPerIP, LimitNewConnectionsPerIP, LimitBytesPerIP,
	}
}

type idCounts struct {
	// open, pairing and joining count the channel, pairing and join connections the instance accepted, and
	// waiting and joinsWaiting the channel and join connections it hasn't answered yet.
	open, pairing, joining, waiting, joinsWaiting int64
	copied, pushes                                window
}

// window counts what happened since its start, until its length passes. It starts on the first count.
type window struct {
	start time.Time
	n     int64
}

// count returns w's count, zero once its window has passed.
func (w *window) count(now time.Time, length time.Duration) int64 {
	if now.Sub(w.start) >= length {
		*w = window{}
	}
	return w.n
}

// take adds n to w and reports whether that keeps it within max, adding nothing when it wouldn't.
func (w *window) take(now time.Time, length time.Duration, n, max int64) bool {
	if over(w.count(now, length)+n, max) {
		return false
	}
	if w.n == 0 {
		w.start = now
	}
	w.n += n
	return true
}

func over(n, max int64) bool {
	return max > 0 && n > max
}

func newLimiter(l Limits) *limiter {
	d := DefaultLimits()
	if l.BrowserMessage <= 0 {
		l.BrowserMessage = d.BrowserMessage
	}
	if l.InstanceMessage <= 0 {
		l.InstanceMessage = d.InstanceMessage
	}
	return &limiter{l: l, ips: map[string]*ipCounts{}, ids: map[string]*idCounts{}}
}

// ipKey is what an IP's limits count against: the address, or an IPv6 address's /64, which a single
// host often holds whole.
func ipKey(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	a = a.Unmap()
	if a.Is4() {
		return a.String()
	}
	p, _ := a.Prefix(64)
	return p.String()
}

func (l *limiter) ip(addr string) *ipCounts {
	k := ipKey(addr)
	c := l.ips[k]
	if c == nil {
		c = &ipCounts{}
		l.ips[k] = c
	}
	return c
}

func (l *limiter) id(id string) *idCounts {
	c := l.ids[id]
	if c == nil {
		c = &idCounts{}
		l.ids[id] = c
	}
	return c
}

// attempted counts an attempt to open a connection of kind from addr, before its upgrade, and returns the
// limit of those the address opens a minute once its attempts in its window, refused ones included, go
// over twice that limit. Upgrading and refusing such a flood would cost more than turning it away.
func (l *limiter) attempted(addr string, kind Kind) Limit {
	max := l.perIP(kind)
	if max.conns <= 0 {
		return 0
	}
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	b := l.ip(addr).budget(kind)
	b.attempts.take(now, minute, 1, 0)
	if over(b.attempts.n, 2*max.conns) {
		return max.connsHit
	}
	return 0
}

// connected counts a new connection against its IP, and returns what to call once it ends, or the limit
// it would go over. An attempt counts towards the connections and pairings an IP opens a minute even
// when another limit refuses it. A browser's instance counts it only once it accepted it (accepted).
func (l *limiter) connected(c Conn) (end func(), hit Limit) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	ip, max := l.ip(c.ClientIP), l.perIP(c.Kind)
	b := ip.budget(c.Kind)
	if !b.conns.take(now, minute, 1, max.conns) {
		return nil, max.connsHit
	}
	if c.Kind == KindPairing && !ip.pairings.take(now, minute, 1, l.l.PairingsPerIP) {
		return nil, LimitPairingsPerIP
	}
	if over(b.open+1, max.open) {
		return nil, max.openHit
	}
	// A browser whose traffic for the day is used up would be cut at its first message anyway.
	if c.Kind != KindControl && max.copied > 0 && b.copied.count(now, day) >= max.copied {
		return nil, max.copiedHit
	}
	return l.hold(&b.open), 0
}

// hold counts one more in n, and returns what takes it back. l.mu is held.
func (l *limiter) hold(n *int64) (release func()) {
	*n++
	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		*n--
	}
}

// waiting counts a channel or join connection to browser's id waiting for its instance's answer, and
// returns what to call once the instance answered or the wait ended, or the limit it would go over. A
// pairing connection doesn't count.
func (l *limiter) waiting(browser Conn) (done func(), hit Limit) {
	if browser.Kind == KindPairing {
		return func() {}, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	id := l.id(browser.ID)
	if browser.Kind == KindJoin {
		if over(id.joinsWaiting+1, l.l.WaitingJoinsPerInstance) {
			return nil, LimitWaitingJoinsPerInstance
		}
		return l.hold(&id.joinsWaiting), 0
	}
	if over(id.waiting+1, l.l.WaitingPerInstance) {
		return nil, LimitWaitingPerInstance
	}
	return l.hold(&id.waiting), 0
}

// accepted counts browser against its id once the instance dialled back for it, and returns what to
// call once its splice ends, or the limit it would go over. Only then does it take a browser slot and
// meet the instance's day, so that connections the instance never accepted cost it neither.
func (l *limiter) accepted(browser Conn) (end func(), hit Limit) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	id := l.id(browser.ID)
	// The instance dials back for every pairing connection without checking it, so pairing has a budget
	// of its own, which leaves the browsers' slots and day alone.
	if browser.Kind == KindPairing {
		if over(id.pairing+1, l.l.PairingsPerInstance) {
			return nil, LimitPairingsPerInstance
		}
		return l.hold(&id.pairing), 0
	}
	// Whoever holds a share link gets their joins accepted, so they have a budget of their own too.
	if browser.Kind == KindJoin {
		if over(id.joining+1, l.l.JoinsPerInstance) {
			return nil, LimitJoinsPerInstance
		}
		return l.hold(&id.joining), 0
	}
	if over(id.open+1, l.l.BrowsersPerInstance) {
		return nil, LimitBrowsersPerInstance
	}
	if l.l.BytesPerInstance > 0 && id.copied.count(now, day) >= l.l.BytesPerInstance {
		return nil, LimitBytesPerInstance
	}
	return l.hold(&id.open), 0
}

// splice returns the bytes a splice of kind carries in all, 0 for no limit, and the limit going over it
// hits. A whole pairing or join is under 1 KiB, so their splices are no pipe.
func (l *limiter) splice(kind Kind) (max int64, hit Limit) {
	switch kind {
	case KindPairing:
		return l.l.PairingBytes, LimitPairingBytes
	case KindJoin:
		return l.l.JoinBytes, LimitJoinBytes
	}
	return 0, 0
}

// copied counts size bytes copied between browser and the instance its id names, registered from
// instanceIP, and returns the limit that would go over, if any, counting nothing then. An IP that is
// both the browser's and the instance's counts them once. A pairing's or a join's bytes count against
// the IPs alone.
func (l *limiter) copied(browser Conn, instanceIP string, size int) Limit {
	now := time.Now()
	n := int64(size)
	l.mu.Lock()
	defer l.mu.Unlock()
	// The browser's accepted connection holds both its entries open, but the instance's IP may hold
	// nothing.
	id, max := l.id(browser.ID), l.perIP(browser.Kind)
	bip, iip := l.ip(browser.ClientIP).budget(browser.Kind), l.ip(instanceIP).budget(browser.Kind)
	instance := browser.Kind == KindChannel
	if instance && over(id.copied.count(now, day)+n, l.l.BytesPerInstance) {
		return LimitBytesPerInstance
	}
	if over(bip.copied.count(now, day)+n, max.copied) || over(iip.copied.count(now, day)+n, max.copied) {
		return max.copiedHit
	}
	if instance {
		id.copied.take(now, day, n, 0)
	}
	bip.copied.take(now, day, n, 0)
	if iip != bip {
		iip.copied.take(now, day, n, 0)
	}
	return 0
}

// sent counts size bytes browser sent before the instance accepted it, against the browser's IP alone,
// and returns the limit that would go over, if any, counting nothing then.
func (l *limiter) sent(browser Conn, size int) Limit {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	max := l.perIP(browser.Kind)
	if !l.ip(browser.ClientIP).budget(browser.Kind).copied.take(now, day, int64(size), max.copied) {
		return max.copiedHit
	}
	return 0
}

// pushed counts a notification the instance registered under id from instanceIP sends, and returns what
// to call once its post ends, or the limit it would go over, counting nothing then. Ids cost nothing to
// make, so the instance's address and the relay as a whole bound them too.
func (l *limiter) pushed(id, instanceIP string) (done func(), hit Limit) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweep(now)
	c, ip := l.id(id), l.ip(instanceIP)
	switch {
	case over(l.posting+1, l.l.PushesInFlight):
		return nil, LimitPushesInFlight
	case over(c.pushes.count(now, minute)+1, l.l.PushesPerInstance):
		return nil, LimitPushesPerInstance
	case over(ip.pushes.count(now, minute)+1, l.l.PushesPerIP):
		return nil, LimitPushesPerIP
	case over(l.pushes.count(now, minute)+1, l.l.PushesPerRelay):
		return nil, LimitPushesPerRelay
	}
	c.pushes.take(now, minute, 1, 0)
	ip.pushes.take(now, minute, 1, 0)
	l.pushes.take(now, minute, 1, 0)
	l.posting++
	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		l.posting--
	}, 0
}

// sweep forgets the entries nothing holds open whose windows have all passed, at most every sweepEvery,
// so IPs and ids gone quiet cost nothing.
func (l *limiter) sweep(now time.Time) {
	if now.Sub(l.swept) < sweepEvery {
		return
	}
	l.swept = now
	for k, c := range l.ips {
		if c.quiet(now) && c.joins.quiet(now) && c.pairings.count(now, minute) == 0 && c.pushes.count(now, minute) == 0 {
			delete(l.ips, k)
		}
	}
	for k, c := range l.ids {
		if c.open == 0 && c.pairing == 0 && c.joining == 0 && c.waiting == 0 && c.joinsWaiting == 0 && c.copied.count(now, day) == 0 && c.pushes.count(now, minute) == 0 {
			delete(l.ids, k)
		}
	}
}

// sockets counts the WebSockets the relay holds open against its ceiling, from before their upgrade
// until they end. A browser connection takes two, itself and its dial-back, so its dial-back is never
// refused.
type sockets struct {
	max     int64
	observe func(open int64)

	mu   sync.Mutex
	open int64
}

// take takes n sockets, and returns what gives them back, or false when fewer than n are free.
func (s *sockets) take(n int64) (release func(), ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if over(s.open+n, s.max) {
		return nil, false
	}
	s.open += n
	s.observe(s.open)
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.open -= n
		s.observe(s.open)
	}, true
}

// counted returns how many IPs and ids the limiter holds counters for.
func (l *limiter) counted() (ips, ids int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.ips), len(l.ids)
}
