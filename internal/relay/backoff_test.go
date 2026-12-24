package relay

import (
	"testing"
	"time"
)

func TestBackoffDoublesToTheCapAndRestartsAfterASessionThatLasted(t *testing.T) {
	b := backoff{next: time.Second, min: time.Second, max: time.Minute}
	var got []time.Duration
	for range 8 {
		got = append(got, b.after(false, false))
	}
	want := []time.Duration{1, 2, 4, 8, 16, 32, 60, 60}
	for i, w := range want {
		if got[i] != w*time.Second {
			t.Fatalf("waits %v, want %v seconds", got, want)
		}
	}
	if d := b.after(true, false); d != time.Second {
		t.Errorf("after the drop of a session that lasted, wait %v, want 1s", d)
	}
	if d := b.after(false, false); d != 2*time.Second {
		t.Errorf("after the next failure, wait %v, want 2s", d)
	}
}

func TestBackoffAfterARefusalIsTheCap(t *testing.T) {
	for _, lasted := range []bool{false, true} {
		b := backoff{next: time.Second, min: time.Second, max: time.Minute}
		for range 3 {
			if d := b.after(lasted, true); d != time.Minute {
				t.Errorf("after a refusal (after a session that lasted: %v), wait %v, want the cap", lasted, d)
			}
		}
	}
}

func TestJitterStaysWithinHalfToWhole(t *testing.T) {
	seen := map[bool]bool{}
	for range 1000 {
		d := jitter(time.Minute)
		if d < 30*time.Second || d > time.Minute {
			t.Fatalf("jitter(1m) = %v, want within [30s, 1m]", d)
		}
		seen[d < 45*time.Second] = true
	}
	if len(seen) != 2 {
		t.Error("jitter(1m) never spread over both halves of its range")
	}
}
