package files

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// MaxImageSize is the largest image Open serves, in bytes. An answer reaches the browser through the
// relay, which takes twice that.
const MaxImageSize = 8 << 20

// sniffSize is how much of a file Open reads to tell an image, and how far a NUL makes a file binary.
const sniffSize = 8 << 10

// Kind is what Open serves a file as.
type Kind int

const (
	// Markdown is a file whose name has the .md extension, served as it is, as Read serves one.
	Markdown Kind = iota + 1
	// Text is valid UTF-8 with no NUL in its first 8 KiB.
	Text
	// Image is a PNG, JPEG, GIF or WebP, told by its content, or an SVG, told by its extension and
	// content.
	Image
)

// File is a file Open served.
type File struct {
	Kind    Kind
	Content []byte
	// MediaType is an image's.
	MediaType string
}

// tooLarge is ErrTooLarge for another limit than MaxSize.
type tooLarge int

func (n tooLarge) Error() string      { return fmt.Sprintf("larger than %d bytes", int(n)) }
func (tooLarge) Is(target error) bool { return target == ErrTooLarge }

// Open reads the file at path, a real path inside base, through an os.Root opened at base, so a file
// swapped after the decision can't lead outside it. A file Decide opens is read with the decision's
// Base and Path. Markdown and text are served up to MaxSize, images up to MaxImageSize, and any other
// file is ErrBinary. The errors, which wrap one of the package's, don't name the file: the caller names
// it as the owner sees it.
func Open(base, path string) (File, error) {
	rel, err := filepath.Rel(base, path)
	if err != nil || !filepath.IsLocal(rel) {
		return File{}, ErrOutsideRoot
	}
	r, err := openRoot(base)
	if err != nil {
		return File{}, err
	}
	defer r.Close()
	f, info, err := openNoFollow(r, rel)
	if err != nil {
		return File{}, err
	}
	defer f.Close()
	switch {
	case info.IsDir():
		return File{}, ErrFolder
	case !info.Mode().IsRegular():
		return File{}, ErrNotRegular
	case info.Size() > MaxImageSize:
		return File{}, tooLarge(MaxImageSize)
	}
	head := make([]byte, sniffSize)
	n, err := io.ReadFull(f, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return File{}, unreadable(err)
	}
	head = head[:n]
	media := imageType(head, path)
	limit := MaxSize
	if media != "" {
		limit = MaxImageSize
	}
	if info.Size() > int64(limit) {
		return File{}, tooLarge(limit)
	}
	// The file may grow after Stat.
	rest, err := io.ReadAll(io.LimitReader(f, int64(limit+1-n)))
	if err != nil {
		return File{}, unreadable(err)
	}
	content := append(head, rest...)
	if len(content) > limit {
		return File{}, tooLarge(limit)
	}
	switch {
	case media == svg && !utf8.Valid(content):
		// An SVG is text.
	case media != "":
		return File{Kind: Image, Content: content, MediaType: media}, nil
	case IsMarkdown(path):
		return File{Kind: Markdown, Content: content}, nil
	case utf8.Valid(content) && bytes.IndexByte(head, 0) < 0:
		return File{Kind: Text, Content: content}, nil
	}
	return File{}, ErrBinary
}

const svg = "image/svg+xml"

// svgStart is an SVG document's start: an optional byte order mark, XML declaration, comments and
// doctype, then the svg element.
var svgStart = regexp.MustCompile(`^(?:\x{FEFF})?\s*(?:<\?xml[^>]*>\s*)?(?:(?:<!--(?s:.*?)-->|<!DOCTYPE[^>]*>)\s*)*<svg[\s>/]`)

// imageType is the media type of the image whose first bytes are head, empty for another file.
func imageType(head []byte, path string) string {
	switch {
	case bytes.HasPrefix(head, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case bytes.HasPrefix(head, []byte("\xff\xd8\xff")):
		return "image/jpeg"
	case bytes.HasPrefix(head, []byte("GIF87a")), bytes.HasPrefix(head, []byte("GIF89a")):
		return "image/gif"
	case len(head) >= 12 && bytes.HasPrefix(head, []byte("RIFF")) && string(head[8:12]) == "WEBP":
		return "image/webp"
	case isSVGName(path) && svgStart.Match(head):
		return svg
	}
	return ""
}

// imageExts are the extensions of the images Open serves.
var imageExts = []string{".png", ".apng", ".jpg", ".jpeg", ".jpe", ".jfif", ".pjpeg", ".pjp", ".gif", ".webp", ".svg"}

// IsImageName tells whether path's name has an image's extension, in any case. Open goes by the content of all but
// an SVG, so a caller that serves only what is plainly an image asks for its name too.
func IsImageName(path string) bool {
	return slices.Contains(imageExts, strings.ToLower(filepath.Ext(path)))
}

// isSVGName tells whether path's name has the .svg extension, in any case, comparing bytes as IsMarkdown
// does.
func isSVGName(path string) bool {
	ext := filepath.Ext(path)
	return len(ext) == 4 && ext[0] == '.' && ext[1]|0x20 == 's' && ext[2]|0x20 == 'v' && ext[3]|0x20 == 'g'
}
