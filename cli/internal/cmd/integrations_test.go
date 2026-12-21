package cmd

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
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

// ── more adapters, options and Telegram pairing ───────────────────

const botToken = "123456789:AAbcdefghijklmnopqrstuvwxyz0123456789"

func TestNewAdapterTypesAreAccepted(t *testing.T) {
	t.Setenv("CRED", botToken)
	for _, typ := range []string{"slack", "telegram", "teams", "ntfy"} {
		run, hits := connectionServer(t)
		if e := run("adapter", "install", typ); e != nil {
			t.Errorf("install %s: %v", typ, e)
		}
		if e := run("connection", "create", typ, "--name", "x", "--mailbox", "s@x.com", "--secret-env", "CRED"); e != nil {
			t.Errorf("create %s: %v", typ, e)
		}
		h := hits()
		if len(h) != 2 || h[0].path != "/api/v1/adapters/"+typ+"/install" || h[1].body["adapter"] != typ {
			t.Errorf("%s: requests = %+v", typ, h)
		}
	}
	root, _ := NewRootCommand()
	for _, path := range []string{"adapter", "connection", "connection create"} {
		c, _, err := root.Find(strings.Fields(path))
		if err != nil {
			t.Fatal(err)
		}
		for _, typ := range api.AdapterTypes {
			if !strings.Contains(c.Long, typ+": ") || !strings.Contains(c.Long, api.AdapterCredentials[typ]) {
				t.Errorf("%s --help does not say what the %s credential is", path, typ)
			}
		}
	}
	if got := schemaEnums()["adapter_types"]; strings.Join(got, ",") != "discord,slack,telegram,teams,ntfy,github" {
		t.Errorf("schema adapter_types = %v", got)
	}
}

const telegramConnJSON = `{"id":"` + conID + `","adapter":"telegram","name":"On call","mailboxes":null,"status":"active","secretHint":"…6789","options":%s,"createdAt":"x","updatedAt":"x"}`

func telegramConn(options string) string { return strings.Replace(telegramConnJSON, "%s", options, 1) }

const twoChats = `[{"id":"111","name":"Ann","type":"private"},{"id":"-100222","name":"Ops","type":"group"}]`
const oneChat = `[{"id":"-100222","name":"Ops","type":"group"}]`

// pairServer answers pair requests: a list (no chatId) with chats, and a
// pair with the connection paired to that chat, or with refuse when set.
func pairServer(t *testing.T, chats string, refuse func(chatID string, w http.ResponseWriter) bool) (*httptest.Server, func() []hit) {
	t.Helper()
	var hits func() []hit
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		if !strings.HasSuffix(r.URL.Path, "/pair") {
			return false
		}
		// fakeDeployment has read the body already; it is the newest hit.
		h := hits()
		chatID, _ := h[len(h)-1].body["chatId"].(string)
		if refuse != nil && refuse(chatID, w) {
			return true
		}
		options := `{}`
		if chatID != "" {
			options = `{"chatId":"` + chatID + `","chatName":"Ops"}`
		}
		_, _ = w.Write([]byte(`{"chats":` + chats + `,"connection":` + telegramConn(options) + `}`))
		return true
	})
	return srv, hits
}

func TestConnectionPairWithoutChatOnlyLists(t *testing.T) {
	for _, chats := range []string{twoChats, oneChat} {
		srv, hits := pairServer(t, chats, nil)
		// No --yes and no terminal: even one chat is only listed.
		if e := run(t, srv, "connection", "pair", conID); e != nil {
			t.Fatalf("%s: %v", chats, e)
		}
		h := hits()
		if len(h) != 1 || h[0].method+" "+h[0].path != "POST /api/v1/connections/"+conID+"/pair" {
			t.Fatalf("requests = %+v", h)
		}
		if _, has := h[0].body["chatId"]; has {
			t.Errorf("listing sent a chatId: %v", h[0].body)
		}
		// Listing changes nothing, so it works read-only.
		if e := run(t, srv, "--read-only", "connection", "pair", conID); e != nil {
			t.Errorf("--read-only list: %v", e)
		}
	}
}

