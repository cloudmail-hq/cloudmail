package cmd

import (
	"net/http"
	"strings"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

func TestParseConditionHeaderSyntax(t *testing.T) {
	for _, tc := range []struct {
		spec string
		want api.RuleCondition
	}{
		{"header[X-Priority]:equals:1", api.RuleCondition{Field: "header", Name: "X-Priority", Operator: "equals", Value: "1"}},
		{"header[List-Unsubscribe]:exists", api.RuleCondition{Field: "header", Name: "List-Unsubscribe", Operator: "exists"}},
		{"Header[X-Mailer]:contains:Foo: Bar", api.RuleCondition{Field: "header", Name: "X-Mailer", Operator: "contains", Value: "Foo: Bar"}},
		{" header[ X-Spam ]:starts_with:yes", api.RuleCondition{Field: "header", Name: "X-Spam", Operator: "starts_with", Value: "yes"}},
		{"subject:contains:Re: Q3", api.RuleCondition{Field: "subject", Operator: "contains", Value: "Re: Q3"}},
	} {
		got, err := parseCondition(tc.spec)
		if err != nil {
			t.Errorf("%q: %v", tc.spec, err)
			continue
		}
		if got != tc.want {
			t.Errorf("%q = %+v, want %+v", tc.spec, got, tc.want)
		}
	}

	for _, spec := range []string{
		"header[X-Priority:equals:1", // no closing bracket
		"header[X-Priority]exists",   // no colon after the name
		"header:exists",              // no name at all
		"header[X-Priority]:",        // no operator
		"subject",                    // no operator
	} {
		if _, err := parseCondition(spec); err == nil {
			t.Errorf("%q parsed; want an error", spec)
		}
	}
}

func TestParseConditionBooleanFieldsTakeNoValue(t *testing.T) {
	got, err := parseCondition("automated:is_true")
	if err != nil {
		t.Fatal(err)
	}
	if got != (api.RuleCondition{Field: "automated", Operator: "is_true"}) {
		t.Fatalf("got %+v", got)
	}
	in := api.RuleInput{Conditions: []api.RuleCondition{got}, Actions: []api.RuleAction{{Type: "archive"}}}
	if err := in.Validate(true); err != nil {
		t.Fatalf("automated:is_true refused: %v", err)
	}
}

func TestConditionValidationMirrorsTheServer(t *testing.T) {
	ok := []string{
		"automated:is_true",
		"sender_known:is_false",
		"always:is_true",
		"size:greater_than:10mb",
		"size:less_than:500k",
		"size:greater_than:2048",
		"auth:equals:fail",
		"auth:not_equals:PASS",
		"header[X-Priority]:exists",
		"header[X-Priority]:equals:1",
		"from:domain_is:.example.com",
		"from_domain:equals:example.com",
		"subject:matches:Invoice *",
		"subject:is_true", // "is present" on a text field: the server keeps accepting it
		"attachment_type:equals:pdf",
	}
	for _, spec := range ok {
		c, err := parseCondition(spec)
		if err != nil {
			t.Errorf("%q: %v", spec, err)
			continue
		}
		if err := api.ValidateConditions("condition", []api.RuleCondition{c}); err != nil {
			t.Errorf("%q refused: %v", spec, err)
		}
	}

	bad := []string{
		"automated:equals:yes",        // boolean field, text operator
		"automated:is_true:yes",       // stray value
		"header[X-Priority]:exists:1", // stray value
		"size:contains:10mb",
		"size:greater_than:big",
		"auth:equals:maybe",
		"auth:contains:pass",
		"subject:exists", // exists is for headers
		"from_name:domain_is:example.com",
		"body:matches:*invoice*",
		"subject:greater_than:5",
		"subject:contains:", // no value
		"nonsense:contains:x",
		"subject:resembles:x",
		"header[Bad:Name]:exists",
	}
	for _, spec := range bad {
		c, err := parseCondition(spec)
		if err != nil {
			continue // refused at parse time is fine too
		}
		if err := api.ValidateConditions("condition", []api.RuleCondition{c}); err == nil {
			t.Errorf("%q accepted; want it refused", spec)
		}
	}
}

func TestRuleValidationCoversTriggerUnlessAndActions(t *testing.T) {
	cond := []api.RuleCondition{{Field: "always", Operator: "is_true"}}
	tooMany := make([]api.RuleCondition, api.MaxRuleUnless+1)
	for i := range tooMany {
		tooMany[i] = api.RuleCondition{Field: "subject", Operator: "contains", Value: "x"}
	}
	for name, in := range map[string]api.RuleInput{
		"unknown trigger":      {Trigger: "sent", Conditions: cond, Actions: []api.RuleAction{{Type: "star"}}},
		"bad unless":           {Conditions: cond, Unless: &[]api.RuleCondition{{Field: "spam", Operator: "equals", Value: "x"}}, Actions: []api.RuleAction{{Type: "star"}}},
		"too many unless":      {Conditions: cond, Unless: &tooMany, Actions: []api.RuleAction{{Type: "star"}}},
		"forward no address":   {Conditions: cond, Actions: []api.RuleAction{{Type: "forward", Value: "boss"}}},
		"copy no address":      {Conditions: cond, Actions: []api.RuleAction{{Type: "copy_to_mailbox"}}},
		"priority not a level": {Conditions: cond, Actions: []api.RuleAction{{Type: "set_priority", Value: "urgent"}}},
		"unknown action":       {Conditions: cond, Actions: []api.RuleAction{{Type: "explode"}}},
	} {
		if err := in.Validate(true); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	good := api.RuleInput{
		Trigger:    "reply_received",
		Conditions: cond,
		Unless:     &[]api.RuleCondition{{Field: "header", Name: "X-Auto", Operator: "exists"}},
		Actions: []api.RuleAction{{Type: "forward", Value: "boss@example.com"},
			{Type: "copy_to_mailbox", Value: "team@example.com"}, {Type: "mute_thread"}, {Type: "mark_spam"}},
	}
	if err := good.Validate(true); err != nil {
		t.Errorf("good rule refused: %v", err)
	}
}

func TestRuleCreateSendsTriggerAndUnless(t *testing.T) {
	srv, hits := fakeDeployment(t, nil)
	e := run(t, srv, "--mailbox", "s@x.com", "rule", "create", "--name", "Replies",
		"--when", "reply_received", "--if", "always:is_true",
		"--unless", "header[X-Auto]:exists", "--unless", "from:equals:ceo@x.com",
		"--then", "forward:boss@example.com")
	if e != nil {
		t.Fatalf("create: %v", e)
	}
	h := hits()
	if len(h) != 1 || h[0].method != "POST" || h[0].path != "/api/v1/mailboxes/s@x.com/rules" {
		t.Fatalf("requests = %+v", h)
	}
	b := h[0].body
	if b["trigger"] != "reply_received" {
		t.Errorf("trigger = %v", b["trigger"])
	}
	unless, _ := b["unless"].([]any)
	if len(unless) != 2 {
		t.Fatalf("unless = %v", b["unless"])
	}
	first, _ := unless[0].(map[string]any)
	if first["field"] != "header" || first["name"] != "X-Auto" || first["operator"] != "exists" {
		t.Errorf("unless[0] = %v", first)
	}
	if _, has := first["value"]; has {
		t.Errorf("exists sent a value: %v", first)
	}
	cond := b["conditions"].([]any)[0].(map[string]any)
	if cond["field"] != "always" || cond["operator"] != "is_true" {
		t.Errorf("condition = %v", cond)
	}
}

func TestRuleCreateRefusesBadConditionsBeforeSending(t *testing.T) {
	for _, args := range [][]string{
		{"--if", "automated:equals:yes", "--then", "star"},
		{"--if", "header:exists", "--then", "star"},
		{"--if", "subject:contains:x", "--then", "forward:not-an-address"},
		{"--if", "subject:contains:x", "--when", "sometimes", "--then", "star"},
		{"--if", "subject:contains:x", "--unless", "size:greater_than:huge", "--then", "star"},
	} {
		srv, hits := fakeDeployment(t, nil)
		e := run(t, srv, append([]string{"--mailbox", "s@x.com", "rule", "create", "--name", "x"}, args...)...)
		if exitOf(e) != fail.Usage {
			t.Errorf("%v: exit = %d, want usage (%v)", args, exitOf(e), e)
		}
		if h := hits(); len(h) != 0 {
			t.Errorf("%v: sent %+v", args, h)
		}
	}
}

func TestRuleUpdateUnlessIsKeptClearedOrReplaced(t *testing.T) {
	for _, tc := range []struct {
		args      []string
		wantKey   bool
		wantCount int
	}{
		{[]string{"--disable"}, false, 0},
		{[]string{"--clear-unless"}, true, 0},
		{[]string{"--unless", "spam:is_true"}, true, 1},
	} {
		srv, hits := fakeDeployment(t, nil)
		if e := run(t, srv, append([]string{"--mailbox", "s@x.com", "rule", "update", "r1"}, tc.args...)...); e != nil {
			t.Fatalf("%v: %v", tc.args, e)
		}
		h := hits()
		if len(h) != 1 || h[0].method != "PUT" {
			t.Fatalf("%v: requests = %+v", tc.args, h)
		}
		v, has := h[0].body["unless"]
		if has != tc.wantKey {
			t.Errorf("%v: unless present = %v, want %v", tc.args, has, tc.wantKey)
			continue
		}
		if has {
			if list, _ := v.([]any); len(list) != tc.wantCount {
				t.Errorf("%v: unless = %v", tc.args, v)
			}
		}
	}
}

func TestRuleReadsReachTheirRoutes(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch {
		case strings.HasSuffix(r.URL.Path, "/preview"):
			_, _ = w.Write([]byte(`{"scanned":50,"matches":[{"emailId":"e1","subject":"Hi","sender":"a@x.com","date":null,"outcome":{"folder":"archive","labelIds":[],"jobs":[]}}]}`))
		case strings.HasSuffix(r.URL.Path, "/test"):
			_, _ = w.Write([]byte(`{"rule_id":"r1","email_id":"e1","matched":false,"enabled":true,"triggerMatched":true,"conditions":[{"condition":{"field":"always","operator":"is_true"},"matched":true}],"unless":[{"condition":{"field":"header","name":"X-Auto","operator":"exists"},"matched":true}],"outcome":null}`))
		default:
			_, _ = w.Write([]byte(`[]`))
		}
		return true
	})
	// preview and test are POSTs that change nothing: --dry-run must not hold them.
	if e := run(t, srv, "--mailbox", "s@x.com", "--dry-run", "rule", "preview",
		"--if", "automated:is_true", "--unless", "sender_known:is_true", "--then", "archive", "--limit", "120"); e != nil {
		t.Fatalf("preview: %v", e)
	}
	if e := run(t, srv, "--mailbox", "s@x.com", "rule", "test", "r1", "--message", "e1"); e != nil {
		t.Fatalf("test: %v", e)
	}
	if e := run(t, srv, "--mailbox", "s@x.com", "rule", "runs", "r1", "--limit", "5"); e != nil {
		t.Fatalf("runs: %v", e)
	}
	h := hits()
	if len(h) != 3 {
		t.Fatalf("requests = %+v", h)
	}
	if h[0].method+" "+h[0].path != "POST /api/v1/mailboxes/s@x.com/rules/preview" ||
		h[0].body["limit"] != float64(120) || len(h[0].body["unless"].([]any)) != 1 {
		t.Errorf("preview request = %+v", h[0])
	}
	if h[1].method+" "+h[1].path != "POST /api/v1/mailboxes/s@x.com/rules/r1/test" || h[1].body["email_id"] != "e1" {
		t.Errorf("test request = %+v", h[1])
	}
	if h[2].method+" "+h[2].path != "GET /api/v1/mailboxes/s@x.com/rules/r1/runs" || h[2].query != "limit=5" {
		t.Errorf("runs request = %+v", h[2])
	}
}

