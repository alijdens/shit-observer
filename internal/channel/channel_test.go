package channel

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/wrapperspb"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

func established(t *testing.T) (*link, *Session, *Session) {
	t.Helper()
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	l := newLink()
	dev, err, inst := connect(t, l, device, key.PublicKey(), key, paired(device))
	if err != nil || inst.err != nil {
		t.Fatalf("handshake: device %v, instance %v", err, inst.err)
	}
	return l, dev, inst.session
}

func send(t *testing.T, s *Session, text string) {
	t.Helper()
	if err := s.Send(context.Background(), wrapperspb.String(text)); err != nil {
		t.Fatal(err)
	}
}

func receive(t *testing.T, s *Session) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := s.Receive(ctx)
	if err != nil {
		return "", err
	}
	var v wrapperspb.StringValue
	if err := a.UnmarshalTo(&v); err != nil {
		t.Fatal(err)
	}
	return v.GetValue(), nil
}

func expect(t *testing.T, s *Session, want string) {
	t.Helper()
	got, err := receive(t, s)
	if err != nil || got != want {
		t.Fatalf("received %q, %v; want %q", got, err, want)
	}
}

func TestPairedDevicesExchangeTypedMessages(t *testing.T) {
	devices := []*ecdh.PrivateKey{fixedECDH(t, "first"), fixedECDH(t, "second"), fixedECDH(t, "third")}
	key := fixedECDH(t, "instance")
	for i, d := range devices {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			l := newLink()
			dev, err, inst := connect(t, l, d, key.PublicKey(), key, paired(devices...))
			if err != nil || inst.err != nil {
				t.Fatalf("handshake: device %v, instance %v", err, inst.err)
			}
			if !bytes.Equal(inst.deviceKey, d.PublicKey().Bytes()) {
				t.Error("Accept returned another device's static key")
			}
			if !bytes.Equal(dev.ConnectionID(), inst.session.ConnectionID()) {
				t.Error("the two ends disagree on the connection id")
			}
			send(t, dev, "one")
			send(t, dev, "two")
			send(t, inst.session, "three")
			expect(t, inst.session, "one")
			expect(t, inst.session, "two")
			expect(t, dev, "three")
		})
	}
}

func TestAlteredReplayedOrReorderedMessagesAreRejected(t *testing.T) {
	sealed := func(t *testing.T, frame []byte) *channelv1.Frame {
		var f channelv1.Frame
		if err := proto.Unmarshal(frame, &f); err != nil {
			t.Fatal(err)
		}
		return &f
	}
	marshal := func(t *testing.T, f *channelv1.Frame) []byte {
		b, err := proto.Marshal(f)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	tests := map[string]func(t *testing.T, l *link, inst *Session){
		"altered": func(t *testing.T, l *link, inst *Session) {
			f := sealed(t, take(t, l.toInstance))
			f.GetSealed().Ciphertext[0] ^= 1
			l.toInstance <- marshal(t, f)
		},
		"replayed": func(t *testing.T, l *link, inst *Session) {
			first, _ := take(t, l.toInstance), take(t, l.toInstance)
			l.toInstance <- first
			expect(t, inst, "one")
			l.toInstance <- first
		},
		"reordered": func(t *testing.T, l *link, inst *Session) {
			first, second := take(t, l.toInstance), take(t, l.toInstance)
			l.toInstance <- second
			l.toInstance <- first
		},
		// The sequence number check alone would let this one through.
		"reordered with its sequence number rewritten": func(t *testing.T, l *link, inst *Session) {
			take(t, l.toInstance)
			f := sealed(t, take(t, l.toInstance))
			f.GetSealed().Seq = 0
			l.toInstance <- marshal(t, f)
		},
		// Each direction has its own key and its own direction byte in the authenticated data.
		"sent back to the instance": func(t *testing.T, l *link, inst *Session) {
			for range 2 {
				take(t, l.toInstance)
			}
			send(t, inst, "to device")
			l.toInstance <- take(t, l.toDevice)
		},
	}
	for name, tamper := range tests {
		t.Run(name, func(t *testing.T) {
			l, dev, inst := established(t)
			send(t, dev, "one")
			send(t, dev, "two")
			tamper(t, l, inst)
			if got, err := receive(t, inst); !errors.Is(err, ErrRejected) {
				t.Fatalf("received %q, %v; want ErrRejected", got, err)
			}
			if !l.instance.isClosed() {
				t.Error("the connection stayed open after a rejected message")
			}
			if err := inst.Send(context.Background(), wrapperspb.String("more")); err == nil {
				t.Error("Send succeeded after a rejected message")
			}
		})
	}
}

func TestHandshakeRefusesDevicesNotPaired(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	tests := []struct {
		name    string
		trusted Trusted
	}{
		{"another device paired", paired(fixedECDH(t, "another device"))},
		{"none paired", paired()},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			l := newLink()
			ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
			defer cancel()
			accepted := make(chan error, 1)
			go func() {
				_, _, err := Accept(ctx, l.instance, key, tc.trusted)
				accepted <- err
			}()
			dev, err := Initiate(ctx, readsAfterClose{l.device}, device, key.PublicKey())
			if err := <-accepted; !errors.Is(err, ErrUntrusted) {
				t.Errorf("Accept = %v, want ErrUntrusted", err)
			}
			if dev != nil || !errors.Is(err, ErrNotPaired) {
				t.Errorf("Initiate = %v, want ErrNotPaired", err)
			}
			if !l.instance.isClosed() {
				t.Error("the instance left the connection open after refusing")
			}
		})
	}
}

