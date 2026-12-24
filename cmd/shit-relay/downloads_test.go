package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/githubtest"
	"github.com/alijdens/shit-observer/internal/version"
)

// serveReleases stands in for GitHub's downloads, with one release, 1.3.0. It points the relay at them, and returns
// the archive's name and content.
func serveReleases(t *testing.T) (string, []byte) {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	bin := "#!/bin/sh\necho 'shit 1.3.0'\n"
	if err := tw.WriteHeader(&tar.Header{Name: "shit", Mode: 0o755, Size: int64(len(bin))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write([]byte(bin)); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	name := "shit-1.3.0-" + runtime.GOOS + "-" + runtime.GOARCH + ".tar.gz"
	files := map[string][]byte{name: b.Bytes(), "SHA256SUMS": fmt.Appendf(nil, "%x  %s\n", sha256.Sum256(b.Bytes()), name)}

	github := githubtest.Serve(t)
	github.Publish("1.3.0", files)
	prev, v := releases, version.Version
	releases, version.Version = github.URL+"/download", "1.3.0"
	t.Cleanup(func() { releases, version.Version = prev, v })
	return name, b.Bytes()
}

// startSite runs the relay and returns an address its site is reached at.
func startSite(t *testing.T) string {
	t.Helper()
	r := start(t, "--site-origin", "https://shit.observer")
	front := httptest.NewServer(&httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(&url.URL{Scheme: "http", Host: r.addr})
		p.Out.Host = "shit.observer"
	}})
	t.Cleanup(front.Close)
	return front.URL
}

// The requests of the update of shit 1.2.0 (its internal/update/channel.go), whose channel is
// https://shit.observer/download/latest/: the checksums, then the archive they name, from the same path.
func TestShit120UpdatesThroughTheRelay(t *testing.T) {
	name, archive := serveReleases(t)
	channel := startSite(t) + "/download/latest/"
	get := func(file string) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx(t), http.MethodGet, channel+file, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d %q, %v", channel+file, resp.StatusCode, b, err)
		}
		return b
	}
	_, listed, _ := strings.Cut(strings.TrimSpace(string(get("SHA256SUMS"))), "  ")
	if listed != name {
		t.Fatalf("SHA256SUMS lists %q, want %q", listed, name)
	}
	if got := get(listed); !bytes.Equal(got, archive) {
		t.Errorf("%s is %d bytes, not the release's archive of %d", listed, len(got), len(archive))
	}
}

func TestInstallScriptOf120InstallsThroughTheRelay(t *testing.T) {
	src, err := os.ReadFile("testdata/install-1.2.0.sh")
	if err != nil {
		t.Fatal(err)
	}
	for _, downloader := range []string{"curl", "wget"} {
		t.Run(downloader, func(t *testing.T) {
			// The script takes curl first, so each runs with a PATH that has one of them.
			tools := t.TempDir()
			for _, name := range []string{downloader, "uname", "mkdir", "mktemp", "rm", "mv", "grep", "head", "tar", "gzip", "sha256sum", "shasum"} {
				p, err := exec.LookPath(name)
				if err != nil {
					if name == "sha256sum" || name == "shasum" {
						continue
					}
					t.Skipf("no %s here: %v", name, err)
				}
				if err := os.Symlink(p, filepath.Join(tools, name)); err != nil {
					t.Fatal(err)
				}
			}
			serveReleases(t)
			script := filepath.Join(t.TempDir(), "install.sh")
			filled := strings.Replace(string(src), "%SITE_ORIGIN%", startSite(t), 1)
			if err := os.WriteFile(script, []byte(filled), 0o644); err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			cmd := exec.CommandContext(ctx(t), "/bin/sh", script)
			cmd.Env = []string{"PATH=" + tools, "HOME=" + t.TempDir(), "SHIT_INSTALL_DIR=" + dir}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("install: %v\n%s", err, out)
			}
			out, err := exec.CommandContext(ctx(t), filepath.Join(dir, "shit")).Output()
			if err != nil || string(out) != "shit 1.3.0\n" {
				t.Errorf("the installed shit says %q, %v, want shit 1.3.0", out, err)
			}
		})
	}
}

// The relay's releases and the Makefile's are one setting: publishing goes to the latter.
func TestReleasesAreThePublicRepos(t *testing.T) {
	makefile, err := os.ReadFile("../../Makefile")
	if err != nil {
		t.Fatal(err)
	}
	repo, ok := strings.CutPrefix(releases, "https://github.com/")
	repo, ok2 := strings.CutSuffix(repo, "/releases/download")
	if !ok || !ok2 || !strings.Contains(string(makefile), "\nPUBLIC_REPO ?= "+repo+"\n") {
		t.Errorf("the relay redirects to %s, which isn't the downloads of the Makefile's PUBLIC_REPO", releases)
	}
}