func TestConnectionPairListRendersTheChats(t *testing.T) {
	srv, _ := pairServer(t, twoChats, nil)
	out, errOut, e := runCapture(t, srv, "table", "connection", "pair", conID)
	if e != nil {
		t.Fatal(e)
	}
	for _, want := range []string{"111", "Ann", "-100222", "Ops", "group"} {
		if !strings.Contains(out, want) {
			t.Errorf("table lacks %q:\n%s", want, out)
		}
	}
	if !strings.Contains(errOut, "--chat <chat-id>") {
		t.Errorf("no hint to pass --chat: %q", errOut)
	}
}

func TestConnectionPairOneChatWithYesPairsIt(t *testing.T) {
	srv, hits := pairServer(t, oneChat, nil)
	if e := run(t, srv, "connection", "pair", conID, "--yes"); e != nil {
		t.Fatal(e)
	}
	h := hits()
	if len(h) != 2 || h[1].body["chatId"] != "-100222" {
		t.Fatalf("requests = %+v", h)
	}
	if _, has := h[0].body["chatId"]; has {
		t.Errorf("first request should only list: %v", h[0].body)
	}
}

func TestConnectionPairSeveralChatsNeedChat(t *testing.T) {
	srv, hits := pairServer(t, twoChats, nil)
	e := run(t, srv, "connection", "pair", conID, "--yes")
	if exitOf(e) != fail.Usage || e.Code != "CHAT_REQUIRED" {
		t.Fatalf("exit = %d, err = %v", exitOf(e), e)
	}
	if len(e.Details) != 2 || e.Details[1].Field != "-100222" || !strings.Contains(e.Remediation, "--chat") {
		t.Errorf("details = %+v, remediation = %q", e.Details, e.Remediation)
	}
	if h := hits(); len(h) != 1 {
		t.Errorf("paired anyway: %+v", h)
	}

	// --chat pairs the one named.
	srv, hits = pairServer(t, twoChats, nil)
	if e := run(t, srv, "connection", "pair", conID, "--chat", "111"); e != nil {
		t.Fatal(e)
	}
	if h := hits(); len(h) != 1 || h[0].body["chatId"] != "111" {
		t.Errorf("requests = %+v", h)
	}
}

func TestConnectionPairIsAMutation(t *testing.T) {
	srv, hits := pairServer(t, oneChat, nil)
	if e := run(t, srv, "--read-only", "connection", "pair", conID, "--chat", "111"); exitOf(e) != fail.WriteRefused {
		t.Errorf("--read-only pair: exit = %d", exitOf(e))
	}
	if e := run(t, srv, "--dry-run", "connection", "pair", conID, "--chat", "111"); exitOf(e) != fail.DryRun {
		t.Errorf("--dry-run pair: exit = %d", exitOf(e))
	}
	if e := run(t, srv, "connection", "pair", conID, "--chat", "not a chat"); exitOf(e) != fail.Usage {
		t.Errorf("bad chat id: exit = %d", exitOf(e))
	}
	if h := hits(); len(h) != 0 {
		t.Errorf("sent %+v", h)
	}
	root, _ := NewRootCommand()
	c, _, _ := root.Find([]string{"connection", "pair"})
	if !commandMutates(c) {
		t.Error("connection pair is not marked as a mutation")
	}
}

