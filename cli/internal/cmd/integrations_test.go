package cmd

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

const discordURL = "https://discord.com/api/webhooks/1/abcdef"
const conID = "con_0123456789abcdef01234567"

func connectionServer(t *testing.T) (func(args ...string) *fail.Error, func() []hit) {
	t.Helper()
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch {
		case r.Method == "DELETE" && strings.HasPrefix(r.URL.Path, "/api/v1/adapters/"):
			_, _ = w.Write([]byte(`{"removed":["` + conID + `"]}`))
		case r.Method == "DELETE":
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/test"):
			_, _ = w.Write([]byte(`{"ok":false,"status":404,"error":"Unknown Webhook"}`))
		case strings.HasSuffix(r.URL.Path, "/deliveries") || r.URL.Path == "/api/v1/connections" && r.Method == "GET" ||
			r.URL.Path == "/api/v1/adapters":
			_, _ = w.Write([]byte(`[]`))
		default:
			_, _ = w.Write([]byte(`{"id":"` + conID + `","adapter":"discord","name":"Sales","mailboxes":null,"status":"active","secretHint":"cdef","createdAt":"x","updatedAt":"x"}`))
		}
		return true
	})
	return func(args ...string) *fail.Error { return run(t, srv, args...) }, hits
}

func TestConnectionCreateReadsTheCredentialFromEnvAndFile(t *testing.T) {
	t.Setenv("DISCORD_HOOK", discordURL)
	file := filepath.Join(t.TempDir(), "hook")
	if err := os.WriteFile(file, []byte(discordURL+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, src := range [][]string{{"--secret-env", "DISCORD_HOOK"}, {"--secret-file", file}} {
		run, hits := connectionServer(t)
		args := append([]string{"connection", "create", "discord", "--name", "Sales",
			"--mailbox", "s@x.com", "--mailbox", "t@x.com"}, src...)
		if e := run(args...); e != nil {
			t.Fatalf("%v: %v", src, e)
		}
		h := hits()
		if len(h) != 1 || h[0].method != "POST" || h[0].path != "/api/v1/connections" {
			t.Fatalf("%v: requests = %+v", src, h)
		}
		b := h[0].body
		if b["adapter"] != "discord" || b["name"] != "Sales" || b["secret"] != discordURL {
			t.Errorf("%v: body = %v", src, b)
		}
		if m, _ := b["mailboxes"].([]any); len(m) != 2 {
			t.Errorf("%v: mailboxes = %v", src, b["mailboxes"])
		}
	}
}

func TestConnectionCreateAllMailboxesSendsNull(t *testing.T) {
	t.Setenv("DISCORD_HOOK", discordURL)
	run, hits := connectionServer(t)
	if e := run("connection", "create", "discord", "--name", "Ops", "--all-mailboxes", "--secret-env", "DISCORD_HOOK"); e != nil {
		t.Fatal(e)
	}
	b := hits()[0].body
	if v, has := b["mailboxes"]; !has || v != nil {
		t.Errorf("mailboxes = %v (present %v), want null", v, has)
	}
}

func TestConnectionCreateRefusesBadInputBeforeSending(t *testing.T) {
	t.Setenv("DISCORD_HOOK", discordURL)
	t.Setenv("EMPTY_HOOK", "")
	for _, args := range [][]string{
		// A credential as a plain flag value would land in shell history.
		{"--name", "x", "--mailbox", "s@x.com", "--secret", discordURL},
		{"--name", "x", "--mailbox", "s@x.com"},                  // no credential
		{"--name", "x", "--secret-env", "DISCORD_HOOK"},          // no mailboxes
		{"--mailbox", "s@x.com", "--secret-env", "DISCORD_HOOK"}, // no name
		{"--name", "x", "--mailbox", "s@x.com", "--secret-env", "EMPTY_HOOK"},
		{"--name", "x", "--mailbox", "s@x.com", "--all-mailboxes", "--secret-env", "DISCORD_HOOK"},
		{"--name", "x", "--mailbox", "s@x.com", "--secret-env", "DISCORD_HOOK", "--secret-file", "f"},
	} {
		run, hits := connectionServer(t)
		if e := run(append([]string{"connection", "create", "discord"}, args...)...); exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want usage (%v)", args, exitOf(e), e)
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
	}
}

func TestConnectionCreateDryRunRedactsTheCredential(t *testing.T) {
	t.Setenv("DISCORD_HOOK", discordURL)
	run, hits := connectionServer(t)
	if e := run("--dry-run", "connection", "create", "discord", "--name", "x", "--mailbox", "s@x.com",
		"--secret-env", "DISCORD_HOOK"); exitOf(e) != fail.DryRun {
		t.Fatalf("exit = %d, want dry run", exitOf(e))
	}
	if h := hits(); len(h) != 0 {
		t.Errorf("sent %+v", h)
	}
}

func TestConnectionUpdateSendsOnlyWhatChanged(t *testing.T) {
	run, hits := connectionServer(t)
	if e := run("connection", "update", conID, "--name", "Renamed"); e != nil {
		t.Fatal(e)
	}
	h := hits()
	if len(h) != 1 || h[0].method != "PATCH" || h[0].path != "/api/v1/connections/"+conID {
		t.Fatalf("requests = %+v", h)
	}
	if len(h[0].body) != 1 || h[0].body["name"] != "Renamed" {
		t.Errorf("body = %v", h[0].body)
	}
	if e := run("connection", "update", conID); exitOf(e) != fail.Usage {
		t.Errorf("update with nothing to change: exit = %d", exitOf(e))
	}
}

func TestDestructiveIntegrationCommandsNeedConsent(t *testing.T) {
	for _, args := range [][]string{
		{"adapter", "remove", "discord"},
		{"connection", "delete", conID},
	} {
		run, hits := connectionServer(t)
		if e := run(args...); exitOf(e) != fail.WriteRefused {
			t.Errorf("%v: exit = %d, want %d", args, exitOf(e), fail.WriteRefused)
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
		if e := run(append(args, "--yes")...); e != nil {
			t.Errorf("%v --yes: %v", args, e)
		}
	}
}

func TestIntegrationCommandsReachTheirRoutes(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"adapter", "list"}, "GET /api/v1/adapters"},
		{[]string{"adapter", "install", "discord"}, "POST /api/v1/adapters/discord/install"},
		{[]string{"connection", "list", "--adapter", "discord", "--mailbox", "s@x.com"}, "GET /api/v1/connections?adapter=discord&mailbox=s%40x.com"},
		{[]string{"connection", "show", conID}, "GET /api/v1/connections/" + conID},
		{[]string{"connection", "deliveries", conID, "--limit", "5"}, "GET /api/v1/connections/" + conID + "/deliveries?limit=5"},
		{[]string{"connection", "retry", conID, "nd_1"}, "POST /api/v1/connections/" + conID + "/deliveries/nd_1/retry"},
		{[]string{"connection", "adopt", conID}, "POST /api/v1/connections/" + conID + "/adopt"},
	} {
		run, hits := connectionServer(t)
		if e := run(tc.args...); e != nil {
			t.Errorf("%v: %v", tc.args, e)
			continue
		}
		h := hits()
		got := ""
		if len(h) > 0 {
			got = h[0].method + " " + h[0].path
			if h[0].query != "" {
				got += "?" + h[0].query
			}
		}
		if got != tc.want {
			t.Errorf("%v: request = %q, want %q", tc.args, got, tc.want)
		}
	}
}

