package cmd

import (
	"os"
	"regexp"
	"testing"
)

// The server answers an unknown folder with an empty list, so a wrong id here
// looks like an empty folder.
func TestSystemFoldersMatchTheServer(t *testing.T) {
	src, err := os.ReadFile("../../../shared/folders.ts")
	if err != nil {
		t.Skip("the app's source is not next to the CLI")
	}
	server := map[string]bool{}
	for _, m := range regexp.MustCompile(`(?m)^\t[A-Z]+: "([a-z]+)",`).FindAllStringSubmatch(string(src), -1) {
		server[m[1]] = true
	}
	if len(server) < 6 {
		t.Fatalf("read only %d folders from shared/folders.ts", len(server))
	}
	for _, id := range schemaEnums()["system_folders"] {
		if !server[id] {
			t.Errorf("system folder %q is not one of the server's", id)
		}
	}
}