func TestConnectionPairChatNotFoundListsTheChats(t *testing.T) {
	srv, _ := pairServer(t, twoChats, func(chatID string, w http.ResponseWriter) bool {
		if chatID == "" {
			return false
		}
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"error":"That chat has not written to the bot lately. Send it a message, then try again.","code":"chat_not_found","chats":` + twoChats + `}`))
		return true
	})
	e := run(t, srv, "connection", "pair", conID, "--chat", "999")
	if exitOf(e) != fail.Invalid || e.Code != "CHAT_NOT_FOUND" || !strings.Contains(e.Message, "has not written to the bot") {
		t.Fatalf("exit = %d, err = %+v", exitOf(e), e)
	}
	if len(e.Details) != 2 || e.Details[0].Field != "111" || e.Details[0].Message != "Ann (private)" {
		t.Errorf("details = %+v", e.Details)
	}
	if !strings.Contains(e.Remediation, "cloudmail connection pair "+conID+" --chat") {
		t.Errorf("remediation = %q", e.Remediation)
	}
}

func TestConnectionPairWithNoChatsSaysWhatToDo(t *testing.T) {
	srv, hits := pairServer(t, `[]`, nil)
	out, errOut, e := runCapture(t, srv, "table", "connection", "pair", conID)
	if e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(out+errOut, noChatsYet) {
		t.Errorf("output lacks %q: stdout %q, stderr %q", noChatsYet, out, errOut)
	}
	// --yes asked for a pairing, which could not happen: not a success.
	e = run(t, srv, "connection", "pair", conID, "--yes")
	if exitOf(e) != fail.Conflict || e.Code != "NO_CHATS" || e.Remediation != noChatsYet {
		t.Errorf("--yes with no chats: exit = %d, err = %+v", exitOf(e), e)
	}
	if h := hits(); len(h) != 2 {
		t.Errorf("requests = %+v", h)
	}
}

func TestConnectionPairServerRefusals(t *testing.T) {
	for _, tc := range []struct {
		status    int
		body      string
		exit      int
		code, fix string
	}{
		{422, `{"error":"Discord connections are not paired","code":"not_pairable"}`, fail.Invalid, "NOT_PAIRABLE", "only Telegram"},
		{502, `{"error":"Telegram refused the bot token.","code":"pair_failed"}`, fail.Server, "PAIR_FAILED", "connection update " + conID + " --secret -"},
	} {
		srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
			return true
		})
		e := run(t, srv, "connection", "pair", conID)
		if exitOf(e) != tc.exit || e.Code != tc.code || !strings.Contains(e.Remediation, tc.fix) {
			t.Errorf("%s: exit = %d, err = %+v", tc.code, exitOf(e), e)
		}
		if tc.code == "PAIR_FAILED" && e.Retryable {
			t.Error("pair_failed is marked retryable")
		}
	}
}

func TestConnectionCreateWithChatSetsOptions(t *testing.T) {
	t.Setenv("BOT", botToken)
	t.Setenv("HOOK", discordURL)
	run, hits := connectionServer(t)
	if e := run("connection", "create", "telegram", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "BOT",
		"--chat", "-100222"); e != nil {
		t.Fatal(e)
	}
	opts, _ := hits()[0].body["options"].(map[string]any)
	if opts["chatId"] != "-100222" || len(opts) != 1 {
		t.Errorf("options = %v", hits()[0].body["options"])
	}
	// Without --chat, no options are sent.
	run, hits = connectionServer(t)
	if e := run("connection", "create", "telegram", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "BOT"); e != nil {
		t.Fatal(e)
	}
	if _, has := hits()[0].body["options"]; has {
		t.Errorf("options sent without --chat: %v", hits()[0].body)
	}
	for _, args := range [][]string{
		{"discord", "--secret-env", "HOOK", "--chat", "-100222"}, // only Telegram has a chat
		{"telegram", "--secret-env", "BOT", "--chat", "ops chat"},
	} {
		run, hits := connectionServer(t)
		if e := run(append([]string{"connection", "create", args[0], "--name", "x", "--mailbox", "s@x.com"}, args[1:]...)...); exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d", args, exitOf(e))
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
	}
}

func TestConnectionCreateTelegramPointsAtPair(t *testing.T) {
	t.Setenv("BOT", botToken)
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		_, _ = w.Write([]byte(telegramConn(`{}`)))
		return true
	})
	_, errOut, e := runCapture(t, srv, "json", "connection", "create", "telegram", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "BOT")
	if e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(errOut, "cloudmail connection pair "+conID) || strings.Contains(errOut, "connection test") {
		t.Errorf("next step = %q", errOut)
	}
}

func TestConnectionTestUnpairedHintsAtPair(t *testing.T) {
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"No chat is paired yet. Message the bot, then pair the chat.","code":"not_paired"}`))
		return true
	})
	e := run(t, srv, "connection", "test", conID)
	if exitOf(e) != fail.Conflict || e.Code != "NOT_PAIRED" || !strings.Contains(e.Message, "No chat is paired yet") {
		t.Fatalf("exit = %d, err = %+v", exitOf(e), e)
	}
	if !strings.Contains(e.Remediation, "cloudmail connection pair "+conID) {
		t.Errorf("remediation = %q", e.Remediation)
	}
}

