package cmd

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

const flowApprovalJSON = `{"id":"apr_0123456789abcdef0123","mailbox":"support@example.com",` +
	`"approval_url":"https://mail.example.com/mail/support%40example.com/approvals?id=apr_0123456789abcdef0123",` +
	`"kind":"rest_send","status":"%s","recipients":["c@example.org"],"subject":"Hi","messages":[],` +
	`"tracking_added_at_send":true,"editable":true,"revision":1,"requested_by":{"via":"api"},` +
	`"result":null,"error":null,"decided_by":null,"created_at":"2026-11-15T10:00:00.000Z",` +
	`"decided_at":null,"expires_at":"2099-11-22T10:00:00.000Z","sent_messages":%s}`

func approvalWith(status, sent string) string {
	return strings.Replace(strings.Replace(flowApprovalJSON, "%s", status, 1), "%s", sent, 1)
}

func TestApprovalListChecksEveryMailboxUnlessOneIsNamed(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch r.URL.Path {
		case "/api/v1/approvals":
			_, _ = w.Write([]byte(`{"approvals":[` + approvalWith("pending", "[]") + `],"mailboxes_checked":["devops@example.com","support@example.com"],"truncated":false}`))
		default:
			_, _ = w.Write([]byte(`{"approvals":[]}`))
		}
		return true
	})
	// A default mailbox from the environment does not narrow the list.
	t.Setenv("CLOUDMAIL_MAILBOX", "devops@example.com")
	stdout, stderr, err := captureBoth(t, srv.URL, "approval", "list")
	if err != nil {
		t.Fatalf("err = %v\n%s", err, stderr)
	}
	var rows []map[string]any
	if jerr := json.Unmarshal([]byte(stdout), &rows); jerr != nil || len(rows) != 1 {
		t.Fatalf("stdout = %s (%v)", stdout, jerr)
	}
	if rows[0]["mailbox"] != "support@example.com" || !strings.Contains(rows[0]["approval_url"].(string), "approvals?id=apr_") {
		t.Errorf("row lacks mailbox or approval_url: %v", rows[0])
	}
	if got := hits(); got[0].path != "/api/v1/approvals" {
		t.Errorf("hit %s, want /api/v1/approvals", got[0].path)
	}

	// --mailbox on the command line asks only that mailbox, and an empty result says so.
	_, stderr, err = captureBoth(t, srv.URL, "approval", "list", "--mailbox", "devops@example.com", "-o", "table")
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	last := hits()[len(hits())-1]
	if last.path != "/api/v1/mailboxes/devops@example.com/approvals" {
		t.Errorf("hit %s", last.path)
	}
	_ = stderr
}

// An agent reads JSON, where the table's "nothing matched" line never shows.
// An empty result must still say on stderr which mailbox was checked and how
// to look further (report item 12).
func TestEmptyResultsNameTheMailboxInJSON(t *testing.T) {
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch {
		case strings.HasSuffix(r.URL.Path, "/search"):
			_, _ = w.Write([]byte(`{"emails":[],"totalCount":0}`))
		case r.URL.Path == "/api/v1/approvals":
			_, _ = w.Write([]byte(`{"approvals":[],"mailboxes_checked":["devops@example.com","support@example.com"],"truncated":false}`))
		default:
			_, _ = w.Write([]byte(`{"approvals":[]}`))
		}
		return true
	})
	t.Setenv("CLOUDMAIL_MAILBOX", "devops@example.com")
	cases := []struct {
		args []string
		want []string
	}{
		{[]string{"mail", "search", "invoice"}, []string{"devops@example.com", "--all", "--mailbox"}},
		{[]string{"approval", "list", "--mailbox", "devops@example.com"}, []string{"nothing pending in devops@example.com", "drop --mailbox"}},
		{[]string{"approval", "list"}, []string{"nothing pending in 2 mailbox(es)"}},
	}
	for _, tc := range cases {
		stdout, stderr, err := captureBoth(t, srv.URL, tc.args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", tc.args, err, stderr)
		}
		if strings.Contains(stdout, "nothing") {
			t.Errorf("%v: the hint leaked into stdout: %s", tc.args, stdout)
		}
		for _, w := range tc.want {
			if !strings.Contains(stderr, w) {
				t.Errorf("%v: stderr lacks %q: %q", tc.args, w, stderr)
			}
		}
		if strings.Contains(stderr, "0 pending approval(s)") {
			t.Errorf("%v: a zero count instead of the hint: %q", tc.args, stderr)
		}
	}
}

