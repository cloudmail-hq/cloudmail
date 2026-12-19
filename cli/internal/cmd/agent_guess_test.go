package cmd

import (
	"net/http"
	"strings"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

// These cases come from commands AI agents typed against real deployments
// (CLI usage audit, 2026-12-19). Each one used to cost a round trip, or
// suggested the wrong command.

func TestGuessedCommandsGetTheRightSuggestion(t *testing.T) {
	srv, _ := fakeDeployment(t, nil)
	cases := []struct {
		args []string
		want string
	}{
		{[]string{"whoami"}, "cloudmail auth whoami"},
		{[]string{"profiles"}, "cloudmail config profiles"},
		{[]string{"send"}, "cloudmail mail send"},
		{[]string{"mail", "folders"}, "cloudmail folder list"},
		{[]string{"config", "list"}, "cloudmail config show"},
		{[]string{"auth", "profiles"}, "cloudmail config profiles"},
		{[]string{"sending", "status"}, "cloudmail sending health"},
		// `edit` is fewer letters from `get` than `show` is; it used to win.
		{[]string{"approval", "fetch", "apr_1"}, "cloudmail approval show"},
		{[]string{"approval", "view", "apr_1"}, "cloudmail approval show"},
		{[]string{"draft", "remove", "d1"}, "cloudmail draft delete"},
		{[]string{"update"}, "install.sh"},
		{[]string{"upgrade"}, "cloudmail updates"},
	}
	for _, tc := range cases {
		e := run(t, srv, tc.args...)
		if exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want %d", tc.args, exitOf(e), fail.Usage)
			continue
		}
		if !strings.Contains(e.Remediation, tc.want) {
			t.Errorf("%v: remediation %q does not mention %q", tc.args, e.Remediation, tc.want)
		}
	}
}

func TestApprovalGetAndAttachmentDownloadAreAliases(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		_, _ = w.Write([]byte(`{"approval":` + approvalJSON + `}`))
		return true
	})
	if e := run(t, srv, "--mailbox", "s@x.com", "approval", "get", "apr_1"); e != nil {
		t.Fatalf("approval get: %v", e)
	}
	got := hits()
	if len(got) != 1 || got[0].method != "GET" || !strings.HasSuffix(got[0].path, "/approvals/apr_1") {
		t.Errorf("approval get requests = %+v", got)
	}

	root, _ := NewRootCommand()
	c, _, err := root.Find([]string{"attachment", "download"})
	if err != nil || c.Name() != "get" {
		t.Errorf("attachment download resolves to %v, %v; want attachment get", c, err)
	}
}

func TestUnknownFlagNamesTheLikelyOne(t *testing.T) {
	srv, hits := fakeDeployment(t, nil)
	cases := []struct {
		args []string
		want []string
	}{
		// send and reply take --text/--html; draft takes --body.
		{[]string{"--mailbox", "s@x.com", "mail", "reply", "m1", "--body", "hi"}, []string{"--text", "--body-file"}},
		{[]string{"--mailbox", "s@x.com", "draft", "create", "--text", "hi"}, []string{"--body"}},
		// revise reads its body from a file only.
		{[]string{"--mailbox", "s@x.com", "approval", "revise", "apr_1", "--html-file", "x.html"}, []string{"--body-file"}},
		// A plain misspelling still finds its flag.
		{[]string{"--mailbox", "s@x.com", "mail", "list", "--folde", "inbox"}, []string{"--folder"}},
	}
	for _, tc := range cases {
		e := run(t, srv, tc.args...)
		if exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want %d", tc.args, exitOf(e), fail.Usage)
			continue
		}
		for _, w := range tc.want {
			if !strings.Contains(e.Remediation, w) {
				t.Errorf("%v: remediation %q does not mention %s", tc.args, e.Remediation, w)
			}
		}
	}
	if len(hits()) != 0 {
		t.Errorf("a flag error sent requests: %+v", hits())
	}
}

const storedDraft = `{"id":"d1","folder_id":"draft","subject":"Re: Plan","sender":"s@x.com",` +
	`"recipient":"bob@x.com","cc":"carol@x.com","body":"<p>old</p>",` +
	`"in_reply_to":"<orig@x.com>","thread_id":"t9"}`

func draftServer(t *testing.T, getStatus int) (string, func() []hit) {
	t.Helper()
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		if r.Method == "GET" {
			if getStatus != http.StatusOK {
				w.WriteHeader(getStatus)
				_, _ = w.Write([]byte(`{"error":"Email not found"}`))
				return true
			}
			_, _ = w.Write([]byte(storedDraft))
			return true
		}
		_, _ = w.Write([]byte(`{"id":"d1","status":"draft"}`))
		return true
	})
	return srv.URL, hits
}

func savedDraft(t *testing.T, hits []hit) map[string]any {
	t.Helper()
	for _, h := range hits {
		if h.method == "POST" {
			return h.body
		}
	}
	t.Fatalf("no save request in %+v", hits)
	return nil
}

func TestDraftUpdateKeepsWhatWasNotGiven(t *testing.T) {
	url, hits := draftServer(t, http.StatusOK)
	if e := runURL(t, url, "--mailbox", "s@x.com", "draft", "update", "d1", "--body", "new text"); e != nil {
		t.Fatalf("draft update: %v", e)
	}
	body := savedDraft(t, hits())
	want := map[string]any{
		"draft_id": "d1", "to": "bob@x.com", "cc": "carol@x.com", "subject": "Re: Plan",
		"body": "new text", "in_reply_to": "<orig@x.com>", "thread_id": "t9",
	}
	for k, v := range want {
		if body[k] != v {
			t.Errorf("%s = %v, want %v", k, body[k], v)
		}
	}
}

func TestDraftUpdateExplicitFieldsWin(t *testing.T) {
	url, hits := draftServer(t, http.StatusOK)
	if e := runURL(t, url, "--mailbox", "s@x.com", "draft", "update", "d1", "--subject", "New", "--cc", ""); e != nil {
		t.Fatalf("draft update: %v", e)
	}
	body := savedDraft(t, hits())
	if body["subject"] != "New" || body["body"] != "<p>old</p>" || body["to"] != "bob@x.com" {
		t.Errorf("save body = %v", body)
	}
	// A field passed empty on purpose is cleared, not carried over.
	if _, ok := body["cc"]; ok {
		t.Errorf("cc = %v, want it cleared", body["cc"])
	}
}

func TestDraftUpdateOfUnknownIDStillSaves(t *testing.T) {
	url, hits := draftServer(t, http.StatusNotFound)
	if e := runURL(t, url, "--mailbox", "s@x.com", "draft", "update", "d1", "--to", "a@x.com", "--body", "b"); e != nil {
		t.Fatalf("draft update: %v", e)
	}
	body := savedDraft(t, hits())
	if body["to"] != "a@x.com" || body["subject"] != nil {
		t.Errorf("save body = %v", body)
	}
}

// runURL is run() for a deployment known only by its address.
func runURL(t *testing.T, url string, args ...string) *fail.Error {
	t.Helper()
	t.Setenv("CLOUDMAIL_CONFIG_DIR", t.TempDir())
	t.Setenv("CLOUDMAIL_BASE_URL", url)
	t.Setenv("CLOUDMAIL_TOKEN", "ttk_test_secret")
	t.Setenv("CLOUDMAIL_RETRIES", "0")
	root, _ := NewRootCommand()
	root.SetArgs(append([]string{"--quiet", "--output", "json"}, args...))
	_, err := root.ExecuteC()
	if err == nil {
		return nil
	}
	return classifyTopLevel(err)
}