func TestConnectionShowAndListRenderTheChat(t *testing.T) {
	for _, tc := range []struct {
		row  map[string]any
		want string
	}{
		{map[string]any{"adapter": "telegram", "options": map[string]any{"chatId": "-100222", "chatName": "Ops"}}, "Ops (-100222)"},
		{map[string]any{"adapter": "telegram", "options": map[string]any{"chatId": "@news_channel"}}, "@news_channel"},
		{map[string]any{"adapter": "telegram", "options": map[string]any{}}, "not paired"},
		{map[string]any{"adapter": "telegram", "options": map[string]any{"chatId": "1", "chatName": "a\x1b[31mb"}}, "a[31mb (1)"},
		{map[string]any{"adapter": "discord", "options": map[string]any{}}, ""},
		{map[string]any{"adapter": "github", "options": map[string]any{"repo": "acme/support"}}, "acme/support"},
	} {
		if got := connectionTarget(tc.row); got != tc.want {
			t.Errorf("connectionTarget(%v) = %q, want %q", tc.row, got, tc.want)
		}
	}

	paired := telegramConn(`{"chatId":"-100222","chatName":"Ops"}`)
	unpaired := strings.Replace(telegramConn(`{}`), conID, "con_ffffffffffffffffffffffff", 1)
	ntfy := `{"id":"con_eeeeeeeeeeeeeeeeeeeeeeee","adapter":"ntfy","name":"Phone","mailboxes":null,"status":"active","secretHint":"ntfy.example.com/…abcd","options":{},"createdAt":"x","updatedAt":"x"}`
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch r.URL.Path {
		case "/api/v1/connections":
			_, _ = w.Write([]byte(`[` + paired + `,` + unpaired + `,` + ntfy + `]`))
		case "/api/v1/connections/" + conID:
			_, _ = w.Write([]byte(paired))
		default:
			_, _ = w.Write([]byte(unpaired))
		}
		return true
	})
	// Plain: a table would shrink columns to fit 100 runes.
	out, _, e := runCapture(t, srv, "plain", "connection", "list")
	if e != nil {
		t.Fatal(e)
	}
	for _, want := range []string{"Ops (-100222)", "not paired", "ntfy.example.com/…abcd"} {
		if !strings.Contains(out, want) {
			t.Errorf("list lacks %q:\n%s", want, out)
		}
	}
	out, _, e = runCapture(t, srv, "table", "connection", "show", conID)
	if e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(out, "Ops (-100222)") {
		t.Errorf("show lacks the chat:\n%s", out)
	}
	_, errOut, e := runCapture(t, srv, "table", "connection", "show", "con_ffffffffffffffffffffffff")
	if e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(errOut, "not paired") || !strings.Contains(errOut, "cloudmail connection pair con_ffffffffffffffffffffffff") {
		t.Errorf("show of an unpaired connection: stderr %q", errOut)
	}
}

