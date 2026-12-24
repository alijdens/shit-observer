//go:build darwin || freebsd || solaris || aix

package files

import "golang.org/x/sys/unix"

// walkMode opens the directories above a root needing only search permission, as a plain read does.
const walkMode = unix.O_SEARCH
