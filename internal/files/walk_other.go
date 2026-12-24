//go:build unix && !(linux || darwin || freebsd || solaris || aix)

package files

import "golang.org/x/sys/unix"

// walkMode needs read permission on the directories above a root: these systems have no open mode
// needing only search permission.
const walkMode = unix.O_RDONLY
