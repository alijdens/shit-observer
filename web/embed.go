// Package web holds the browser app's production bundle, built into dist/ by `make web`. The build
// fails while dist/ is empty, so a binary always carries its app.
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

// Dist is the bundle: the app of its line under v/<line>/, and the origin's root files at its root.
func Dist() fs.FS {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}
