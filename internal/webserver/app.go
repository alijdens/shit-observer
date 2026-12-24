package webserver

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Vite names every file under assets/ after a hash of its content, so a browser keeps them for good; a
// new build names its files anew, and the page that refers to them is revalidated on every load.
const (
	assetsCacheControl = "public, max-age=31536000, immutable"
	otherCacheControl  = "no-cache"
)

// The types of the bundle's files Go doesn't know.
var contentTypes = map[string]string{".webmanifest": "application/manifest+json"}

// appHandler serves a line's app, its files and index.html for any other path so the app's router
// handles it, for GET and HEAD requests whose path is the app's own, its line's path taken off. A
// directory, or a missing file under assets/, is a 404 instead: a stale or wrong reference, not a page.
// Every file has an ETag, so an unchanged one answers 304, and a text file goes gzipped to a client that
// accepts it.
func appHandler(app fs.FS) (http.Handler, error) {
	files := &appFiles{fsys: app, loaded: map[string]*appFile{}}
	if _, err := files.get("index.html"); err != nil {
		return nil, fmt.Errorf("web app bundle: %w", err)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name != "" && name != "index.html" {
			info, err := fs.Stat(app, name)
			if err == nil && info.Mode().IsRegular() {
				f, err := files.get(name)
				if err != nil {
					http.Error(w, "unreadable file", http.StatusInternalServerError)
					return
				}
				cacheControl := otherCacheControl
				if strings.HasPrefix(name, "assets/") {
					cacheControl = assetsCacheControl
				}
				f.serve(w, r, cacheControl)
				return
			}
			if err == nil || strings.HasPrefix(name, "assets/") {
				http.NotFound(w, r)
				return
			}
		}
		index, _ := files.get("index.html")
		index.serve(w, r, otherCacheControl)
	}), nil
}

// appFiles holds the bundle's files once read, each read and compressed on its first request.
type appFiles struct {
	fsys   fs.FS
	mu     sync.Mutex
	loaded map[string]*appFile
}

type appFile struct {
	once        sync.Once
	err         error
	contentType string
	etag        string
	plain       []byte
	// Nil when the file isn't text, or gzip doesn't make it smaller.
	gzipped []byte
}

func (a *appFiles) get(name string) (*appFile, error) {
	a.mu.Lock()
	f := a.loaded[name]
	if f == nil {
		f = &appFile{}
		a.loaded[name] = f
	}
	a.mu.Unlock()
	f.once.Do(func() { f.err = f.load(a.fsys, name) })
	return f, f.err
}

func (f *appFile) load(fsys fs.FS, name string) error {
	b, err := fs.ReadFile(fsys, name)
	if err != nil {
		return err
	}
	f.plain = b
	f.contentType = contentTypes[path.Ext(name)]
	if f.contentType == "" {
		f.contentType = mime.TypeByExtension(path.Ext(name))
	}
	if f.contentType == "" {
		f.contentType = http.DetectContentType(b)
	}
	sum := sha256.Sum256(b)
	f.etag = base64.RawURLEncoding.EncodeToString(sum[:12])
	if !compressible(f.contentType) {
		return nil
	}
	var gz bytes.Buffer
	zw, err := gzip.NewWriterLevel(&gz, gzip.BestCompression)
	if err != nil {
		return err
	}
	if _, err := zw.Write(b); err != nil {
		return err
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if gz.Len() < len(b) {
		f.gzipped = gz.Bytes()
	}
	return nil
}

func compressible(contentType string) bool {
	mediaType, _, _ := strings.Cut(contentType, ";")
	switch strings.TrimSpace(mediaType) {
	case "application/json", "application/manifest+json", "image/svg+xml":
		return true
	}
	return strings.HasPrefix(mediaType, "text/")
}

// serve answers r with the file, gzipped if the client accepts it. Each encoding has an ETag of its own,
// since their bytes differ.
func (f *appFile) serve(w http.ResponseWriter, r *http.Request, cacheControl string) {
	h := w.Header()
	h.Set("Content-Type", f.contentType)
	h.Set("Cache-Control", cacheControl)
	body, etag := f.plain, f.etag
	if f.gzipped != nil {
		h.Add("Vary", "Accept-Encoding")
		if acceptsGzip(r.Header.Values("Accept-Encoding")) {
			h.Set("Content-Encoding", "gzip")
			body, etag = f.gzipped, etag+"-gzip"
		}
	}
	h.Set("ETag", strconv.Quote(etag))
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(body))
}

// acceptsGzip reads Accept-Encoding headers (RFC 9110, section 12.5.3): gzip, or *, with a non-zero
// weight, where a weight given to gzip itself overrides the one given to *.
func acceptsGzip(headers []string) bool {
	star := false
	for _, header := range headers {
		for _, item := range strings.Split(header, ",") {
			coding, params, _ := strings.Cut(item, ";")
			q := 1.0
			for _, param := range strings.Split(params, ";") {
				k, v, _ := strings.Cut(param, "=")
				if strings.EqualFold(strings.TrimSpace(k), "q") {
					var err error
					if q, err = strconv.ParseFloat(strings.TrimSpace(v), 64); err != nil {
						q = 0
					}
				}
			}
			switch strings.ToLower(strings.TrimSpace(coding)) {
			case "gzip", "x-gzip":
				return q > 0
			case "*":
				star = q > 0
			}
		}
	}
	return star
}