func TestRuleTestNeedsAMessage(t *testing.T) {
	srv, hits := fakeDeployment(t, nil)
	if e := run(t, srv, "--mailbox", "s@x.com", "rule", "test", "r1"); exitOf(e) != fail.Usage {
		t.Errorf("exit = %d, want usage", exitOf(e))
	}
	if h := hits(); len(h) != 0 {
		t.Errorf("sent %+v", h)
	}
}

func TestRuleTestVerdict(t *testing.T) {
	unlessHit := []api.RuleConditionResult{{Condition: api.RuleCondition{Field: "header", Name: "X-Auto", Operator: "exists"}, Matched: true}}
	outcome := &api.RuleOutcome{Folder: "archive", Star: true, Jobs: []api.RuleJob{{Type: "forward", Target: "b@x.com"}}}
	for _, tc := range []struct {
		t    api.RuleTest
		want string
	}{
		{api.RuleTest{Matched: true, Enabled: true, TriggerMatched: true, Outcome: outcome}, "would archive, star, forward to b@x.com"},
		{api.RuleTest{Enabled: false, TriggerMatched: true, Outcome: outcome}, "disabled"},
		{api.RuleTest{Enabled: true, TriggerMatched: false}, "replies to mail this mailbox sent"},
		{api.RuleTest{Enabled: true, TriggerMatched: true, Unless: unlessHit}, "header[X-Auto]:exists"},
		{api.RuleTest{Enabled: true, TriggerMatched: true}, "conditions are not met"},
	} {
		if got := ruleTestVerdict(&tc.t); !strings.Contains(got, tc.want) {
			t.Errorf("verdict %q does not contain %q", got, tc.want)
		}
	}
}

