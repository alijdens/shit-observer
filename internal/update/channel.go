package update

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Channel is where releases of shit are published: a GitHub repo's releases, each with an archive per
// platform, named shit-<version>-<os>-<arch>.tar.gz, and a SHA256SUMS file listing them.
type Channel struct {
	// URL is the page of the repo's releases, https://github.com/<owner>/<repo>/releases.
	URL string
	// Client makes the requests; a client with a timeout when nil.
	Client *http.Client
}

var defaultClient = &http.Client{Timeout: 5 * time.Minute}

const (
	maxSums    = 1 << 20
	maxArchive = 512 << 20
)

// Latest is the latest version for goos and goarch: the one of their archive in the latest release's SHA256SUMS.
func (c Channel) Latest(ctx context.Context, goos, goarch string) (Version, error) {
	sums, err := c.sums(ctx, c.url("latest/download"))
	if err != nil {
		return Version{}, err
	}
	suffix := "-" + goos + "-" + goarch + ".tar.gz"
	for _, s := range sums {
		if raw, ok := strings.CutPrefix(s.name, "shit-"); ok && strings.HasSuffix(raw, suffix) {
			v, err := Parse(strings.TrimSuffix(raw, suffix))
			if err != nil {
				// The text came from the network: it isn't repeated.
				return Version{}, fmt.Errorf("the channel %s lists a shit for %s/%s whose version isn't a release's", c.URL, goos, goarch)
			}
			return v, nil
		}
	}
	return Version{}, fmt.Errorf("the channel has no shit for %s/%s (%s)", goos, goarch, c.URL)
}

// ReleasePage is the page of v's release.
func (c Channel) ReleasePage(v Version) string {
	return c.url("tag/v" + v.String())
}

// Download downloads v's archive for goos and goarch, checks it against its release's SHA256SUMS, and returns
// the shit it holds. Both come from v's own release, so one published since Latest changes nothing.
func (c Channel) Download(ctx context.Context, v Version, goos, goarch string) ([]byte, error) {
	release := c.url("download/v" + v.String())
	sums, err := c.sums(ctx, release)
	if err != nil {
		return nil, err
	}
	name := "shit-" + v.String() + "-" + goos + "-" + goarch + ".tar.gz"
	i := 0
	for i < len(sums) && sums[i].name != name {
		i++
	}
	if i == len(sums) {
		return nil, fmt.Errorf("the channel has no shit %s for %s/%s (%s)", v, goos, goarch, c.URL)
	}
	archive, err := c.get(ctx, release+"/"+name, maxArchive)
	if err != nil {
		return nil, err
	}
	if sha256.Sum256(archive) != sums[i].sum {
		return nil, fmt.Errorf("%s doesn't match its checksum in %s", name, release+"/SHA256SUMS")
	}
	bin, err := unpack(archive)
	if err != nil {
		return nil, fmt.Errorf("can't unpack %s: %w", name, err)
	}
	return bin, nil
}

type sum struct {
	sum  [sha256.Size]byte
	name string
}

// sums reads the SHA256SUMS of the release whose files are at release: lines as sha256sum prints them, the
// name marked with a * in binary mode.
func (c Channel) sums(ctx context.Context, release string) ([]sum, error) {
	b, err := c.get(ctx, release+"/SHA256SUMS", maxSums)
	if err != nil {
		return nil, err
	}
	var sums []sum
	s := bufio.NewScanner(bytes.NewReader(b))
	for s.Scan() {
		hexSum, name, ok := strings.Cut(s.Text(), " ")
		var line sum
		if n, err := hex.Decode(line.sum[:], []byte(hexSum)); !ok || err != nil || n != sha256.Size {
			return nil, fmt.Errorf("the channel %s has a malformed SHA256SUMS", c.URL)
		}
		line.name = strings.TrimPrefix(strings.TrimPrefix(name, " "), "*")
		sums = append(sums, line)
	}
	return sums, s.Err()
}

func (c Channel) url(path string) string {
	return strings.TrimSuffix(c.URL, "/") + "/" + path
}

// get downloads the file at url, at most limit bytes of it.
func (c Channel) get(ctx context.Context, url string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("can't download %s: %w", url, err)
	}
	client := c.Client
	if client == nil {
		client = defaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("can't download %s: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("can't download %s: %s", url, resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("can't download %s: %w", url, err)
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("can't download %s: larger than %d bytes", url, limit)
	}
	return b, nil
}

// unpack returns the shit in a release's archive.
func unpack(archive []byte) ([]byte, error) {
	gz, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return nil, err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil, errors.New("it holds no shit")
		}
		if err != nil {
			return nil, err
		}
		if h.Name == "shit" && h.Typeflag == tar.TypeReg {
			return io.ReadAll(io.LimitReader(tr, maxArchive))
		}
	}
}
