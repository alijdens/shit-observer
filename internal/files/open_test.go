package files

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	pngHead  = "\x89PNG\r\n\x1a\n"
	jpegHead = "\xff\xd8\xff\xe0"
	gifHead  = "GIF89a"
	webpHead = "RIFF\x00\x00\x00\x00WEBPVP8 "
)

func TestOpenServes(t *testing.T) {
	tests := []struct {
		name, file, content string
		kind                Kind
		media               string
	}{
		{"markdown", "doc.md", "# Doc", Markdown, ""},
		{"markdown that isn't UTF-8", "raw.MD", "\xff\xfe raw", Markdown, ""},
		{"text", "main.go", "package main // ñ", Text, ""},
		{"text with a NUL past 8 KiB", "late.txt", strings.Repeat("a", sniffSize) + "\x00", Text, ""},
		{"empty", "empty.txt", "", Text, ""},
		{"PNG", "pic.png", pngHead + "\x00data", Image, "image/png"},
		{"PNG by its content, whatever its name", "pic.dat", pngHead + "\x00data", Image, "image/png"},
		{"JPEG", "pic.jpg", jpegHead + "\x00data", Image, "image/jpeg"},
		{"GIF", "pic.gif", gifHead + "\x00data", Image, "image/gif"},
		{"WebP", "pic.webp", webpHead + "\x00data", Image, "image/webp"},
		{"SVG", "pic.svg", `<svg xmlns="http://www.w3.org/2000/svg"></svg>`, Image, "image/svg+xml"},
		{"SVG with a declaration, a comment and a doctype", "pic.SVG", "\ufeff<?xml version=\"1.0\"?>\n<!-- drawn -->\n<!DOCTYPE svg>\n<svg>\n</svg>", Image, "image/svg+xml"},
		{"SVG content under another name", "pic.txt", "<svg></svg>", Text, ""},
		{"SVG name on other text", "pic.svg", "not a drawing", Text, ""},
		{"text at the size limit", "big.txt", strings.Repeat("a", MaxSize), Text, ""},
		{"image at the size limit", "big.png", pngHead + strings.Repeat("\x00", MaxImageSize-len(pngHead)), Image, "image/png"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			tr.write(t, tr.in(tt.file), tt.content)
			f, err := Open(tr.root, tr.in(tt.file))
			if err != nil {
				t.Fatalf("Open = %v, want the file", err)
			}
			if f.Kind != tt.kind || f.MediaType != tt.media || !bytes.Equal(f.Content, []byte(tt.content)) {
				t.Errorf("Open = kind %d %q %d bytes, want kind %d %q %d bytes", f.Kind, f.MediaType, len(f.Content), tt.kind, tt.media, len(tt.content))
			}
		})
	}
}

func TestOpenRefuses(t *testing.T) {
	tests := []struct {
		name  string
		setup func(t *testing.T, tr tree)
		// path is the file to open, under the root.
		path string
		want error
	}{
		{name: "missing", path: "gone.txt", want: ErrMissing},
		{name: "in a missing folder", path: "nowhere/gone.txt", want: ErrMissing},
		{name: "folder", path: "docs", want: ErrFolder},
		{name: "the base itself", path: ".", want: ErrFolder},
		{name: "NUL in the first 8 KiB", path: "nul.txt", setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("nul.txt"), "text\x00more") }, want: ErrBinary},
		{name: "not UTF-8", path: "latin1.txt", setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("latin1.txt"), "caf\xe9") }, want: ErrBinary},
		{name: "SVG that isn't UTF-8", path: "pic.svg", setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("pic.svg"), "<svg>\xe9</svg>") }, want: ErrBinary},
		{name: "text over the limit", path: "big.txt", setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("big.txt"), strings.Repeat("a", MaxSize+1)) }, want: ErrTooLarge},
		{name: "markdown over the limit", path: "big.md", setup: func(t *testing.T, tr tree) { tr.write(t, tr.in("big.md"), strings.Repeat("a", MaxSize+1)) }, want: ErrTooLarge},
		{
			name: "image over the limit",
			path: "big.png",
			setup: func(t *testing.T, tr tree) {
				tr.write(t, tr.in("big.png"), pngHead+strings.Repeat("\x00", MaxImageSize+1-len(pngHead)))
			},
			want: ErrTooLarge,
		},
		{
			name: "any file over the image limit",
			path: "huge.txt",
			setup: func(t *testing.T, tr tree) {
				tr.write(t, tr.in("huge.txt"), strings.Repeat("a", MaxImageSize+1))
			},
			want: ErrTooLarge,
		},
		{
			// The decision was on the file; a symlink put in its place leads nowhere.
			name:  "symlink swapped in after the decision",
			path:  "swapped.md",
			setup: func(t *testing.T, tr tree) { symlink(t, filepath.Join(tr.outside, "secret.md"), tr.in("swapped.md")) },
			want:  ErrChanged,
		},
		{
			name:  "folder swapped for a symlink out of the base",
			path:  "gone/secret.md",
			setup: func(t *testing.T, tr tree) { symlink(t, tr.outside, tr.in("gone")) },
			want:  ErrChanged,
		},
		{name: "outside the base", path: "../outside/secret.md", want: ErrOutsideRoot},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newTree(t)
			if tt.setup != nil {
				tt.setup(t, tr)
			}
			f, err := Open(tr.root, filepath.Join(tr.root, tt.path))
			if !errors.Is(err, tt.want) {
				t.Fatalf("Open = kind %d, %v; want %v", f.Kind, err, tt.want)
			}
			if strings.Contains(err.Error(), tr.outside) || strings.Contains(err.Error(), tr.root) {
				t.Errorf("Open's error %q names a path", err)
			}
		})
	}
}

func TestOpenRefusesUnreadableFile(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads a file whatever its mode")
	}
	tr := newTree(t)
	tr.write(t, tr.in("locked.txt"), "locked")
	if err := os.Chmod(tr.in("locked.txt"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(tr.root, tr.in("locked.txt")); !errors.Is(err, ErrUnreadable) {
		t.Errorf("Open of a file that can't be read = %v, want %v", err, ErrUnreadable)
	}
}

func TestOpenTooLargeNamesItsLimit(t *testing.T) {
	tr := newTree(t)
	tr.write(t, tr.in("big.png"), pngHead+strings.Repeat("\x00", MaxImageSize))
	if _, err := Open(tr.root, tr.in("big.png")); err == nil || err.Error() != "larger than 8388608 bytes" {
		t.Errorf("Open of a large image = %v, want larger than 8388608 bytes", err)
	}
}

func TestIsImageName(t *testing.T) {
	for name, want := range map[string]bool{"a.png": true, "b/A.JPG": true, "a.svg": true, "a.png.md": false, "png": false, "a.txt": false, ".env": false} {
		if got := IsImageName(name); got != want {
			t.Errorf("IsImageName(%q) = %v, want %v", name, got, want)
		}
	}
}