func TestForwardCommandsReachTheirRoutes(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		switch r.Method {
		case "POST":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"address":"a+b@example.org","status":"pending"}`))
		case "DELETE":
			w.WriteHeader(http.StatusNoContent)
		default:
			_, _ = w.Write([]byte(`[]`))
		}
		return true
	})
	for _, args := range [][]string{
		{"forward-address", "list"},
		{"forward-address", "add", "a+b@example.org"},
		{"forward-address", "remove", "a+b@example.org"},
	} {
		if e := run(t, srv, append([]string{"--mailbox", "s@x.com"}, args...)...); e != nil {
			t.Fatalf("%v: %v", args, e)
		}
	}
	h := hits()
	want := []string{
		"GET /api/v1/mailboxes/s@x.com/forward-addresses",
		"POST /api/v1/mailboxes/s@x.com/forward-addresses",
		"DELETE /api/v1/mailboxes/s@x.com/forward-addresses/a+b@example.org",
	}
	if len(h) != len(want) {
		t.Fatalf("requests = %+v", h)
	}
	for i, w := range want {
		if got := h[i].method + " " + h[i].path; got != w {
			t.Errorf("request %d = %s, want %s", i, got, w)
		}
	}
	if h[1].body["address"] != "a+b@example.org" {
		t.Errorf("add body = %v", h[1].body)
	}
}

func TestForwardAddWithoutTheScopeSaysWhichScope(t *testing.T) {
	srv, _ := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"Adding a forward address with an API token needs the forwarding:manage scope.","code":"forwarding_scope_required"}`))
		return true
	})
	e := run(t, srv, "--mailbox", "s@x.com", "forward-address", "add", "a@example.org")
	if exitOf(e) != fail.Denied || e.Code != "FORWARDING_SCOPE_REQUIRED" {
		t.Fatalf("exit = %d code = %v", exitOf(e), e)
	}
	if !strings.Contains(e.Remediation, "forwarding:manage") {
		t.Errorf("remediation %q does not name the scope", e.Remediation)
	}
}

