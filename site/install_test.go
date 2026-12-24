package site

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/githubtest"
)

// A release's archives are named with its semver, without the tag's v.
const version = "1.2.3"

var platforms = []string{"linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"}

// A fake release's defects: the platform whose checksum is wrong, the one whose shit doesn't run, the one
// left out, and the one SHA256SUMS lists with a path out of the download directory.
type defects struct{ corrupt, broken, missing, escape string }

// serveRelease serves a fake release as GitHub does: an archive per platform whose shit prints its version and
// platform, and SHA256SUMS listing them.
func serveRelease(t *testing.T, d defects) *githubtest.Releases {
	t.Helper()
	files := map[string][]byte{}
	var sums []byte
	for _, p := range platforms {
		if p == d.missing {
			continue
		}
		name := fmt.Sprintf("shit-%s-%s.tar.gz", version, p)
		binary := fmt.Sprintf("#!/bin/sh\necho 'shit %s %s'\n", version, p)
		if p == d.broken {
			binary = "#!/bin/sh\nexit 1\n"
		}
		archive := shitArchive(t, binary)
		files[name] = archive
		sum := sha256.Sum256(archive)
		if p == d.corrupt {
			sum[0]++
		}
		if p == d.escape {
			name = "shit-x/../../evil-" + p + ".tar.gz"
		}
		sums = fmt.Appendf(sums, "%x  %s\n", sum, name)
	}
	files["SHA256SUMS"] = sums
	r := githubtest.Serve(t)
	r.Publish(version, files)
	return r
}

// The paths GitHub is asked for by a script that reads the latest release's SHA256SUMS, and no more.
var sumsAsked = []string{"latest/download/SHA256SUMS", "download/v" + version + "/SHA256SUMS"}

