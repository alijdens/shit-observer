package reviews

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/store"
)

// A review's shared doc is inside the review's root, or outside it when the [files] settings opened it as it
// was shared. store.Review's DocPath is its path from the root in
// the first case, and its absolute real path in the second. Only this file tells them apart: the rest
// reads, writes and shows the doc through it.

// isOutside tells whether r's shared doc is outside r's root.
func isOutside(r store.Review) bool { return filepath.IsAbs(r.DocPath) }

// docAt is the folder r's shared doc is read and written through, a real path, and the doc's path from it.
func docAt(r store.Review) (dir, name string) {
	if isOutside(r) {
		return filepath.Dir(r.DocPath), filepath.Base(r.DocPath)
	}
	return r.RootDir, r.DocPath
}

// docFile is the absolute path of r's shared doc.
func docFile(r store.Review) string { return filepath.Join(docAt(r)) }

// ShownDoc is the path of r's shared doc as the owner sees it, as Opened's Path is.
func ShownDoc(r store.Review) string {
	home, _ := os.UserHomeDir()
	return shownPath(r.RootDir, home, docFile(r))
}

// read reads r's shared doc. One outside the root is read only at the real path it was shared at.
func (s *Service) read(r store.Review) DocEvent {
	if isOutside(r) {
		content, err := files.ReadReal(r.DocPath)
		if err != nil {
			return DocEvent{Err: &openFileError{ShownDoc(r), err}}
		}
		return DocEvent{Content: content}
	}
	d, err := s.readWatched(docAt(r))
	if err != nil {
		return DocEvent{Err: err}
	}
	return DocEvent{Content: d.Content}
}

// docToShare reads the doc at path, as the agent named it, for a review rooted at root, and returns it with
// its path as store.Review's DocPath keeps it. A doc whose real path is outside root is shared only when the
// [files] settings open it without asking, and is refused before anything tells whether it exists.
func (s *Service) docToShare(root, path string) (files.Doc, error) {
	doc, err := files.Read(root, path)
	if err == nil {
		return doc, nil
	}
	d := files.Decide(s.fileRules(), root, path)
	if rel, relErr := filepath.Rel(root, d.Path); relErr == nil && filepath.IsLocal(rel) {
		return files.Doc{}, err
	}
	if !d.Opens {
		return files.Doc{}, sharingAsks(path, d)
	}
	if d.Err != nil {
		return files.Doc{}, &openFileError{path, d.Err}
	}
	content, err := files.ReadReal(d.Path)
	if err != nil {
		return files.Doc{}, &openFileError{path, err}
	}
	return files.Doc{Path: d.Path, Content: content}, nil
}

// sharingAsks tells the agent why the doc at path, which d asks about, isn't shared, and which setting would
// open it.
func sharingAsks(path string, d files.Decision) error {
	const listed = "listing the doc in files.allow would open it"
	var why, opens string
	switch d.Reason {
	case files.MatchesAsk:
		why = fmt.Sprintf("it's outside the working directory, and its name or a folder it's in matches %q in files.ask", d.Pattern)
		opens = listed
	case files.NotInOpen:
		why = "it's outside the working directory, and its name matches no pattern in files.open"
		opens = listed + ", as would a pattern in files.open that matches its name"
	default:
		why = "it's outside the working directory and the folders in files.allow, and files.open_outside is off"
		opens = listed + "; listing its folder there, or files.open_outside = true, would open it as files.open and files.ask say"
	}
	msg := fmt.Sprintf("%s can't be shared: %s. In the user's settings, %s. Changing them is the user's call: ask them in your conversation", path, why, opens)
	// By the name as given: the real one would tell where a symlink leads.
	if !files.IsMarkdown(path) {
		msg += ". Only a markdown (.md) file can be shared"
	}
	return errors.New(msg)
}
