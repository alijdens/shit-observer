package store

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// instanceKeyRef returns where the instance's own key is, which the database doesn't hold: a file next
// to it, see InstanceKey. It is empty until recorded.
func (s *Store) instanceKeyRef(ctx context.Context) (string, error) {
	ref, err := s.queries(ctx).instance.GetInstanceKeyRef(ctx)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return ref.String, err
}

// SetInstanceKeyRef records where the instance's own key is.
func (s *Store) SetInstanceKeyRef(ctx context.Context, ref string) error {
	return s.queries(ctx).instance.SetInstanceKeyRef(ctx, sql.NullString{String: ref, Valid: true})
}

// instanceKeyFile is where InstanceKey creates the key, next to the database.
const instanceKeyFile = "instance.key"

// instanceKeyTemp is the pattern of the file a new key is written to before it is linked into place.
const instanceKeyTemp = ".instance-key-*"

// InstanceKey returns the instance's static ECDH P-256 key, the one devices handshake with, creating it
// on the first call in a file only the current user can read. Browsers pin the key when they pair, so once
// its location is recorded a missing or unreadable file is an error, never a reason to make a new key.
func (s *Store) InstanceKey(ctx context.Context) (*ecdh.PrivateKey, error) {
	ref, err := s.instanceKeyRef(ctx)
	if err != nil {
		return nil, err
	}
	if ref != "" {
		return readInstanceKey(filepath.Join(s.dir, ref))
	}
	key, err := createInstanceKey(filepath.Join(s.dir, instanceKeyFile))
	if err != nil {
		return nil, err
	}
	if err := s.SetInstanceKeyRef(ctx, instanceKeyFile); err != nil {
		return nil, err
	}
	return key, nil
}

func readInstanceKey(path string) (*ecdh.PrivateKey, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("instance key: %w", err)
	}
	key, err := ecdh.P256().NewPrivateKey(b)
	if err != nil {
		return nil, fmt.Errorf("instance key %s: %w", path, err)
	}
	return key, nil
}

// createInstanceKey writes a new key to path, or reads the one already there: a key file whose location
// wasn't recorded yet is one a previous run created just before stopping.
func createInstanceKey(path string) (*ecdh.PrivateKey, error) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	// Written aside and linked into place, so path never holds a partial key and an existing one is never
	// replaced. CreateTemp makes the file 0600.
	tmp, err := os.CreateTemp(filepath.Dir(path), instanceKeyTemp)
	if err != nil {
		return nil, fmt.Errorf("instance key: %w", err)
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(key.Bytes())
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, fmt.Errorf("instance key: %w", err)
	}
	if err := os.Link(tmp.Name(), path); errors.Is(err, fs.ErrExist) {
		return readInstanceKey(path)
	} else if err != nil {
		return nil, fmt.Errorf("instance key: %w", err)
	}
	return key, nil
}
