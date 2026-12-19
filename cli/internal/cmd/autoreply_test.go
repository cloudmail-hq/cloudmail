package cmd

import (
	"net/http"
	"strings"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

// autoReplyServer answers GET /mailboxes/{m} with stored and echoes a PUT back
// as the mailbox, the way the Worker returns the merged settings.
func autoReplyServer(t *testing.T, stored string) (func(args ...string) *fail.Error, func() []hit) {
	t.Helper()
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		_, _ = w.Write([]byte(`{"id":"s@x.com","email":"s@x.com","settings":{"autoReply":` + stored + `}}`))
		return true
	})
	return func(args ...string) *fail.Error {
		return run(t, srv, append([]string{"--mailbox", "s@x.com", "autoreply"}, args...)...)
	}, hits
}

func autoReplyPatch(t *testing.T, h hit) map[string]any {
	t.Helper()
	settings, _ := h.body["settings"].(map[string]any)
	patch, ok := settings["autoReply"].(map[string]any)
	if !ok {
		t.Fatalf("body has no settings.autoReply: %v", h.body)
	}
	return patch
}

func TestAutoReplyOnSendsOnlyTheGivenFields(t *testing.T) {
	run, hits := autoReplyServer(t, `{"enabled":false,"message":""}`)
	if e := run("on", "--message", "Away.", "--subject", "Out", "--from", "2026-12-24T09:00:00Z",
		"--until", "2026-12-29T09:00:00+01:00", "--audience", "internal", "--internal-message", "Ask Sam."); e != nil {
		t.Fatalf("on: %v", e)
	}
	h := hits()
	if len(h) != 1 || h[0].method != "PUT" || h[0].path != "/api/v1/mailboxes/s@x.com" {
		t.Fatalf("requests = %+v (a message was given, so no read is needed)", h)
	}
	p := autoReplyPatch(t, h[0])
	want := map[string]any{
		"enabled": true, "message": "Away.", "subject": "Out", "internalMessage": "Ask Sam.",
		"startsAt": "2026-12-24T09:00:00Z", "endsAt": "2026-12-29T08:00:00Z",
		"audience": "internal", "knownSendersOnly": false,
	}
	for k, v := range want {
		if p[k] != v {
			t.Errorf("%s = %v, want %v", k, p[k], v)
		}
	}
	if len(p) != len(want) {
		t.Errorf("patch = %v, want only %v", p, want)
	}
}

func TestAutoReplyOnKeepsTheStoredMessage(t *testing.T) {
	run, hits := autoReplyServer(t, `{"enabled":false,"message":"Away until Monday."}`)
	if e := run("on", "--until", "none"); e != nil {
		t.Fatalf("on: %v", e)
	}
	h := hits()
	if len(h) != 2 || h[0].method != "GET" || h[1].method != "PUT" {
		t.Fatalf("requests = %+v", h)
	}
	p := autoReplyPatch(t, h[1])
	if _, has := p["message"]; has {
		t.Errorf("message sent though none was given: %v", p)
	}
	if v, has := p["endsAt"]; !has || v != nil {
		t.Errorf("--until none should send endsAt null: %v", p)
	}
}

func TestAutoReplyOnWithoutAnyMessageIsRefused(t *testing.T) {
	run, hits := autoReplyServer(t, `{"enabled":false,"message":""}`)
	if e := run("on"); exitOf(e) != fail.Usage {
		t.Fatalf("exit = %d, want usage (%v)", exitOf(e), e)
	}
	for _, h := range hits() {
		if h.method != "GET" {
			t.Errorf("changed something: %+v", h)
		}
	}
}

func TestAutoReplyOnRefusesBadInputBeforeSending(t *testing.T) {
	for _, args := range [][]string{
		{"on", "--message", "x", "--audience", "friends"},
		{"on", "--message", "x", "--from", "next week"},
		{"on", "--message", "x", "--from", "2026-12-29", "--until", "2026-12-24"},
		{"on", "--message", "x", "--message-file", "away.txt"},
	} {
		run, hits := autoReplyServer(t, `{}`)
		if e := run(args...); exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want usage", args, exitOf(e))
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
	}
}

func TestAutoReplyAudienceKnownClearsNothingElse(t *testing.T) {
	run, hits := autoReplyServer(t, `{"message":"Away."}`)
	if e := run("on", "--audience", "known"); e != nil {
		t.Fatalf("on: %v", e)
	}
	h := hits()
	p := autoReplyPatch(t, h[len(h)-1])
	if p["audience"] != "known" || p["knownSendersOnly"] != true {
		t.Errorf("patch = %v", p)
	}
}

func TestAutoReplyOffSendsOnlyEnabledFalse(t *testing.T) {
	run, hits := autoReplyServer(t, `{"enabled":true,"message":"Away."}`)
	if e := run("off"); e != nil {
		t.Fatalf("off: %v", e)
	}
	h := hits()
	if len(h) != 1 || h[0].method != "PUT" {
		t.Fatalf("requests = %+v", h)
	}
	p := autoReplyPatch(t, h[0])
	if len(p) != 1 || p["enabled"] != false {
		t.Errorf("patch = %v, want only enabled:false", p)
	}
}

func TestAutoReplyShowReadsTheOlderKnownSendersFlag(t *testing.T) {
	v := autoReplyViewOf(autoReplySettings{KnownSendersOnly: true, Audience: "everyone"})
	if v.Audience != "known" {
		t.Errorf("audience = %q, want known", v.Audience)
	}
	if v := autoReplyViewOf(autoReplySettings{}); v.Audience != "everyone" {
		t.Errorf("default audience = %q", v.Audience)
	}
	run, hits := autoReplyServer(t, `{"enabled":true,"message":"Away.","audience":"internal"}`)
	if e := run("show"); e != nil {
		t.Fatalf("show: %v", e)
	}
	if h := hits(); len(h) != 1 || h[0].method != "GET" || !strings.HasSuffix(h[0].path, "/mailboxes/s@x.com") {
		t.Errorf("requests = %+v", h)
	}
}

func TestAutoReplyCommandsMutateAsExpected(t *testing.T) {
	root, _ := NewRootCommand()
	for path, mutates := range map[string]bool{"autoreply show": false, "autoreply on": true, "autoreply off": true} {
		c, _, err := root.Find(strings.Fields(path))
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if got := commandMutates(c); got != mutates {
			t.Errorf("%s: mutates = %v, want %v", path, got, mutates)
		}
	}
}
