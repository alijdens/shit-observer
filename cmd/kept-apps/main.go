// Command kept-apps keeps the apps of replaced lines in the repo for the relay (internal/keptapps). It isn't
// shipped.
//
//	kept-apps pack <dist> <notices> <release tag> <dir>   archives the tag's build of the app, dist, and its notices
//	                                                      file into dir
//	kept-apps prune <replaced lines> <dir>                deletes the archives in dir past their time, then the
//	                                                      oldest while there are more than the relay keeps
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/alijdens/shit-observer/internal/keptapps"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "kept-apps:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	switch {
	case len(args) == 5 && args[0] == "pack":
		notices, err := os.ReadFile(args[2])
		if err != nil {
			return err
		}
		p, err := keptapps.Pack(args[4], os.DirFS(args[1]), notices, args[3])
		if err != nil {
			return err
		}
		fmt.Println("wrote", p)
		return nil
	case len(args) == 3 && args[0] == "prune":
		replaced, err := keptapps.ParseReplaced(args[1])
		if err != nil {
			return err
		}
		deleted, err := keptapps.Prune(args[2], replaced, time.Now())
		for _, name := range deleted {
			fmt.Println("deleted", name)
		}
		if err == nil && len(deleted) == 0 {
			fmt.Println("no kept app to delete")
		}
		return err
	}
	return fmt.Errorf("usage: kept-apps pack <dist> <notices> <release tag> <dir> | prune <replaced lines> <dir>")
}
