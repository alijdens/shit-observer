// Package version holds the binary's version and commit.
package version

// Version and Commit are set at build time by the Makefile:
// a release's semver, or a local build's with build metadata, and the commit's 12-character hash. A plain
// `go build` leaves "dev" and no commit.
var (
	Version = "dev"
	Commit  = ""
)

// Channel is where a release build's releases are published, which it updates from: the page of the public
// repo's GitHub releases, set by `make release`. Other builds have
// none, and don't update themselves.
var Channel = ""

// InstallURL is the install script a release build was built from, INSTALL_URL in the Makefile, which
// `shit uninstall` names to install shit again. Other builds have none.
var InstallURL = ""

// String is the version with its commit, as `shit --version` prints it: "0.8.0 (0123456789ab)".
func String() string {
	return Format(Version, Commit)
}

// Format is a version with its commit, or the version alone when there is no commit.
func Format(version, commit string) string {
	if commit == "" {
		return version
	}
	return version + " (" + commit + ")"
}