func TestApprovalListFallsBackOnOlderDeployments(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		if r.URL.Path == "/api/v1/approvals" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"Not found"}`))
			return true
		}
		_, _ = w.Write([]byte(`{"approvals":[]}`))
		return true
	})
	t.Setenv("CLOUDMAIL_MAILBOX", "devops@example.com")
	if _, stderr, err := captureBoth(t, srv.URL, "approval", "list"); err != nil {
		t.Fatalf("err = %v\n%s", err, stderr)
	}
	got := hits()
	if got[len(got)-1].path != "/api/v1/mailboxes/devops@example.com/approvals" {
		t.Errorf("no fallback to the default mailbox: %v", got)
	}
}

func TestApprovalWaitExitCodes(t *testing.T) {
	cases := map[string]struct {
		status string
		exit   int
	}{
		"sent":             {"sent", fail.OK},
		"rejected":         {"rejected", fail.Denied},
		"failed":           {"failed", fail.Conflict},
		"sent_unconfirmed": {"sent_unconfirmed", fail.Conflict},
		"still pending":    {"pending", fail.Network},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
				sent := "[]"
				if tc.status == "sent" {
					sent = `[{"email_id":"e1","provider_message_id":"p1","scheduled":false,"delivery_status":"sent"}]`
				}
				_, _ = w.Write([]byte(`{"approval":` + approvalWith(tc.status, sent) + `}`))
				return true
			})
			stdout, _, err := captureBoth(t, srv.URL, "approval", "wait", "apr_0123456789abcdef0123", "--timeout", "1s", "--interval", "1s")
			code := fail.OK
			if fe := fail.AsError(err); fe != nil {
				code = fe.ExitCode()
			}
			if code != tc.exit {
				t.Fatalf("exit %d, want %d (err %v)", code, tc.exit, err)
			}
			if !strings.Contains(stdout, `"status": "`+tc.status+`"`) && !strings.Contains(stdout, `"status":"`+tc.status+`"`) {
				t.Errorf("stdout lacks the final approval: %s", stdout)
			}
		})
	}
}

func TestApprovalPolicyAndWhoamiShowSendOutcome(t *testing.T) {
	policies := `{"credential_may_auto_send":true,"policies":[` +
		`{"mailbox":"support@example.com","mode":"approve","skip_approval":[],"allowed_recipients":null,"your_sends":"held"},` +
		`{"mailbox":"bot@example.com","mode":"auto","skip_approval":["@partner.example"],"allowed_recipients":null,"your_sends":"sent"}]}`
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch r.URL.Path {
		case "/api/v1/send-policies":
			_, _ = w.Write([]byte(policies))
		case "/api/v1/me":
			_, _ = w.Write([]byte(`{"role":"member","mailboxes":["support@example.com"],"capabilities":null,"enforced":true}`))
		}
		return true
	})
	stdout, _, err := captureBoth(t, srv.URL, "approval", "policy")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout, `"your_sends": "held"`) {
		t.Errorf("policy output: %s", stdout)
	}
	stdout, _, err = captureBoth(t, srv.URL, "auth", "whoami")
	if err != nil {
		t.Fatal(err)
	}
	var id map[string]any
	if jerr := json.Unmarshal([]byte(stdout), &id); jerr != nil {
		t.Fatalf("whoami stdout: %s", stdout)
	}
	list, _ := id["send_policies"].([]any)
	if len(list) != 2 {
		t.Errorf("whoami lacks send_policies: %s", stdout)
	}
}

func TestStaleCLIWarning(t *testing.T) {
	if !behind("v0.2.0", "0.3.0") || !behind("v1.6.1", "2.0.0") || !behind("v1.4.0", "1.6.1") {
		t.Error("a minor or major release behind must warn")
	}
	if behind("v0.3.0", "0.3.0") || behind("v0.4.1", "0.3.0") || behind("v1.6.0", "1.6.1") {
		t.Error("the same, a newer or only a patch-older CLI must not warn")
	}
	if behind("dev", "0.3.0") || behind("881ff10", "0.3.0") || behind("v0.2.0", "") {
		t.Error("an unreadable version must never warn")
	}
	if behind("v0.0.0-20261204101500-abcdef123456", "1.6.1") {
		t.Error("an untagged build (Go pseudo-version) must never warn")
	}
	if !behind("v0.2.0-3-gabc-dirty", "0.3.0") {
		t.Error("a git describe suffix should be ignored")
	}
}

func TestStaleCLIWarningPrintsTheUpdateCommand(t *testing.T) {
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		w.Header().Set("X-Cloudmail-Cli-Version", "1.6.1")
		_, _ = w.Write([]byte(`{"role":"member","mailboxes":[],"capabilities":null,"enforced":true}`))
		return true
	})
	old := Version
	t.Cleanup(func() { Version = old })

	// What Execute does: run the command, then warn after its output.
	stderrOf := func(version string) string {
		Version = version
		t.Setenv("CLOUDMAIL_CONFIG_DIR", t.TempDir())
		t.Setenv("CLOUDMAIL_BASE_URL", srv.URL)
		t.Setenv("CLOUDMAIL_TOKEN", "ttk_test_secret")
		errR, errW, _ := os.Pipe()
		oldErr := os.Stderr
		os.Stderr = errW
		root, app := NewRootCommand()
		root.SetArgs([]string{"-o", "json", "auth", "whoami"})
		_, runErr := root.ExecuteC()
		app.warnIfStale()
		errW.Close()
		os.Stderr = oldErr
		b, _ := io.ReadAll(errR)
		if runErr != nil {
			t.Fatalf("whoami: %v\n%s", runErr, b)
		}
		return string(b)
	}
	if got := stderrOf("v1.4.2"); !strings.Contains(got, "older than the deployment") || !strings.Contains(got, updateHint(runtime.GOOS)) {
		t.Errorf("no update hint for a CLI two minor releases behind: %q", got)
	}
	if got := stderrOf("v1.6.0"); strings.Contains(got, "older than the deployment") {
		t.Errorf("a CLI only a patch behind was told to update: %q", got)
	}
}

func TestUpdateHintIsRunnableOnEachOS(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		if updateHint(goos) != UpdateCommand {
			t.Errorf("%s: %q", goos, updateHint(goos))
		}
	}
	// sh and a VAR=value prefix do not work in cmd.exe or PowerShell.
	if got := updateHint("windows"); strings.Contains(got, "| CLOUDMAIL_VERSION=") || !strings.Contains(got, ReleasesURL) {
		t.Errorf("windows: %q", got)
	}
}

func TestSendHelpMentionsHeldSendsAndYes(t *testing.T) {
	root, _ := NewRootCommand()
	for _, path := range [][]string{{"mail", "send"}, {"mail", "reply"}, {"mail", "forward"}} {
		c, _, err := root.Find(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"pending_approval", "approval_url", "approval wait", "--yes"} {
			if !strings.Contains(c.Long, want) {
				t.Errorf("%s help lacks %q", strings.Join(path, " "), want)
			}
		}
	}
	if !strings.Contains(agentGuide, "mail:send:auto does NOT skip approval") || !strings.Contains(agentGuide, "needs --yes") {
		t.Error("guide does not explain approve-mode holds or --yes")
	}
}
