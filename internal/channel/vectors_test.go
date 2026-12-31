package channel

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"sync"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// The vectors are what the TypeScript side must reproduce. Only -update rewrites them; anything else
// that changes them changes the protocol.
var update = flag.Bool("update", false, "rewrite "+vectorsPath)

const vectorsPath = "testdata/vectors.json"

type hexBytes []byte

func (b hexBytes) MarshalJSON() ([]byte, error) { return json.Marshal(hex.EncodeToString(b)) }

func (b *hexBytes) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	d, err := hex.DecodeString(s)
	*b = d
	return err
}

type vectorKey struct {
	Private hexBytes `json:"private"`
	Public  hexBytes `json:"public"`
}

type vectorHandshake struct {
	DeviceHello     hexBytes `json:"device_hello"`
	InitialHash     hexBytes `json:"initial_hash"`
	InitiationFrame hexBytes `json:"initiation_frame"`
	InitiationHash  hexBytes `json:"initiation_hash"`
	InstanceHello   hexBytes `json:"instance_hello"`
	ResponseFrame   hexBytes `json:"response_frame"`
	ConnectionID    hexBytes `json:"connection_id"`
	DeviceKey       hexBytes `json:"device_key"`
	InstanceKey     hexBytes `json:"instance_key"`
}

type vectorMessage struct {
	Direction string   `json:"direction"`
	Seq       uint64   `json:"seq"`
	TypeURL   string   `json:"type_url"`
	Value     hexBytes `json:"value"`
	Plaintext hexBytes `json:"plaintext"`
	AD        hexBytes `json:"ad"`
	Frame     hexBytes `json:"frame"`
}

// vectorPairing is a pairing handshake between the device's and the instance's static keys, with the
// same ephemeral keys as the channel's.
type vectorPairing struct {
	ProtocolName    string   `json:"protocol_name"`
	Prologue        hexBytes `json:"prologue"`
	Secret          hexBytes `json:"secret"`
	Fragment        string   `json:"fragment"`
	OfferID         hexBytes `json:"offer_id"`
	Hello           hexBytes `json:"pairing_hello"`
	InitiationFrame hexBytes `json:"initiation_frame"`
	Welcome         hexBytes `json:"pairing_welcome"`
	ResponseFrame   hexBytes `json:"response_frame"`
	ConnectionID    hexBytes `json:"connection_id"`
	// FirstFrame is the browser's first sealed message, an empty one, which proves it holds the secret.
	FirstFrame hexBytes `json:"first_frame"`
	Code       string   `json:"code"`
}

// vectorJoin is a join between the same keys, from a browser that asks as Ana and waits.
type vectorJoin struct {
	ProtocolName    string   `json:"protocol_name"`
	Prologue        hexBytes `json:"prologue"`
	Secret          hexBytes `json:"secret"`
	Fragment        string   `json:"fragment"`
	ShareID         hexBytes `json:"share_id"`
	Hello           hexBytes `json:"join_hello"`
	InitiationFrame hexBytes `json:"initiation_frame"`
	Welcome         hexBytes `json:"join_welcome"`
	ResponseFrame   hexBytes `json:"response_frame"`
	// BusyFrame is the response to the same initiation when too many browsers are joining.
	BusyFrame     hexBytes `json:"busy_frame"`
	ConnectionID  hexBytes `json:"connection_id"`
	Question      hexBytes `json:"join_question"`
	QuestionFrame hexBytes `json:"question_frame"`
	Answer        hexBytes `json:"join_answer"`
	AnswerFrame   hexBytes `json:"answer_frame"`
}

type vectorFile struct {
	Comment      string               `json:"comment"`
	ProtocolName string               `json:"protocol_name"`
	Prologue     hexBytes             `json:"prologue"`
	Keys         map[string]vectorKey `json:"keys"`
	// InstanceID is the id of the instance's static key.
	InstanceID string          `json:"instance_id"`
	Handshake  vectorHandshake `json:"handshake"`
	Messages   []vectorMessage `json:"messages"`
	Pairing    vectorPairing   `json:"pairing"`
	Join       vectorJoin      `json:"join"`
}

