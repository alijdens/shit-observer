package config

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// OwnerName is the name of the setting that holds the owner's name.
const OwnerName = "owner.name"

// ApproveGuests is the name of the setting that asks the owner about each guest.
const ApproveGuests = "sharing.approve_guests"

// SendGuestComments is the name of the setting that sends guests' comments to the agent as they arrive.
const SendGuestComments = "sharing.send_guest_comments"

// maxName is the most characters a person's name has.
const maxName = 60

// PersonName is name without the spaces around it, or why it can't be shown as a person's in a review: it is
// too long, or holds a character that would change how the text around it reads. An empty name is none, and
// no error.
func PersonName(name string) (string, error) {
	name = strings.TrimSpace(name)
	for _, r := range name {
		switch {
		case r == utf8.RuneError:
			return "", errors.New("a name is UTF-8 text, and this one isn't")
		case ChangesText(r):
			return "", fmt.Errorf("a name can't have control or direction-changing characters, and this one has %U", r)
		}
	}
	if n := utf8.RuneCountInString(name); n > maxName {
		return "", fmt.Errorf("a name has at most %d characters, and this one has %d", maxName, n)
	}
	return name, nil
}

// ChangesText is whether r, in a name, would change how the text around it reads: a control or
// direction-changing character, or a line or paragraph separator, which breaks a line as those do.
func ChangesText(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) || r == '\u2028' || r == '\u2029'
}

func checkPersonName(v any, _ string) (any, error) { return PersonName(v.(string)) }

// OwnerNameSet is whether the owner has a name: the one the daemon runs with, or one they wrote in the config
// file since, which it uses from its next start.
func (l *Live) OwnerNameSet() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cfg.Owner.Name != "" {
		return true
	}
	path, err := l.path()
	if err != nil {
		return false
	}
	// A file that can't be read is said when a name is saved in it.
	v, _, _ := fileValue(path, "owner", "name")
	name, ok := v.(string)
	return ok && strings.TrimSpace(name) != ""
}