func TestForwardStillMeansMailForward(t *testing.T) {
	srv, hits := fakeDeployment(t, nil)
	e := run(t, srv, "forward", "019a2b3c4d5e")
	if exitOf(e) != fail.Usage {
		t.Fatalf("exit = %d, want usage (%v)", exitOf(e), e)
	}
	if !strings.Contains(e.Remediation, "cloudmail mail forward") {
		t.Errorf("remediation %q does not name mail forward", e.Remediation)
	}
	if h := hits(); len(h) != 0 {
		t.Errorf("sent %+v", h)
	}
}

func TestRuleTestRowsUseTheRulesTrigger(t *testing.T) {
	for _, tc := range []struct {
		t    api.RuleTest
		want string
	}{
		{api.RuleTest{Trigger: "reply_received", TriggerMatched: true}, "reply_received"},
		{api.RuleTest{Trigger: "received", TriggerMatched: true}, "received"},
		{api.RuleTest{TriggerMatched: false}, "reply_received"}, // older deployment
		{api.RuleTest{TriggerMatched: true}, "trigger"},         // older deployment
	} {
		if got := ruleTestRows(&tc.t)[0].Condition; got != tc.want {
			t.Errorf("%+v: when = %q, want %q", tc.t, got, tc.want)
		}
	}
	if got := ruleTestVerdict(&api.RuleTest{Enabled: true, TriggerMatched: true, MatchType: "any"}); !strings.Contains(got, "none of the conditions") {
		t.Errorf("any verdict = %q", got)
	}
	if got := outcomeText(&api.RuleOutcome{SkipAutoDraft: true}); got != "skip the auto draft" {
		t.Errorf("skipAutoDraft outcome = %q", got)
	}
}