func TestVectors(t *testing.T) {
	got, err := json.MarshalIndent(buildVectors(t), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	if *update {
		if err := os.WriteFile(vectorsPath, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("the protocol no longer produces %s; if that is intended, run go test -run TestVectors -update and check the TypeScript side against them", vectorsPath)
	}
}

// recorder logs the frames both ends of a link send, in order.
type recorder struct {
	Transport
	mu     *sync.Mutex
	frames *[][]byte
}

func (r recorder) Send(ctx context.Context, frame []byte) error {
	r.mu.Lock()
	*r.frames = append(*r.frames, append([]byte{}, frame...))
	r.mu.Unlock()
	return r.Transport.Send(ctx, frame)
}

// buildVectors runs the protocol with fixed keys, ephemeral keys included.
func buildVectors(t *testing.T) vectorFile {
	ecdhKey := func(k *ecdh.PrivateKey) vectorKey { return vectorKey{k.Bytes(), k.PublicKey().Bytes()} }
	dev := fixedECDH(t, "vector device")
	instance := fixedECDH(t, "vector instance")
	eDevice, eInstance := fixedECDH(t, "vector device ephemeral"), fixedECDH(t, "vector instance ephemeral")

	v := vectorFile{
		Comment:      "Test vectors of the channel's protocol, written by internal/channel's TestVectors. Bytes are hex, public keys uncompressed P-256 points, private keys P-256 scalars.",
		ProtocolName: protocolName,
		Prologue:     prologue,
		Keys: map[string]vectorKey{
			"device_static":      ecdhKey(dev),
			"instance_static":    ecdhKey(instance),
			"device_ephemeral":   ecdhKey(eDevice),
			"instance_ephemeral": ecdhKey(eInstance),
		},
		InstanceID: InstanceID(instance.PublicKey().Bytes()),
	}

	l := newLink()
	var mu sync.Mutex
	var frames [][]byte
	devT := recorder{l.device, &mu, &frames}
	instT := recorder{l.instance, &mu, &frames}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	done := make(chan accepted, 1)
	go func() {
		s, k, err := accept(ctx, instT, instance, paired(dev), eInstance, ProtocolVersion)
		done <- accepted{s, k, err}
	}()
	devS, err := initiate(ctx, devT, dev, instance.PublicKey(), eDevice, ProtocolVersion)
	if err != nil {
		t.Fatal(err)
	}
	inst := <-done
	if inst.err != nil {
		t.Fatal(inst.err)
	}
	instS := inst.session
	if len(frames) != 2 {
		t.Fatalf("the handshake sent %d frames, want 2", len(frames))
	}
	hello, err := proto.Marshal(&channelv1.DeviceHello{ProtocolVersion: ProtocolVersion})
	if err != nil {
		t.Fatal(err)
	}
	v.Handshake.DeviceHello = hello
	v.Handshake.InitiationFrame = frames[0]
	if v.Handshake.InstanceHello, err = proto.Marshal(&channelv1.InstanceHello{ProtocolVersion: ProtocolVersion}); err != nil {
		t.Fatal(err)
	}
	v.Handshake.ResponseFrame = frames[1]
	v.Handshake.ConnectionID = devS.ConnectionID()

	// The intermediate values, so another implementation can tell where it departs: the device's
	// handshake run again with the same keys.
	hs := newInitiator(channelPattern, dev, instance.PublicKey())
	v.Handshake.InitialHash = newSymmetricState(protocolName).h
	var f channelv1.Frame
	if err := proto.Unmarshal(frames[0], &f); err != nil {
		t.Fatal(err)
	}
	if msg, err := hs.writeInitiation(eDevice, hello); err != nil || !bytes.Equal(msg, f.GetHandshakeInitiation()) {
		t.Fatalf("the device's initiation, run again, differs: %v", err)
	}
	v.Handshake.InitiationHash = hs.sym.h
	if err := proto.Unmarshal(frames[1], &f); err != nil {
		t.Fatal(err)
	}
	if _, err := hs.readResponse(f.GetHandshakeResponse()); err != nil {
		t.Fatal(err)
	}
	v.Handshake.DeviceKey, v.Handshake.InstanceKey = hs.sym.split()

	messages := []struct {
		from, to *Session
		dir      direction
		name     string
		seq      uint64
		text     string
	}{
		{devS, instS, deviceToInstance, "device_to_instance", 0, "first from the device"},
		{devS, instS, deviceToInstance, "device_to_instance", 1, "second from the device"},
		{instS, devS, instanceToDevice, "instance_to_device", 0, "first from the instance"},
	}
	for i, m := range messages {
		msg := wrapperspb.String(m.text)
		a, err := anypb.New(msg)
		if err != nil {
			t.Fatal(err)
		}
		pt, err := proto.MarshalOptions{Deterministic: true}.Marshal(a)
		if err != nil {
			t.Fatal(err)
		}
		if err := m.from.Send(ctx, msg); err != nil {
			t.Fatal(err)
		}
		got, err := m.to.Receive(ctx)
		if err != nil || !proto.Equal(got, a) {
			t.Fatalf("message %d received as %v, %v", i, got, err)
		}
		h := half{dir: m.dir, seq: m.seq}
		v.Messages = append(v.Messages, vectorMessage{
			Direction: m.name,
			Seq:       m.seq,
			TypeURL:   a.GetTypeUrl(),
			Value:     a.GetValue(),
			Plaintext: pt,
			AD:        h.ad(devS.ConnectionID()),
			Frame:     frames[2+i],
		})
	}
	v.Pairing = pairingVectors(t, ctx, dev, instance, eDevice, eInstance)
	v.Join = joinVectors(t, ctx, dev, instance, eDevice, eInstance)
	return v
}

func joinVectors(t *testing.T, ctx context.Context, browser, instance, eBrowser, eInstance *ecdh.PrivateKey) vectorJoin {
	secret := make([]byte, SecretSize)
	for i := range secret {
		secret[i] = byte(0x40 + i)
	}
	marshal := func(m proto.Message) []byte {
		b, err := proto.MarshalOptions{Deterministic: true}.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	question := &channelv1.JoinQuestion{Name: proto.String("Ana")}
	answer := &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_WAITING, OwnerName: "Sam", AsksOwner: true, Code: "0427"}
	link := PairingLink{InstanceKey: instance.PublicKey().Bytes(), Secret: secret}
	l := newLink()
	var mu sync.Mutex
	var frames [][]byte
	instT := recorder{l.instance, &mu, &frames}
	done := make(chan error, 1)
	go func() {
		done <- func() error {
			first, err := instT.Receive(ctx)
			if err != nil {
				return err
			}
			r, err := ReadJoin(instance, first)
			if err != nil {
				return err
			}
			s, err := r.answer(ctx, instT, secret, eInstance)
			if err != nil {
				return err
			}
			if _, err := s.Receive(ctx); err != nil {
				return err
			}
			return s.Send(ctx, answer)
		}()
	}()
	s, err := initiateJoin(ctx, recorder{l.device, &mu, &frames}, browser, link, eBrowser, ProtocolVersion)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, question); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	r, err := ReadJoin(instance, frames[0])
	if err != nil {
		t.Fatal(err)
	}
	busy, err := r.welcome(secret, eInstance, &channelv1.JoinWelcome{ProtocolVersion: ProtocolVersion, Busy: true})
	if err != nil {
		t.Fatal(err)
	}
	return vectorJoin{
		ProtocolName:    pskProtocolName,
		Prologue:        joinPrologue,
		Secret:          secret,
		Fragment:        link.Fragment(),
		ShareID:         ShareID(secret),
		Hello:           marshal(&channelv1.JoinHello{Share: ShareID(secret), ProtocolVersion: ProtocolVersion}),
		InitiationFrame: frames[0],
		Welcome:         marshal(&channelv1.JoinWelcome{ProtocolVersion: ProtocolVersion}),
		ResponseFrame:   frames[1],
		BusyFrame:       busy,
		ConnectionID:    s.ConnectionID(),
		Question:        marshal(question),
		QuestionFrame:   frames[2],
		Answer:          marshal(answer),
		AnswerFrame:     frames[3],
	}
}

func pairingVectors(t *testing.T, ctx context.Context, browser, instance, eBrowser, eInstance *ecdh.PrivateKey) vectorPairing {
	secret := make([]byte, SecretSize)
	for i := range secret {
		secret[i] = byte(0xff - i)
	}
	link := PairingLink{InstanceKey: instance.PublicKey().Bytes(), Secret: secret}
	l := newLink()
	var mu sync.Mutex
	var frames [][]byte
	type answered struct {
		code string
		err  error
	}
	done := make(chan answered, 1)
	go func() {
		r, err := readPairing(ctx, recorder{l.instance, &mu, &frames}, instance)
		if err != nil {
			done <- answered{err: err}
			return
		}
		_, err = r.answer(ctx, secret, PairingWelcome{Name: "build server"}, eInstance)
		done <- answered{r.Code(secret), err}
	}()
	browserS, _, err := initiatePairing(ctx, recorder{l.device, &mu, &frames}, browser, link, "Firefox on Linux", eBrowser, ProtocolVersion)
	if err != nil {
		t.Fatal(err)
	}
	if err := browserS.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	inst := <-done
	if inst.err != nil {
		t.Fatal(inst.err)
	}
	hello, err := proto.Marshal(&channelv1.PairingHello{Offer: PairingOfferID(secret), ProtocolVersion: ProtocolVersion, Description: "Firefox on Linux"})
	if err != nil {
		t.Fatal(err)
	}
	welcome, err := proto.Marshal(&channelv1.PairingWelcome{ProtocolVersion: ProtocolVersion, InstanceName: "build server"})
	if err != nil {
		t.Fatal(err)
	}
	return vectorPairing{
		ProtocolName:    pskProtocolName,
		Prologue:        pairingPrologue,
		Secret:          secret,
		Fragment:        link.Fragment(),
		OfferID:         PairingOfferID(secret),
		Hello:           hello,
		InitiationFrame: frames[0],
		Welcome:         welcome,
		ResponseFrame:   frames[1],
		ConnectionID:    browserS.ConnectionID(),
		FirstFrame:      frames[2],
		Code:            inst.code,
	}
}