// readsAfterClose is a device's end of a link that reads only once the instance has closed it, as a
// device does when the instance's refusal and close both land before it reads.
type readsAfterClose struct{ *memTransport }

func (r readsAfterClose) Receive(ctx context.Context) ([]byte, error) {
	select {
	case <-r.closed:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return r.memTransport.Receive(ctx)
}

// Only a device the instance can name, and isn't paired, is told so: the answer is the instance's word
// that it isn't paired, which the device unpairs on.
func TestAnswerSaysNotPairedOnlyToAKeyKnownNotToBePaired(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	storeDown := errors.New("database is locked")
	tests := []struct {
		name     string
		trusted  Trusted
		tamper   func(first []byte) []byte
		answered bool
		want     error
	}{
		{name: "paired", trusted: paired(device)},
		{name: "not paired", trusted: paired(), answered: true, want: ErrUntrusted},
		{name: "the lookup failed", trusted: func(context.Context, []byte) error { return storeDown }, want: storeDown},
		{name: "not an initiation", trusted: paired(), tamper: func([]byte) []byte { return []byte("garbage") }, want: ErrHandshake},
		{name: "altered initiation", trusted: paired(), tamper: func(f []byte) []byte { f[len(f)-1] ^= 1; return f }, want: ErrHandshake},
		{name: "for another instance", trusted: paired(), tamper: func([]byte) []byte {
			return initiation(t, device, fixedECDH(t, "another instance").PublicKey())
		}, want: ErrHandshake},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			first := initiation(t, device, key.PublicKey())
			if tc.tamper != nil {
				first = tc.tamper(first)
			}
			answer, err := Answer(context.Background(), key, first, tc.trusted)
			if tc.want == nil && err != nil || tc.want != nil && !errors.Is(err, tc.want) {
				t.Errorf("Answer = %v, want %v", err, tc.want)
			}
			if got := answer != nil; got != tc.answered {
				t.Errorf("answered: %v, want %v", got, tc.answered)
			}
		})
	}
}

// initiation is the first frame of device's handshake against the instance key pinned.
func initiation(t *testing.T, device *ecdh.PrivateKey, pinned *ecdh.PublicKey) []byte {
	t.Helper()
	l := newLink()
	go func() { _, _ = Initiate(context.Background(), l.device, device, pinned) }()
	f := take(t, l.toInstance)
	l.device.Close()
	return f
}

// notPairedAttempt starts device's handshake against key's instance, which hasn't paired it, and returns
// the attempt's link, the instance's answer to it, and the attempt's outcome once the test answers it.
func notPairedAttempt(t *testing.T, device, key *ecdh.PrivateKey) (*link, []byte, <-chan error) {
	t.Helper()
	l := newLink()
	done := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		_, err := Initiate(ctx, l.device, device, key.PublicKey())
		done <- err
	}()
	answer, err := Answer(context.Background(), key, take(t, l.toInstance), paired())
	if answer == nil {
		t.Fatalf("Answer = %v, without an answer", err)
	}
	return l, answer, done
}