// runCapture runs the CLI in the given format, without --quiet, and returns
// stdout, stderr and the classified error.
func runCapture(t *testing.T, srv *httptest.Server, format string, args ...string) (string, string, *fail.Error) {
	t.Helper()
	t.Setenv("CLOUDMAIL_CONFIG_DIR", t.TempDir())
	t.Setenv("CLOUDMAIL_BASE_URL", srv.URL)
	t.Setenv("CLOUDMAIL_TOKEN", "ttk_test_secret")
	t.Setenv("CLOUDMAIL_RETRIES", "0")

	capture := func(target **os.File) func() string {
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		old := *target
		*target = w
		done := make(chan string)
		go func() {
			var b bytes.Buffer
			_, _ = io.Copy(&b, r)
			done <- b.String()
		}()
		return func() string {
			_ = w.Close()
			*target = old
			return <-done
		}
	}
	stopOut := capture(&os.Stdout)
	stopErr := capture(&os.Stderr)

	root, _ := NewRootCommand()
	root.SetArgs(append([]string{"--output", format, "--color", "never"}, args...))
	_, runErr := root.ExecuteC()

	out, errOut := stopOut(), stopErr()
	if runErr == nil {
		return out, errOut, nil
	}
	return out, errOut, classifyTopLevel(runErr)
}

// ── ticket connections (GitHub Issues) ─────────────────────────────

const githubToken = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz"

func TestGitHubConnectionSendsTheRepository(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", githubToken)
	run, hits := connectionServer(t)
	if e := run("connection", "create", "github", "--name", "Support", "--repo", "acme/support",
		"--mailbox", "help@x.com", "--secret-env", "GITHUB_TOKEN"); e != nil {
		t.Fatal(e)
	}
	h := hits()
	if len(h) != 1 || h[0].method != "POST" || h[0].path != "/api/v1/connections" {
		t.Fatalf("requests = %+v", h)
	}
	opts, _ := h[0].body["options"].(map[string]any)
	if h[0].body["adapter"] != "github" || h[0].body["secret"] != githubToken || opts["repo"] != "acme/support" || len(opts) != 1 {
		t.Errorf("body = %v", h[0].body)
	}

	// Another repository on update; only it is sent.
	run, hits = connectionServer(t)
	if e := run("connection", "update", conID, "--repo", "acme/helpdesk"); e != nil {
		t.Fatal(e)
	}
	h = hits()
	if len(h) != 1 || h[0].method != "PATCH" || len(h[0].body) != 1 {
		t.Fatalf("requests = %+v", h)
	}
	if opts, _ := h[0].body["options"].(map[string]any); opts["repo"] != "acme/helpdesk" {
		t.Errorf("update body = %v", h[0].body)
	}
}

func TestGitHubConnectionRefusesBadOptionsBeforeSending(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", githubToken)
	t.Setenv("DISCORD_HOOK", discordURL)
	for _, args := range [][]string{
		{"github", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "GITHUB_TOKEN"},                        // no repository
		{"github", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "GITHUB_TOKEN", "--repo", "acme"},      // not owner/name
		{"github", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "GITHUB_TOKEN", "--repo", "a/b/c"},     // not owner/name
		{"discord", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "DISCORD_HOOK", "--repo", "acme/sup"}, // not a GitHub connection
		{"discord", "--name", "x", "--mailbox", "s@x.com", "--secret-env", "DISCORD_HOOK", "--team", "t"},        // not a team connection
	} {
		run, hits := connectionServer(t)
		if e := run(append([]string{"connection", "create"}, args...)...); exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want usage (%v)", args, exitOf(e), e)
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
	}
}

func TestCreateTicketActionNeedsAConnectionID(t *testing.T) {
	cond := []api.RuleCondition{{Field: "always", Operator: "is_true"}}
	for _, when := range []string{"", "received", "reply_received"} {
		good := api.RuleInput{Name: "Tickets", Trigger: when, Conditions: cond, Actions: []api.RuleAction{{Type: "create_ticket", Value: conID}}}
		if err := good.Validate(true); err != nil {
			t.Errorf("%q: create_ticket:%s refused: %v", when, conID, err)
		}
	}
	for _, v := range []string{"", "con_123", "acme/support", "con_0123456789ABCDEF01234567"} {
		in := api.RuleInput{Conditions: cond, Actions: []api.RuleAction{{Type: "create_ticket", Value: v}}}
		if err := in.Validate(true); err == nil {
			t.Errorf("create_ticket:%q accepted", v)
		}
	}
	// Rules on mail this mailbox sent can only notify.
	for _, when := range []string{"sent", "bounced", "opened", "followup_due"} {
		in := api.RuleInput{Name: "x", Trigger: when, Conditions: cond, Actions: []api.RuleAction{{Type: "create_ticket", Value: conID}}}
		if err := in.Validate(true); err == nil || !strings.Contains(err.Error(), "can only notify") {
			t.Errorf("%s rule with create_ticket: want a can-only-notify error, got %v", when, err)
		}
	}
	act, err := parseAction("create_ticket:" + conID)
	if err != nil || act.Type != "create_ticket" || act.Value != conID {
		t.Errorf("parseAction = %+v, %v", act, err)
	}
}

