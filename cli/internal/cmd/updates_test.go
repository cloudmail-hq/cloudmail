package cmd

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// Synthetic fixtures only.
const updatesFailedBody = `{"current":"1.0.0","latest":null,"updateAvailable":false,"security":false,"manual":false,
  "releases":[],"checkedAt":null,"error":"Couldn't reach the release feed. Try again later."}`

const updatesAvailableBody = `{"current":"1.0.0","latest":"1.1.0","updateAvailable":true,"security":true,"manual":false,
  "releases":[{"version":"1.1.0","published_at":"2026-12-10","security":true,"manual":false,"notes":"Fix.","url":"https://github.com/cloudmail-hq/cloudmail/releases/tag/v1.1.0"}],
  "checkedAt":1,"error":null}`

func TestUpdatesJSONKeepsTheWholeAnswer(t *testing.T) {
	srv, hits := aiServer(t, func(_ *http.Request, w http.ResponseWriter) { _, _ = w.Write([]byte(updatesFailedBody)) })
	out, e := runAI(t, srv, "", "json", "updates")
	if e != nil {
		t.Fatalf("updates: %v", e)
	}
	if h := hits(); len(h) != 1 || h[0].Path != "/api/v1/system/updates" {
		t.Fatalf("requests = %+v", h)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("--json is not the update object: %v\n%s", err, out)
	}
	if got["error"] == nil || got["current"] != "1.0.0" {
		t.Fatalf("a failed check must say so in --json: %s", out)
	}
}

func TestUpdatesTableShowsReleasesAndFullDate(t *testing.T) {
	srv, hits := aiServer(t, func(_ *http.Request, w http.ResponseWriter) { _, _ = w.Write([]byte(updatesAvailableBody)) })
	out, e := runAI(t, srv, "", "table", "updates", "--refresh")
	if e != nil {
		t.Fatalf("updates: %v", e)
	}
	if h := hits(); len(h) != 1 || !strings.Contains(h[0].RawQuery, "refresh=1") {
		t.Fatalf("requests = %+v", h)
	}
	for _, want := range []string{"1.1.0", "2026-12-10", "releases/tag/v1.1.0"} {
		if !strings.Contains(out, want) {
			t.Errorf("table lacks %q:\n%s", want, out)
		}
	}
}