func TestDeviceUnpairsOnlyOnTheInstancesAnswerToThisAttempt(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")

	l, answer, done := notPairedAttempt(t, device, key)
	l.toDevice <- answer
	if err := <-done; !errors.Is(err, ErrNotPaired) {
		t.Errorf("the answer itself: Initiate = %v, want ErrNotPaired", err)
	}

	// Made for an earlier attempt, as a relay or anyone who recorded it could send it again.
	l, _, done = notPairedAttempt(t, device, key)
	l.toDevice <- answer
	if err := <-done; !errors.Is(err, ErrHandshake) || errors.Is(err, ErrNotPaired) {
		t.Errorf("an earlier attempt's answer: Initiate = %v, want ErrHandshake", err)
	}

	for i, at := range []int{pubLen, len(answer) - 1} {
		l, answer, done := notPairedAttempt(t, device, key)
		answer[at] ^= 1
		l.toDevice <- answer
		if err := <-done; !errors.Is(err, ErrHandshake) || errors.Is(err, ErrNotPaired) {
			t.Errorf("altered answer %d: Initiate = %v, want ErrHandshake", i, err)
		}
	}
}

// A device of another version learns that first, and is told to update rather than to pair.
func TestNotPairedAnswerCarriesTheInstancesVersion(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	l := newLink()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		e, _ := ecdh.P256().GenerateKey(rand.Reader)
		_, _, err := accept(ctx, l.instance, key, paired(), e, ProtocolVersion+1)
		done <- err
	}()
	e, _ := ecdh.P256().GenerateKey(rand.Reader)
	_, err := initiate(ctx, l.device, device, key.PublicKey(), e, ProtocolVersion)
	var v *VersionError
	if !errors.As(err, &v) || v.Peer != ProtocolVersion+1 {
		t.Errorf("Initiate = %v, want the instance's version %d", err, ProtocolVersion+1)
	}
	if err := <-done; !errors.Is(err, ErrUntrusted) {
		t.Errorf("Accept = %v, want ErrUntrusted", err)
	}
}

func TestHandshakeFailsAgainstAnotherInstance(t *testing.T) {
	device := fixedECDH(t, "device")
	l := newLink()
	pinned := fixedECDH(t, "paired instance").PublicKey()
	dev, err, inst := connect(t, l, device, pinned, fixedECDH(t, "another instance"), paired(device))
	if !errors.Is(inst.err, ErrHandshake) {
		t.Errorf("Accept = %v, want ErrHandshake", inst.err)
	}
	if dev != nil || err == nil {
		t.Error("the device's handshake succeeded")
	}
}

func TestEndsOnDifferentProtocolVersionsRefuseToTalk(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	for _, tc := range []struct{ device, instance uint32 }{
		{ProtocolVersion, ProtocolVersion + 1},
		{ProtocolVersion + 1, ProtocolVersion},
	} {
		l := newLink()
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		done := make(chan error, 1)
		go func() {
			e, _ := ecdh.P256().GenerateKey(rand.Reader)
			_, _, err := accept(ctx, l.instance, key, paired(device), e, tc.instance)
			done <- err
		}()
		e, _ := ecdh.P256().GenerateKey(rand.Reader)
		_, devErr := initiate(ctx, l.device, device, key.PublicKey(), e, tc.device)
		instErr := <-done
		var dv, iv *VersionError
		if !errors.As(devErr, &dv) || dv.Peer != tc.instance {
			t.Errorf("version %d: the device got %v, want the instance's version %d", tc.device, devErr, tc.instance)
		}
		if !errors.As(instErr, &iv) || iv.Peer != tc.device {
			t.Errorf("version %d: the instance got %v, want the device's version %d", tc.device, instErr, tc.device)
		}
	}
}

func TestAlteredHandshakeFails(t *testing.T) {
	device := fixedECDH(t, "device")
	key := fixedECDH(t, "instance")
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()

	// Flips the last byte of the initiation, in the payload's tag.
	l := newLink()
	sent := make(chan []byte, 1)
	l.device.send = sent
	go func() {
		f := <-sent
		f[len(f)-1] ^= 1
		l.toInstance <- f
	}()
	done := make(chan error, 1)
	go func() {
		_, _, err := Accept(ctx, l.instance, key, paired(device))
		done <- err
	}()
	if _, err := Initiate(ctx, l.device, device, key.PublicKey()); err == nil {
		t.Error("the device's handshake succeeded")
	}
	if err := <-done; !errors.Is(err, ErrHandshake) {
		t.Errorf("Accept = %v, want ErrHandshake", err)
	}
}