func TestTicketCommandsReachTheirRoutes(t *testing.T) {
	const ticket = `{"id":"tkt_0123456789abcdef0123","state":"linked","remoteKey":"#12","url":"https://github.com/acme/support/issues/12","subject":"Help","mailbox":"help@x.com","deliveredTo":"help@x.com","lastError":null,"comments":{"sent":2,"pending":1,"failed":0},"createdAt":"x","updatedAt":"x"}`
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		if strings.HasSuffix(r.URL.Path, "/tickets") {
			_, _ = w.Write([]byte(`[` + ticket + `]`))
		} else {
			_, _ = w.Write([]byte(ticket))
		}
		return true
	})
	out, _, e := runCapture(t, srv, "plain", "connection", "tickets", conID, "--limit", "5")
	if e != nil {
		t.Fatal(e)
	}
	for _, want := range []string{"tkt_0123456789abcdef0123", "linked", "#12", "2 +1 waiting"} {
		if !strings.Contains(out, want) {
			t.Errorf("tickets output lacks %q:\n%s", want, out)
		}
	}
	if e := run(t, srv, "connection", "retry-ticket", conID, "tkt_0123456789abcdef0123"); e != nil {
		t.Fatal(e)
	}
	var got []string
	for _, h := range hits() {
		line := h.method + " " + h.path
		if h.query != "" {
			line += "?" + h.query
		}
		got = append(got, line)
	}
	want := []string{
		"GET /api/v1/connections/" + conID + "/tickets?limit=5",
		"POST /api/v1/connections/" + conID + "/tickets/tkt_0123456789abcdef0123/retry",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("requests = %q, want %q", got, want)
	}
	if e := run(t, srv, "connection", "tickets", conID, "--limit", "500"); exitOf(e) != fail.Usage {
		t.Errorf("--limit 500: exit = %d", exitOf(e))
	}
}

func TestTicketReadsAreNotMutations(t *testing.T) {
	root, _ := NewRootCommand()
	for path, mutates := range map[string]bool{"connection tickets": false, "connection retry-ticket": true} {
		c, _, err := root.Find(strings.Fields(path))
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if got := commandMutates(c); got != mutates {
			t.Errorf("%s: mutates = %v, want %v", path, got, mutates)
		}
	}
}

func TestHelpDoesNotNamePreviewAdapters(t *testing.T) {
	root, _ := NewRootCommand()
	for _, path := range []string{"adapter", "connection", "connection create", "rule"} {
		c, _, err := root.Find(strings.Fields(path))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.ToLower(c.Long+c.Example+c.Flags().FlagUsages()), "linear") {
			t.Errorf("%s --help names a preview adapter", path)
		}
	}
	// --team is only for preview adapters: hidden from help, still accepted.
	create, _, _ := root.Find([]string{"connection", "create"})
	if f := create.Flags().Lookup("team"); f == nil || !f.Hidden {
		t.Error("connection create --team should exist and be hidden")
	}
	if strings.Contains(create.Flags().FlagUsages(), "--team") {
		t.Error("connection create --help shows --team")
	}
	if !api.IsTicketAdapter("github") || !api.IsTicketAdapter("linear") || api.IsTicketAdapter("discord") {
		t.Error("IsTicketAdapter is wrong")
	}
}