func TestConnectionTestFailureExitsNonZero(t *testing.T) {
	run, hits := connectionServer(t)
	e := run("connection", "test", conID)
	if exitOf(e) != fail.Err || !strings.Contains(e.Message, "status 404: Unknown Webhook") {
		t.Fatalf("exit = %d, err = %v", exitOf(e), e)
	}
	if h := hits(); len(h) != 1 || h[0].method+" "+h[0].path != "POST /api/v1/connections/"+conID+"/test" {
		t.Errorf("requests = %+v", h)
	}
}

func TestNotifyActionNeedsAConnectionID(t *testing.T) {
	cond := []api.RuleCondition{{Field: "always", Operator: "is_true"}}
	good := api.RuleInput{Conditions: cond, Actions: []api.RuleAction{{Type: "notify", Value: conID}}}
	if err := good.Validate(true); err != nil {
		t.Errorf("notify:%s refused: %v", conID, err)
	}
	for _, v := range []string{"", "con_123", "Sales alerts", "con_0123456789ABCDEF01234567"} {
		in := api.RuleInput{Conditions: cond, Actions: []api.RuleAction{{Type: "notify", Value: v}}}
		if err := in.Validate(true); err == nil {
			t.Errorf("notify:%q accepted", v)
		}
	}
}

func TestIntegrationReadsAreNotMutations(t *testing.T) {
	root, _ := NewRootCommand()
	for path, mutates := range map[string]bool{
		"adapter list": false, "connection list": false, "connection show": false,
		"connection deliveries": false, "connection create": true, "connection test": true,
		"adapter remove": true,
	} {
		c, _, err := root.Find(strings.Fields(path))
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if got := commandMutates(c); got != mutates {
			t.Errorf("%s: mutates = %v, want %v", path, got, mutates)
		}
	}
}
