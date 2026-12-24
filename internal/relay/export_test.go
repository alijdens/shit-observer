package relay

import "time"

func SetRegisterTimeout(r *Relay, d time.Duration) { r.registerTimeout = d }

func SetTokenLife(r *Relay, d time.Duration) { r.tokenLife = d }

func SetClientLiveness(c *Client, ping, idle time.Duration) {
	c.pingInterval, c.idleTimeout = ping, idle
}

func SetClientBackoff(c *Client, min, max time.Duration) { c.minBackoff, c.maxBackoff = min, max }

func SetClientControlVersion(c *Client, v uint32) { c.version = v }

func SetControlVersion(r *Relay, v uint32) { r.controlVersion = v }

// OnClientState calls f with each state c records, from c's goroutines.
func OnClientState(c *Client, f func(ClientState)) { c.changed = f }

// OnClientWait calls f with each wait c picks before reconnecting, from c's goroutine.
func OnClientWait(c *Client, f func(time.Duration)) { c.waited = f }

// Counted returns how many IPs and instance ids r's limits hold counters for.
func Counted(r *Relay) (ips, ids int) { return r.limiter.counted() }

// Charged returns the bytes r's limits counted for instance id today.
func Charged(r *Relay, id string) int64 {
	r.limiter.mu.Lock()
	defer r.limiter.mu.Unlock()
	return r.limiter.id(id).copied.n
}

// Pushes returns the notifications r's limits counted this minute for instance id, for ip and for the
// whole relay.
func Pushes(r *Relay, id, ip string) [3]int64 {
	r.limiter.mu.Lock()
	defer r.limiter.mu.Unlock()
	return [3]int64{r.limiter.id(id).pushes.n, r.limiter.ip(ip).pushes.n, r.limiter.pushes.n}
}

// ChargedIP returns the bytes r's limits counted for ip today.
func ChargedIP(r *Relay, ip string) int64 {
	r.limiter.mu.Lock()
	defer r.limiter.mu.Unlock()
	return r.limiter.ip(ip).copied.n
}
