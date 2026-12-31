package reviews

import (
	"context"
	"fmt"
	"strconv"
	"unicode/utf16"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Bounds are how much a device may add to a review, so a
// paired browser can't grow one past what the relay carries in a snapshot. The agent's operations are
// never refused by them, though its threads and comments count towards the totals.
type Bounds struct {
	// Comment and Quote are in characters, UTF-16 code units as anchor offsets are, so a browser counts
	// as the instance does.
	Comment int
	Quote   int
	// ThreadComments are the comments a thread may have, and Threads the threads a review may have,
	// resolved ones included, what guests write left out of both.
	ThreadComments int64
	Threads        int64
	// DeviceBytes are the UTF-8 bytes of what devices sent a review: the owner's comments, the devices'
	// reports, the quotes of the threads they opened, the new texts of the owner's doc edits and the
	// texts of the edit conflicts they opened.
	DeviceBytes int64
	// OwnerVersionBytes are the stored, compressed bytes of the doc versions the owner's edits made in a
	// review, each content once.
	OwnerVersionBytes int64
	Guests            GuestBounds
}

// GuestBounds are how much all the guests of a review may add to it. They are counted apart from the owner's,
// so guests never use up what the owner needs.
type GuestBounds struct {
	// ThreadComments are guests' comments in one thread, and Threads those guests opened, resolved ones
	// included.
	ThreadComments, Threads int64
	// Bytes are the UTF-8 bytes of guests' comments, of the names they came with and of the quotes of the
	// threads they opened.
	Bytes int64
}

// DefaultBounds are the instance's bounds.
var DefaultBounds = Bounds{
	Comment: 20_000, Quote: 4_000, ThreadComments: 200, Threads: 500, DeviceBytes: 4 << 20, OwnerVersionBytes: 32 << 20,
	Guests: GuestBounds{ThreadComments: 100, Threads: 100, Bytes: 1 << 20},
}

func (b Bounds) message() *appv1.ContentBounds {
	return &appv1.ContentBounds{Comment: uint32(b.Comment), Quote: uint32(b.Quote)}
}

// commentFits refuses a device's comment longer than the bound with an *Unmet.
func (b Bounds) commentFits(text string) error {
	if chars(text) > b.Comment {
		return &Unmet{fmt.Errorf("A comment can be at most %s characters", thousands(int64(b.Comment)))}
	}
	return nil
}

// quoteFits refuses a device's new thread whose quote is longer than the bound with an *Unmet.
func (b Bounds) quoteFits(quote string) error {
	if chars(quote) > b.Quote {
		return &Unmet{fmt.Errorf("A passage to comment on can be at most %s characters", thousands(int64(b.Quote)))}
	}
	return nil
}

// addition is what a device's command adds to a review: a new thread, or a comment in thread; its text;
// and a new thread's quote.
type addition struct {
	newThread bool
	thread    int64
	text      string
	quote     string
	// boundQuote holds the quote to the quote bound. A render problem's, its block's whole source, is
	// bounded only by the review's bytes.
	boundQuote bool
}

// room refuses with an *Unmet a device's command that would take the review past a bound, within the
// transaction ctx carries.
func (b Bounds) room(ctx context.Context, st *store.Store, handle string, add addition) error {
	if _, err := st.Review(ctx, handle); err != nil {
		return err
	}
	if add.boundQuote {
		if err := b.quoteFits(add.quote); err != nil {
			return err
		}
	}
	if err := b.commentFits(add.text); err != nil {
		return err
	}
	if !add.newThread {
		_, n, err := st.ThreadComments(ctx, handle, add.thread)
		if err != nil {
			return err
		}
		if n >= b.ThreadComments {
			return &Unmet{fmt.Errorf("A thread can have at most %s comments", thousands(b.ThreadComments))}
		}
	}
	held, err := st.ReviewContent(ctx, handle)
	if err != nil {
		return err
	}
	if add.newThread && held.Threads >= b.Threads {
		return &Unmet{fmt.Errorf("A review can have at most %s threads, resolved ones included", thousands(b.Threads))}
	}
	return b.deviceBytesFit(held, int64(len(add.text)+len(add.quote)))
}

// guestRoom is room for what a guest's command adds under name, whose bounds are its own.
func (b Bounds) guestRoom(ctx context.Context, st *store.Store, handle, name string, add addition) error {
	if err := b.quoteFits(add.quote); err != nil {
		return err
	}
	if err := b.commentFits(add.text); err != nil {
		return err
	}
	if !add.newThread {
		n, _, err := st.ThreadComments(ctx, handle, add.thread)
		if err != nil {
			return err
		}
		if n >= b.Guests.ThreadComments {
			return &Unmet{fmt.Errorf("Guests can write at most %s comments in one thread", thousands(b.Guests.ThreadComments))}
		}
	}
	held, err := st.ReviewContent(ctx, handle)
	if err != nil {
		return err
	}
	if add.newThread && held.GuestThreads >= b.Guests.Threads {
		return &Unmet{fmt.Errorf("Guests can start at most %s threads in a review, resolved ones included", thousands(b.Guests.Threads))}
	}
	if held.GuestBytes+int64(len(add.text)+len(add.quote)+len(name)) > b.Guests.Bytes {
		return &Unmet{fmt.Errorf("What guests write in a review, with their names and the passages they quote, can take at most %s in all", size(b.Guests.Bytes))}
	}
	return nil
}

func (b Bounds) deviceBytesFit(held store.ReviewContent, add int64) error {
	if held.DeviceBytes+add > b.DeviceBytes {
		return &Unmet{fmt.Errorf("A review's comments, the passages they quote and the doc's edits can take at most %s in all", size(b.DeviceBytes))}
	}
	return nil
}

// editFits refuses with an *Unmet the owner's edit whose new text would take the review past its
// device-authored bytes, within the transaction ctx carries.
func (b Bounds) editFits(ctx context.Context, st *store.Store, handle, newText string) error {
	held, err := st.ReviewContent(ctx, handle)
	if err != nil {
		return err
	}
	return b.deviceBytesFit(held, int64(len(newText)))
}

// conflictFits refuses with an *Unmet the edit conflict whose thread or texts would take the review past
// its bounds, within the transaction ctx carries.
func (b Bounds) conflictFits(ctx context.Context, st *store.Store, handle string, c store.ConflictTexts) error {
	held, err := st.ReviewContent(ctx, handle)
	if err != nil {
		return err
	}
	if held.Threads >= b.Threads {
		return &Unmet{fmt.Errorf("A review can have at most %s threads, resolved ones included", thousands(b.Threads))}
	}
	return b.deviceBytesFit(held, int64(len(c.Base)+len(c.Mine)+len(c.Theirs)))
}

// ownerVersionsFit refuses with an *Unmet once the versions the owner's edits made take the review past
// their budget, the version being decided included, within the transaction ctx carries.
func (b Bounds) ownerVersionsFit(ctx context.Context, st *store.Store, handle string) error {
	n, err := st.OwnerVersionBytes(ctx, handle)
	if err != nil {
		return err
	}
	if n > b.OwnerVersionBytes {
		return &Unmet{fmt.Errorf("The versions a review's edits make can take at most %s, compressed", size(b.OwnerVersionBytes))}
	}
	return nil
}

// chars counts text's characters as a browser does, in UTF-16 code units.
func chars(text string) int {
	n := 0
	for _, r := range text {
		n += utf16.RuneLen(r)
	}
	return n
}

// thousands writes n with commas between its thousands, as the owner reads a bound.
func thousands(n int64) string {
	s := strconv.FormatInt(n, 10)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}

// size writes n bytes in the largest unit that holds it whole.
func size(n int64) string {
	switch {
	case n > 0 && n%(1<<20) == 0:
		return thousands(n>>20) + " MiB"
	case n > 0 && n%(1<<10) == 0:
		return thousands(n>>10) + " KiB"
	}
	return thousands(n) + " bytes"
}
