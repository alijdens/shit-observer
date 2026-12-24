package update

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/githubtest"
)

const sumA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// serveSums serves sums as the latest release's SHA256SUMS.
func serveSums(t *testing.T, sums string) Channel {
	r := githubtest.Serve(t)
	r.Publish("0.8.0", map[string][]byte{"SHA256SUMS": []byte(sums)})
	return Channel{URL: r.URL}
}

// Latest reads the version from the platform's line, whatever the others hold.
func TestLatest(t *testing.T) {
	ch := serveSums(t, sumA+"  shit-0.8.0-darwin-arm64.tar.gz\n"+sumA+" *shit-0.8.0-rc.1-linux-amd64.tar.gz\n"+sumA+"  shit-x-linux-arm64.tar.gz\n")
	for _, tc := range []struct{ os, arch, want string }{{"darwin", "arm64", "0.8.0"}, {"linux", "amd64", "0.8.0-rc.1"}} {
		v, err := ch.Latest(context.Background(), tc.os, tc.arch)
		if err != nil || v.String() != tc.want {
			t.Errorf("Latest(%s/%s) = %q, %v; want %s", tc.os, tc.arch, v, err, tc.want)
		}
	}
}

func TestLatestErrors(t *testing.T) {
	for _, tc := range []struct{ name, sums, want string }{
		{"no archive for the platform", sumA + "  shit-0.8.0-linux-arm64.tar.gz\n", "the channel has no shit for linux/riscv64 ("},
		{"malformed version", sumA + "  shit-0.8.0;evil-linux-riscv64.tar.gz\n", "lists a shit for linux/riscv64 whose version isn't a release's"},
		{"malformed sum", "abc  shit-0.8.0-linux-riscv64.tar.gz\n", "has a malformed SHA256SUMS"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch := serveSums(t, tc.sums)
			_, err := ch.Latest(context.Background(), "linux", "riscv64")
			if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), ch.URL) || strings.Contains(err.Error(), "evil") {
				t.Errorf("Latest = %v, want an error naming the channel and saying %q, without the version it got", err, tc.want)
			}
		})
	}
	ch := serveSums(t, "")
	ch.URL += "/nowhere"
	if _, err := ch.Latest(context.Background(), "linux", "amd64"); err == nil || !strings.Contains(err.Error(), "can't download "+ch.URL+"/latest/download/SHA256SUMS: 404") {
		t.Errorf("Latest from a channel that isn't there = %v, want can't download", err)
	}
}

// release is a release's files, whose shit for linux/amd64 is bin.
func release(t *testing.T, version, bin string) map[string][]byte {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "shit", Mode: 0o755, Size: int64(len(bin)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	tw.Write([]byte(bin))
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	gz.Close()
	name := "shit-" + version + "-linux-amd64.tar.gz"
	return map[string][]byte{name: b.Bytes(), "SHA256SUMS": fmt.Appendf(nil, "%x  %s\n", sha256.Sum256(b.Bytes()), name)}
}

// A release published after the latest version was read changes nothing in what is downloaded.
func TestDownloadsTheVersionsOwnRelease(t *testing.T) {
	r := githubtest.Serve(t)
	r.Publish("0.8.0", release(t, "0.8.0", "the shit of 0.8.0"))
	ch := Channel{URL: r.URL}
	v, err := ch.Latest(context.Background(), "linux", "amd64")
	if err != nil {
		t.Fatal(err)
	}
	r.Publish("0.9.0", release(t, "0.9.0", "the shit of 0.9.0"))
	if bin, err := ch.Download(context.Background(), v, "linux", "amd64"); err != nil || string(bin) != "the shit of 0.8.0" {
		t.Errorf("Download(%s) = %q, %v; want that version's shit", v, bin, err)
	}
	if got, want := ch.ReleasePage(v), r.URL+"/tag/v0.8.0"; got != want {
		t.Errorf("ReleasePage(%s) = %q, want %q", v, got, want)
	}
}