func TestRuleReadsAreNotMutations(t *testing.T) {
	root, _ := NewRootCommand()
	for path, mutates := range map[string]bool{
		"rule preview": false, "rule test": false, "rule runs": false,
		"forward-address list": false, "forward-address add": true, "forward-address remove": true,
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

func TestEventRuleTriggersOnlyNotify(t *testing.T) {
	notify := api.RuleInput{Name: "Bounces", Trigger: "bounced",
		Conditions: []api.RuleCondition{{Field: "always", Operator: "is_true"}},
		Actions:    []api.RuleAction{{Type: "notify", Value: "con_0123456789abcdef01234567"}}}
	if err := notify.Validate(true); err != nil {
		t.Fatalf("a bounced rule that notifies should pass: %v", err)
	}
	for _, when := range []string{"sent", "bounced", "opened", "followup_due"} {
		in := api.RuleInput{Name: "x", Trigger: when,
			Conditions: []api.RuleCondition{{Field: "always", Operator: "is_true"}},
			Actions:    []api.RuleAction{{Type: "archive"}}}
		if err := in.Validate(true); err == nil || !strings.Contains(err.Error(), "can only notify") {
			t.Fatalf("%s rule with archive: want a can-only-notify error, got %v", when, err)
		}
	}
	bad := api.RuleInput{Trigger: "delivered"}
	if err := bad.Validate(false); err == nil {
		t.Fatal("an unknown trigger should fail")
	}
}

func TestEventRulePreviewRefusedLocally(t *testing.T) {
	srv, hits := fakeDeployment(t, func(r *http.Request, w http.ResponseWriter) bool {
		_, _ = w.Write([]byte(`{"scanned":0,"matches":[]}`))
		return true
	})
	e := run(t, srv, "--mailbox", "s@x.com", "rule", "preview", "--when", "sent",
		"--if", "always:is_true", "--then", "archive")
	if e == nil || !strings.Contains(e.Error(), "can only notify") {
		t.Fatalf("want a local can-only-notify error, got %v", e)
	}
	if h := hits(); len(h) != 0 {
		t.Fatalf("the preview should not reach the server: %+v", h)
	}
}
