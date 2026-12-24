package store

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// The -shm's layout: the wal-index header, twice, then the checkpoint info.
const (
	shmMxFrame   = 16  // the header's last valid frame
	shmBackfill  = 96  // the checkpoint info's nBackfill
	shmReadMarks = 104 // aReadMark[1] to [4]; aReadMark[0] is always 0
	shmHeaders   = 136 // both headers and the checkpoint info
)

// A writer changing the -shm while the schema read reads it fails the read with
// SQLITE_READONLY_RECOVERY: the read is tried again once the writer is done.
func TestCheckSchemaRetriesWhenAWriterChangesTheShm(t *testing.T) {
	path, shm, known := attachedCopy(t)
	if _, err := shm.WriteAt(make([]byte, shmHeaders), 0); err != nil {
		t.Fatal(err)
	}

	wantRetried(t, path, known, sqlite3.SQLITE_READONLY_RECOVERY, func() { detach(t, shm) })
}

// A read takes the WAL's last frame from the -shm, then a read mark at or below it, to keep its frames
// from being checkpointed away. Another process can commit and move the marks past that frame in
// between, and a read-only connection can't set a mark of its own: SQLite fails the read with
// SQLITE_READONLY_CANTINIT, and a later try, taking the new last frame, finds a mark.
func TestCheckSchemaRetriesWhenTheReadMarksMovePastIt(t *testing.T) {
	path, shm, known := attachedCopy(t)
	mxFrame, nBackfill := shmUint32(t, shm, shmMxFrame), shmUint32(t, shm, shmBackfill)
	if nBackfill >= mxFrame {
		t.Fatalf("the WAL has %d frames, %d checkpointed: a read takes no mark", mxFrame, nBackfill)
	}
	setReadMarks(t, shm, mxFrame+1)

	wantRetried(t, path, known, sqlite3.SQLITE_READONLY_CANTINIT, func() { setReadMarks(t, shm, mxFrame) })
}

// attachedCopy copies the files of a store while it has them open, -wal and -shm included, with no
// connection in this process sharing them with a read of the copy. To SQLite, a writer is attached to
// the copy: the test holds the read lock on the -shm's DMS byte that every attached connection holds. It
// is an open file description lock, which SQLite in the same process sees, unlike a POSIX one.
// Linux-only for that lock.
func attachedCopy(t *testing.T) (path string, shm *os.File, known int64) {
	t.Helper()
	live := filepath.Join(t.TempDir(), "shit.db")
	s, err := Open(context.Background(), live)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if known, err = lastMigration(migrations()); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(t.TempDir(), "shit.db")
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := copyFile(live+suffix, path+suffix); err != nil {
			t.Fatal(err)
		}
	}
	if shm, err = os.OpenFile(path+"-shm", os.O_RDWR, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { shm.Close() })
	lockDMS(t, shm, unix.F_RDLCK)
	return path, shm, known
}

// detach releases the DMS lock attachedCopy took: the writer is done.
func detach(t *testing.T, shm *os.File) {
	lockDMS(t, shm, unix.F_UNLCK)
}

func lockDMS(t *testing.T, shm *os.File, typ int16) {
	t.Helper()
	// SQLite's unix VFS: the DMS byte follows the WAL's lock bytes.
	const dms = (22+sqlite3.SQLITE_SHM_NLOCK)*4 + sqlite3.SQLITE_SHM_NLOCK
	lock := unix.Flock_t{Type: typ, Whence: 0, Start: dms, Len: 1}
	if err := unix.FcntlFlock(shm.Fd(), unix.F_OFD_SETLK, &lock); err != nil {
		t.Fatal(err)
	}
}

func shmUint32(t *testing.T, shm *os.File, off int64) uint32 {
	t.Helper()
	b := make([]byte, 4)
	if _, err := shm.ReadAt(b, off); err != nil {
		t.Fatal(err)
	}
	return binary.NativeEndian.Uint32(b)
}

// setReadMarks sets the first read mark to frame, as a read of that frame does, and the others to
// unused, as a checkpoint does.
func setReadMarks(t *testing.T, shm *os.File, frame uint32) {
	t.Helper()
	b := make([]byte, 16)
	binary.NativeEndian.PutUint32(b, frame)
	for i := 4; i < len(b); i += 4 {
		binary.NativeEndian.PutUint32(b[i:], 0xffffffff)
	}
	if _, err := shm.WriteAt(b, shmReadMarks); err != nil {
		t.Fatal(err)
	}
}

// wantRetried checks that a read of the copy at path fails with code, and that checkSchema reads it
// again after done, which ends what got in the way, and gets the schema.
func wantRetried(t *testing.T, path string, known int64, code int, done func()) {
	t.Helper()
	ctx := context.Background()
	_, _, first := readSchema(ctx, path, known)
	var e *sqlite.Error
	if !errors.As(first, &e) || e.Code() != code {
		t.Fatalf("the first read = %v, want SQLite's code %d", first, code)
	}
	reads := 0
	replaceSchemaDSN(t, func(p string) string {
		reads++
		if reads == 2 {
			done()
		}
		return readOnlyDSN(p)
	})

	schema, existing, err := checkSchema(ctx, path, known)
	if err != nil || !existing || schema != known {
		t.Fatalf("checkSchema = %d, %v, %v, want %d, true, nil", schema, existing, err, known)
	}
	if reads != 2 {
		t.Errorf("read the schema %d times, want 2", reads)
	}
}