func shitArchive(t *testing.T, binary string) []byte {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	// The notices come first, the harder order for what looks for the binary.
	for _, f := range []struct {
		name, content string
		mode          int64
	}{{"LICENSE", "a licence\n", 0o644}, {"NOTICE", "a notice\n", 0o644}, {"THIRD_PARTY_NOTICES.txt", "notices\n", 0o644}, {"shit", binary, 0o755}} {
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: f.mode, Size: int64(len(f.content))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(f.content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

type install struct {
	releases   *githubtest.Releases
	os, arch   string // what uname says
	downloader string // curl or wget, the only one on PATH; neither if empty
	home       string
	installDir string // SHIT_INSTALL_DIR, if not empty
	path       []string
}

type result struct {
	stdout, stderr string
	err            error
}

// run runs install.sh, its releases filled in as `make site` does, with only the commands it needs on PATH.
func (in install) run(t *testing.T) result {
	t.Helper()
	src, err := os.ReadFile("install.sh")
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(t.TempDir(), "install.sh")
	filled := strings.Replace(string(src), "releases='%PUBLIC_REPO_URL%/releases'", "releases='"+in.releases.URL+"'", 1)
	if err := os.WriteFile(script, []byte(filled), 0o644); err != nil {
		t.Fatal(err)
	}

	tools := t.TempDir()
	uname := fmt.Sprintf("#!/bin/sh\ncase $1 in -s) echo %s ;; -m) echo %s ;; *) exit 1 ;; esac\n", in.os, in.arch)
	if err := os.WriteFile(filepath.Join(tools, "uname"), []byte(uname), 0o755); err != nil {
		t.Fatal(err)
	}
	needed := []string{"grep", "head", "mkdir", "mktemp", "rm", "tar", "gzip", "mv"}
	if in.downloader != "" {
		needed = append(needed, in.downloader)
	}
	if _, err := exec.LookPath("sha256sum"); err == nil {
		needed = append(needed, "sha256sum")
	} else {
		needed = append(needed, "shasum")
	}
	for _, name := range needed {
		p, err := exec.LookPath(name)
		if err != nil {
			t.Skipf("no %s here: %v", name, err)
		}
		if err := os.Symlink(p, filepath.Join(tools, name)); err != nil {
			t.Fatal(err)
		}
	}

	cmd := exec.Command("/bin/sh", script)
	cmd.Env = []string{"HOME=" + in.home, "PATH=" + strings.Join(append(in.path, tools), ":")}
	if in.installDir != "" {
		cmd.Env = append(cmd.Env, "SHIT_INSTALL_DIR="+in.installDir)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	return result{stdout.String(), stderr.String(), err}
}

func runShit(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command(path, "--version").Output()
	if err != nil {
		t.Fatalf("%s --version: %v", path, err)
	}
	return strings.TrimSpace(string(out))
}

// entries lists dir, so a test sees what an install left there.
func entries(t *testing.T, dir string) []string {
	t.Helper()
	des, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var names []string
	for _, de := range des {
		names = append(names, de.Name())
	}
	return names
}

func TestInstallsTheBuildForThePlatform(t *testing.T) {
	for _, tc := range []struct{ os, arch, downloader, want string }{
		{"Linux", "x86_64", "curl", "linux-amd64"},
		{"Linux", "aarch64", "wget", "linux-arm64"},
		{"Darwin", "x86_64", "wget", "darwin-amd64"},
		{"Darwin", "arm64", "curl", "darwin-arm64"},
	} {
		t.Run(tc.os+"-"+tc.arch+"-"+tc.downloader, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "bin")
			releases := serveRelease(t, defects{})
			r := install{releases: releases, os: tc.os, arch: tc.arch, downloader: tc.downloader, home: t.TempDir(), installDir: dir}.run(t)
			if r.err != nil {
				t.Fatalf("install: %v\n%s%s", r.err, r.stdout, r.stderr)
			}
			// The archive is the version's own release's, not whatever is the latest by then.
			archive := fmt.Sprintf("download/v%s/shit-%[1]s-%s.tar.gz", version, tc.want)
			if got, want := releases.Asked(), append(slices.Clone(sumsAsked), archive); !slices.Equal(got, want) {
				t.Errorf("install asked for %q, want %q", got, want)
			}
			platform := strings.Replace(tc.want, "-", "/", 1)
			for _, want := range []string{
				fmt.Sprintf("downloading shit %s from %s/tag/v%[1]s\n", version, releases.URL),
				fmt.Sprintf("shit %s for %s: checksum OK\n", version, platform),
				"installed " + dir + "/shit\n",
				// Not on PATH.
				fmt.Sprintf("  export PATH=\"%s:$PATH\"\n", dir),
			} {
				if !strings.Contains(r.stdout, want) {
					t.Errorf("install printed %q, want it to hold %q", r.stdout, want)
				}
			}
			if got, want := runShit(t, filepath.Join(dir, "shit")), "shit "+version+" "+tc.want; got != want {
				t.Errorf("installed shit --version = %q, want %q", got, want)
			}
			if got := entries(t, dir); len(got) != 1 {
				t.Errorf("install dir holds %q, want shit alone", got)
			}
		})
	}
}

// By default it installs to ~/.local/bin, over an older shit, without PATH advice when it's on PATH.
func TestReplacesTheShitInLocalBin(t *testing.T) {
	home := t.TempDir()
	bin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "shit"), []byte("#!/bin/sh\necho 'shit 0.0.1'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	r := install{releases: serveRelease(t, defects{}), os: "Linux", arch: "x86_64", downloader: "curl", home: home, path: []string{bin}}.run(t)
	if r.err != nil {
		t.Fatalf("install: %v\n%s%s", r.err, r.stdout, r.stderr)
	}
	if got, want := runShit(t, filepath.Join(bin, "shit")), "shit "+version+" linux-amd64"; got != want {
		t.Errorf("installed shit --version = %q, want %q", got, want)
	}
	if strings.Contains(r.stdout, "PATH") {
		t.Errorf("install printed %q, want no PATH advice", r.stdout)
	}
}

// Another shit earlier on PATH would run instead of the installed one, so the script says so.
func TestSaysWhenAnotherShitComesFirst(t *testing.T) {
	home, other := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "shit"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(home, ".local", "bin")
	r := install{releases: serveRelease(t, defects{}), os: "Linux", arch: "x86_64", downloader: "curl", home: home, path: []string{other, bin}}.run(t)
	if r.err != nil {
		t.Fatalf("install: %v\n%s%s", r.err, r.stdout, r.stderr)
	}
	if want := filepath.Join(other, "shit") + " comes first on your PATH"; !strings.Contains(r.stdout, want) {
		t.Errorf("install printed %q, want it to hold %q", r.stdout, want)
	}
}

func TestAWrongChecksumInstallsNothing(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "bin")
	r := install{releases: serveRelease(t, defects{corrupt: "linux-amd64"}), os: "Linux", arch: "x86_64", downloader: "curl", home: t.TempDir(), installDir: dir}.run(t)
	if r.err == nil {
		t.Fatalf("install succeeded with a wrong checksum:\n%s", r.stdout)
	}
	if want := "doesn't match its checksum"; !strings.Contains(r.stderr, want) {
		t.Errorf("install said %q, want it to hold %q", r.stderr, want)
	}
	if got := entries(t, dir); len(got) != 0 {
		t.Errorf("install dir holds %q, want nothing", got)
	}
}

func TestAShitThatDoesntRunReplacesNothing(t *testing.T) {
	dir := t.TempDir()
	old := "#!/bin/sh\necho 'shit 0.0.1'\n"
	if err := os.WriteFile(filepath.Join(dir, "shit"), []byte(old), 0o755); err != nil {
		t.Fatal(err)
	}
	r := install{releases: serveRelease(t, defects{broken: "linux-amd64"}), os: "Linux", arch: "x86_64", downloader: "curl", home: t.TempDir(), installDir: dir}.run(t)
	if r.err == nil {
		t.Fatalf("install succeeded with a shit that doesn't run:\n%s", r.stdout)
	}
	if want := "doesn't run on this machine: nothing installed"; !strings.Contains(r.stderr, want) {
		t.Errorf("install said %q, want it to hold %q", r.stderr, want)
	}
	if got := runShit(t, filepath.Join(dir, "shit")); got != "shit 0.0.1" {
		t.Errorf("shit --version = %q after the install, want the old shit's", got)
	}
	if got := entries(t, dir); len(got) != 1 {
		t.Errorf("install dir holds %q, want shit alone", got)
	}
}

func TestAReleaseOrMachineItCantUseInstallsNothing(t *testing.T) {
	for _, tc := range []struct {
		name, downloader string
		defects          defects
		want             string
		asked            []string
	}{
		{"platform-missing", "curl", defects{missing: "linux-amd64"}, "/latest/download has no shit for linux/amd64", sumsAsked},
		{"name-with-a-path", "curl", defects{escape: "linux-amd64"}, "shit-x/../../evil-linux-amd64.tar.gz, which isn't a file name", sumsAsked},
		{"no-downloader", "", defects{}, "downloading needs curl or wget", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := serveRelease(t, tc.defects)
			dir := filepath.Join(t.TempDir(), "bin")
			r := install{releases: s, os: "Linux", arch: "x86_64", downloader: tc.downloader, home: t.TempDir(), installDir: dir}.run(t)
			if r.err == nil {
				t.Fatalf("install succeeded:\n%s", r.stdout)
			}
			if !strings.Contains(r.stderr, tc.want) {
				t.Errorf("install said %q, want it to hold %q", r.stderr, tc.want)
			}
			if got := s.Asked(); !slices.Equal(got, tc.asked) {
				t.Errorf("install asked for %q, want %q", got, tc.asked)
			}
			if got := entries(t, dir); len(got) != 0 {
				t.Errorf("install dir holds %q, want nothing", got)
			}
		})
	}
}

func TestAnUnsupportedPlatformStops(t *testing.T) {
	for _, tc := range []struct{ os, arch string }{{"FreeBSD", "amd64"}, {"Linux", "riscv64"}} {
		t.Run(tc.os+"-"+tc.arch, func(t *testing.T) {
			s := serveRelease(t, defects{})
			dir := filepath.Join(t.TempDir(), "bin")
			r := install{releases: s, os: tc.os, arch: tc.arch, downloader: "curl", home: t.TempDir(), installDir: dir}.run(t)
			if r.err == nil {
				t.Fatalf("install succeeded on %s %s:\n%s", tc.os, tc.arch, r.stdout)
			}
			want := fmt.Sprintf("there is no shit for %s %s: it runs on Linux and macOS, on amd64 (x86_64) or arm64", tc.os, tc.arch)
			if !strings.Contains(r.stderr, want) {
				t.Errorf("install said %q, want it to hold %q", r.stderr, want)
			}
			if got := s.Asked(); len(got) != 0 {
				t.Errorf("install asked for %q, want nothing", got)
			}
			if got := entries(t, dir); len(got) != 0 {
				t.Errorf("install dir holds %q, want nothing", got)
			}
		})
	}
}
