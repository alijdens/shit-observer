// Package site holds the landing page, built into dist/ by `make site`, which the
// relay serves on the site host. As with the web app's bundle, the build fails while dist/ is empty.
package site

import (
	"embed"
	"io/fs"
)

// all: keeps _headers, which embed leaves out otherwise.
//
//go:embed all:dist
var dist embed.FS

// Dist is the built site, index.html and _headers at its root.
func Dist() fs.FS {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}
