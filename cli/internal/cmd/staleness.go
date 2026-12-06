package cmd

import (
	"os"
	"runtime"
	"strconv"
	"strings"
)

// UpdateCommand is the documented one-line update for macOS and Linux.
const UpdateCommand = "curl -fsSL https://raw.githubusercontent.com/cloudmail-hq/skills/main/skills/cloudmail/scripts/install.sh | CLOUDMAIL_VERSION=latest sh"

// ReleasesURL is where every release's CLI archives are. Windows has no
// one-line installer (the script above needs sh), so the hint points here.
const ReleasesURL = "https://github.com/cloudmail-hq/cloudmail/releases/latest"

// updateHint is how to update on this operating system.
func updateHint(goos string) string {
	if goos == "windows" {
		return "download the windows zip from " + ReleasesURL
	}
	return UpdateCommand
}

// parseSemver reads "v1.2.3" or "1.2.3" (a suffix such as -dirty or -3-gabc is
// ignored). ok is false for anything else, such as a bare commit hash.
func parseSemver(v string) (out [3]int, ok bool) {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if i := strings.IndexAny(v, "-+ "); i >= 0 {
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// behind reports whether CLI version a is a minor or major release behind
// deployment version b. The CLI ships with every app release, and patch
// releases (fixes) come several times a day, so a patch behind is not worth a
// line on every command. False when either cannot be read, and for 0.0.0 (the
// pseudo-version Go stamps on an untagged build), so a dev build never nags.
func behind(a, b string) bool {
	x, ok1 := parseSemver(a)
	y, ok2 := parseSemver(b)
	if !ok1 || !ok2 || x == [3]int{} {
		return false
	}
	if x[0] != y[0] {
		return x[0] < y[0]
	}
	return x[1] < y[1]
}

// warnIfStale prints one line on stderr when the deployment says it was built
// with a CLI at least one minor release newer than this one. Silent with --quiet, with
// CLOUDMAIL_NO_UPDATE_CHECK=1, for dev builds and when the server sent nothing.
// It never changes the exit code or stdout.
func (a *App) warnIfStale() {
	if a == nil || a.Client == nil || a.Out == nil {
		return
	}
	if os.Getenv("CLOUDMAIL_NO_UPDATE_CHECK") == "1" {
		return
	}
	server := a.Client.ServerCLIVersion()
	if !behind(Version, server) {
		return
	}
	a.Out.Warn("this cloudmail CLI (%s) is older than the deployment (built with %s); update with: %s",
		Version, server, updateHint(runtime.GOOS))
}
