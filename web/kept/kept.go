// Package kept holds the kept apps of replaced lines, the archives in archives/, for the relay alone to embed:
// the daemon serves its own line only (internal/keptapps).
package kept

import (
	"embed"
	"io/fs"
)

// The README keeps the directory, which embed refuses empty, there before the first archive.
//
//go:embed archives
var archives embed.FS

// Archives is the directory of the archives.
func Archives() fs.FS {
	sub, err := fs.Sub(archives, "archives")
	if err != nil {
		panic(err)
	}
	return sub
}
