package cmd

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

// ── schedule ───────────────────────────────────────────────────────

func newScheduleCommand(a *App) *cobra.Command {
	c := group("schedule", "Queue mail to go out later, and recall it", `
Messages waiting to be sent.

Every ordinary send passes through this queue for roughly thirty seconds so that it
can be undone, which means a message you just sent will briefly appear in
`+"`schedule list`"+` -- and can be stopped with `+"`schedule cancel`"+` during
that window. That is the recall mechanism; after it, mail is gone.`,
		"cloudmail schedule list",
		"cloudmail schedule create --to bob@example.com --subject Reminder --text 'Ping' --in 4h",
		"cloudmail schedule cancel <message-id>",
	)
	c.AddCommand(scheduleList(a), scheduleCreate(a), scheduleCancel(a), scheduleSendNow(a))
	return c
}

func scheduleList(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List messages waiting to be sent",
		Long: strings.TrimSpace(`
Show queued messages and when each leaves.

A message that appears here with a send time seconds away is one you just sent,
sitting in the undo window.`),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.ListScheduled(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      items,
				Columns:   scheduledColumns(),
				Summary:   fmt.Sprintf("%d queued", len(items)),
				Untrusted: []string{"subject", "recipient", "last_error"},
				Empty:     "nothing queued",
			})
		},
	}
}

func scheduleCreate(a *App) *cobra.Command {
	cf := &composeFlags{}
	var (
		at, in            string
		replyTo, mode     string
		supersedesDraftID string
	)
	c := &cobra.Command{
		Use:   "create (--at <time> | --in <duration>)",
		Short: "Queue a message for later",
		Long: strings.TrimSpace(`
Queue a message to be sent at a chosen time. Give exactly one of --at (absolute) or
--in (a delay from now). The maximum delay is ninety days.

With --reply-to and --threaded-mode the queued message becomes a scheduled reply or
forward of an existing message rather than a fresh one.`),
		Example: exampleBlock(
			"cloudmail schedule create --to bob@example.com --subject 'Reminder' \\",
			"    --text 'As discussed.' --in 4h",
			"",
			"cloudmail schedule create --to a@x.com --subject Monday --text 'Morning' \\",
			"    --at '2026-09-01 09:00'",
			"",
			"# A reply, queued",
			"cloudmail schedule create --reply-to <message-id> --threaded-mode reply \\",
			"    --to alice@example.com --subject 'Re: Report' --text 'Tomorrow.' --in 2h",
			"",
			"# A formatted message, written as Markdown",
			"cloudmail schedule create --to team@example.com --subject 'Weekly notes' \\",
			"    --markdown-file ./notes.md --at '2026-09-07 09:00'",
		),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			req, err := cf.build(mb)
			if err != nil {
				return err
			}

			opt := api.ScheduleOptions{
				ReplyToEmailID:    replyTo,
				ThreadedMode:      mode,
				SupersedesDraftID: supersedesDraftID,
			}
			switch {
			case at != "":
				when, err := parseWhen(at)
				if err != nil {
					return err
				}
				opt.SendAt = when
			case in != "":
				secs, err := parseDelaySeconds(in)
				if err != nil {
					return err
				}
				opt.DelaySeconds = secs
			}

			res, err := a.Client.Schedule(a.Ctx(c), mb, req, opt)
			if err != nil {
				return err
			}
			return a.emitSend(res, output.Result{}, nil)
		},
	}
	cf.register(c, true)
	f := c.Flags()
	f.StringVar(&at, "at", "", "absolute send time, e.g. 2026-09-01T09:00:00Z")
	f.StringVar(&in, "in", "", "delay from now, e.g. 4h or 2d (max 90d)")
	f.StringVar(&replyTo, "reply-to", "", "message this should reply to or forward")
	f.StringVar(&mode, "threaded-mode", "", "reply or forward (needs --reply-to)")
	f.StringVar(&supersedesDraftID, "from-draft", "",
		"draft to remove once this is queued")
	c.MarkFlagsMutuallyExclusive("at", "in")
	c.MarkFlagsOneRequired("at", "in")
	return c
}

func scheduleCancel(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "cancel <message-id>...",
		Short: "Stop a queued message from being sent",
		Long: strings.TrimSpace(`
Cancel a queued message. This is also how a message you just sent is recalled, within
the roughly thirty-second window before it leaves.

The cancellation itself cannot be undone.`),
		Args: cobra.MinimumNArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			for _, id := range args {
				if _, err := a.Client.CancelScheduled(a.Ctx(c), mb, id); err != nil {
					return err
				}
			}
			return a.emitMutation(output.Result{
				Data:    map[string]any{"status": "cancelled", "ids": args, "dry_run": a.DryRun()},
				Summary: fmt.Sprintf("%d message(s) cancelled", len(args)),
			})
		},
	}
}

func scheduleSendNow(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "send-now <message-id>",
		Short: "Send a queued message immediately",
		Long: strings.TrimSpace(`
Send a queued message straight away, skipping the remaining delay.

Once it has left it cannot be recalled, so this forfeits the undo window rather than
shortening it.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if err := a.Confirm(fmt.Sprintf(
				"send %s now, giving up the chance to recall it", args[0]), true); err != nil {
				return err
			}
			res, err := a.Client.SendScheduledNow(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
}

// ── rules ──────────────────────────────────────────────────────────

func newRuleCommand(a *App) *cobra.Command {
	c := group("rule", "Sort inbound mail automatically", `
Rules act on mail as it arrives: file it, label it, flag it, forward it or bin it
before you see it. They apply to new mail only, never retroactively. Try a rule on
stored mail first with `+"`rule preview`"+`.

A rule is When, If, Then --

  --when    received (the default), or reply_received: only replies to mail this
            mailbox sent. On mail this mailbox sent: sent, bounced (once per
            bounced recipient), opened (the first open) or followup_due; these
            rules can only notify (--then notify:<connection-id>)
  --if      conditions; --match all (the default) needs every one, any needs one
  --unless  conditions; if any of them matches, the rule is skipped
  --then    actions

Order matters. Rules run top to bottom, and an earlier rule can pre-empt a later one
by binning or filing the message. Change the order with `+"`rule reorder`"+`.

Conditions are written field:operator:value. Values ignore case.

  text fields     `+strings.Join(ruleTextFields(), " ")+`
  operators       `+strings.Join(api.TextRuleOperators, " ")+` domain_is
  yes/no fields   `+strings.Join(api.BooleanRuleFields, " ")+`
                  take is_true or is_false and no value: automated:is_true
  header          header[Name]:exists, or header[Name]:operator:value
  size            size:greater_than:10mb, size:less_than:500k
  auth            auth:equals:pass|fail|none, or not_equals

  matches is a whole-value wildcard (* and ?); body does not take it.
  domain_is is for from, to, cc, recipient and delivered_to; a leading dot
  (.example.com) also matches subdomains.
  always:is_true matches every message.
  Quote header conditions: [ and ] are glob characters in most shells.

Actions are written type[:value] --

  no value        archive mark_read star trash mark_spam mute_thread skip_auto_draft
  with a value    move_to_folder:<folder-id> apply_label:<label-id> set_priority:high|low
  forward:<address>          the address must be confirmed first; see `+"`cloudmail forward-address`"+`
  copy_to_mailbox:<address>  another mailbox on this deployment
  reply_with_template:<slug> answer the sender with a saved template (an
                             acknowledgement): new conversations only, once per
                             sender per rule per day, never to automated mail
  notify:<connection-id>     post to an integration, e.g. a Discord channel; see
                             `+"`cloudmail connection list`"+`
  create_ticket:<connection-id>
                             open a ticket (GitHub Issues) for a new conversation
                             and add each reply as a comment; received and
                             reply_received rules only. It never acts on
                             automated mail, list mail or mail from ticket
                             systems`,
		"# Archive a vendor's mail unless it is urgent",
		"cloudmail rule create --name 'Vendor mail' --if from_domain:equals:vendor.example \\",
		"    --unless subject:contains:urgent --then archive",
		"",
		"# Star every reply to mail this mailbox sent",
		"cloudmail rule create --name 'Replies' --when reply_received --if always:is_true \\",
		"    --then star --then set_priority:high",
		"",
		"# Tell a Slack channel when mail this mailbox sent bounces",
		"cloudmail rule create --name 'Bounces' --when bounced --if always:is_true \\",
		"    --then notify:con_0123456789abcdef01234567",
		"",
		"# Label bulk mail from unknown senders, after checking what it would catch",
		"cloudmail rule preview --if 'header[List-Unsubscribe]:exists' --unless sender_known:is_true \\",
		"    --then apply_label:<label-id>",
	)
	c.AddCommand(ruleList(a), ruleCreate(a), ruleUpdate(a), ruleDelete(a), ruleReorder(a),
		rulePreview(a), ruleTest(a), ruleRuns(a))
	return c
}

// ruleTextFields are the fields that take text operators: everything but the
// yes/no fields and the ones with their own syntax.
func ruleTextFields() []string {
	var out []string
	for _, f := range api.RuleFields {
		switch {
		case f == "header", f == "size", f == "auth":
		case containsStr(api.BooleanRuleFields, f):
		default:
			out = append(out, f)
		}
	}
	return out
}

func ruleList(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List inbound rules in the order they run",
		Long:  "Show the rules, top to bottom, in the order they are applied.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			rules, err := a.Client.ListRules(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    rules,
				Columns: ruleColumns(),
				Summary: fmt.Sprintf("%d rule(s), applied in this order", len(rules)),
				Empty:   "no rules yet",
			})
		},
	}
}

// ruleLogicFlags are the When/If/Then flags, shared by create, update and preview.
type ruleLogicFlags struct {
	matchType   string
	when        string
	ifSpecs     []string
	unlessSpecs []string
	thenSpecs   []string
}

func (lf *ruleLogicFlags) register(c *cobra.Command) {
	f := c.Flags()
	f.StringVar(&lf.when, "when", "", "received (default), reply_received, sent, bounced, opened or followup_due")
	f.StringVar(&lf.matchType, "match", "", "all (every condition) or any (at least one)")
	f.StringArrayVar(&lf.ifSpecs, "if", nil,
		"condition as field:operator:value (repeatable)")
	f.StringArrayVar(&lf.unlessSpecs, "unless", nil,
		"skip the rule when this condition matches (repeatable)")
	f.StringArrayVar(&lf.thenSpecs, "then", nil,
		"action as type[:value] (repeatable)")
}

func (lf *ruleLogicFlags) parse() (conds, unless []api.RuleCondition, acts []api.RuleAction, err error) {
	if conds, err = parseConditions(lf.ifSpecs); err != nil {
		return nil, nil, nil, err
	}
	if unless, err = parseConditions(lf.unlessSpecs); err != nil {
		return nil, nil, nil, err
	}
	for _, spec := range lf.thenSpecs {
		act, err := parseAction(spec)
		if err != nil {
			return nil, nil, nil, err
		}
		acts = append(acts, act)
	}
	return conds, unless, acts, nil
}

// ruleSpecFlags are the flags of rule create and update.
type ruleSpecFlags struct {
	ruleLogicFlags
	name        string
	enabled     bool
	disabled    bool
	clearUnless bool
}

func (rf *ruleSpecFlags) register(c *cobra.Command, update bool) {
	f := c.Flags()
	f.StringVar(&rf.name, "name", "", "a name for the rule")
	rf.ruleLogicFlags.register(c)
	if update {
		f.BoolVar(&rf.clearUnless, "clear-unless", false, "remove every unless condition")
		c.MarkFlagsMutuallyExclusive("unless", "clear-unless")
	}
	f.BoolVar(&rf.enabled, "enable", false, "enable the rule")
	f.BoolVar(&rf.disabled, "disable", false, "disable the rule without deleting it")
	f.SortFlags = false
	c.MarkFlagsMutuallyExclusive("enable", "disable")
}

func (rf *ruleSpecFlags) build(c *cobra.Command) (api.RuleInput, error) {
	in := api.RuleInput{Name: rf.name, MatchType: rf.matchType, Trigger: rf.when}
	conds, unless, acts, err := rf.parse()
	if err != nil {
		return in, err
	}
	in.Conditions, in.Actions = conds, acts
	switch {
	case rf.clearUnless:
		in.Unless = &[]api.RuleCondition{}
	case len(unless) > 0:
		in.Unless = &unless
	}
	if c.Flags().Changed("enable") {
		v := true
		in.Enabled = &v
	}
	if c.Flags().Changed("disable") {
		v := false
		in.Enabled = &v
	}
	return in, nil
}

func parseConditions(specs []string) ([]api.RuleCondition, error) {
	var out []api.RuleCondition
	for _, spec := range specs {
		cond, err := parseCondition(spec)
		if err != nil {
			return nil, err
		}
		out = append(out, cond)
	}
	return out, nil
}

// parseCondition reads field:operator[:value], or header[Name]:operator[:value].
//
// The value is everything after the operator's colon, not the third field of a
// split: a condition like subject:contains:Re: Q3 has a colon in its value, and
// splitting on every colon would silently truncate it. A header name cannot
// contain a colon, so the closing bracket ends it.
func parseCondition(spec string) (api.RuleCondition, error) {
	var cond api.RuleCondition
	var rest string
	trimmed := strings.TrimSpace(spec)
	if len(trimmed) >= 7 && strings.EqualFold(trimmed[:7], "header[") {
		end := strings.IndexByte(trimmed, ']')
		if end < 0 {
			return cond, fail.Usagef("cannot read condition %q: the header name has no closing ]", spec).
				WithRemediation("write it as header[X-Priority]:exists or header[X-Priority]:equals:1")
		}
		cond.Field = "header"
		cond.Name = strings.TrimSpace(trimmed[7:end])
		after := trimmed[end+1:]
		if !strings.HasPrefix(after, ":") {
			return cond, fail.Usagef("cannot read condition %q: no operator after the header name", spec).
				WithRemediation("write it as header[X-Priority]:exists or header[X-Priority]:equals:1")
		}
		rest = after[1:]
	} else {
		field, r, ok := strings.Cut(spec, ":")
		if !ok {
			return cond, fail.Usagef("cannot read condition %q", spec).
				WithRemediation("write it as field:operator:value, "+
					"e.g. subject:contains:invoice or automated:is_true (fields: %s)",
					strings.Join(api.RuleFields, ", "))
		}
		cond.Field = strings.TrimSpace(field)
		rest = r
		if cond.Field == "header" {
			return cond, fail.Usagef("condition %q names no header", spec).
				WithRemediation("write it as header[X-Priority]:exists or header[X-Priority]:equals:1, " +
					"quoted so the shell leaves the brackets alone")
		}
	}
	operator, value, hasValue := strings.Cut(rest, ":")
	cond.Operator = strings.TrimSpace(operator)
	if hasValue {
		cond.Value = value
	}
	if cond.Operator == "" {
		return cond, fail.Usagef("condition %q names no operator", spec).
			WithRemediation("operators: %s", strings.Join(api.RuleOperators, ", "))
	}
	return cond, nil
}

// parseAction reads type[:value].
func parseAction(spec string) (api.RuleAction, error) {
	t, value, _ := strings.Cut(spec, ":")
	act := api.RuleAction{Type: strings.TrimSpace(t), Value: value}
	if act.Type == "" {
		return act, fail.Usagef("cannot read action %q", spec).
			WithRemediation("write it as type[:value], "+
				"e.g. move_to_folder:archive (types: %s)",
				strings.Join(api.RuleActions, ", "))
	}
	return act, nil
}

func ruleCreate(a *App) *cobra.Command {
	rf := &ruleSpecFlags{}
	c := &cobra.Command{
		Use:   "create",
		Short: "Create an inbound rule",
		Long: strings.TrimSpace(`
Create a rule. It needs a name, at least one condition and one action, and applies
to mail arriving from now on -- existing messages are not reprocessed. To see what
it would catch first, run ` + "`cloudmail rule preview`" + ` with the same flags.

The condition and action syntax is in ` + "`cloudmail rule --help`" + `.`),
		Example: exampleBlock(
			"# File anything from a vendor, unless it is urgent",
			"cloudmail rule create --name 'Vendor mail' \\",
			"    --if from:domain_is:vendor.example --unless subject:contains:urgent \\",
			"    --then move_to_folder:archive",
			"",
			"# Label and flag invoices with an attachment",
			"cloudmail rule create --name Invoices --match all \\",
			"    --if subject:contains:invoice --if has_attachment:is_true \\",
			"    --then apply_label:<label-id> --then star",
			"",
			"# Forward replies to mail this mailbox sent (the address must be confirmed)",
			"cloudmail rule create --name 'Replies to boss' --when reply_received \\",
			"    --if always:is_true --then forward:boss@example.com",
			"",
			"# Bin mail that failed authentication",
			"cloudmail rule create --name 'Failed auth' --if auth:equals:fail --then trash",
		),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			in, err := rf.build(c)
			if err != nil {
				return err
			}
			if strings.TrimSpace(in.Name) == "" {
				return fail.Usagef("a rule needs a name").
					WithRemediation("add --name 'File receipts'")
			}
			rule, err := a.Client.CreateRule(a.Ctx(c), mb, in)
			if err != nil {
				return err
			}
			if !a.DryRun() {
				a.Out.Info("rules run in order; check the order with `cloudmail rule list`")
			}
			return a.emitMutation(output.Result{Data: rule, Columns: ruleColumns()})
		},
	}
	rf.register(c, false)
	return c
}

func ruleUpdate(a *App) *cobra.Command {
	rf := &ruleSpecFlags{}
	c := &cobra.Command{
		Use:   "update <rule-id>",
		Short: "Change a rule",
		Long: strings.TrimSpace(`
Change a rule.

Conditions, unless conditions and actions are each replaced wholesale when given:
passing one --if replaces every condition the rule had, and one --unless replaces
every unless condition. --clear-unless removes the unless conditions. To disable a
rule rather than change it, use --disable.`),
		Example: exampleBlock(
			"cloudmail rule update <rule-id> --unless from:equals:ceo@example.com",
			"cloudmail rule update <rule-id> --when reply_received",
			"cloudmail rule update <rule-id> --disable",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			in, err := rf.build(c)
			if err != nil {
				return err
			}
			rule, err := a.Client.UpdateRule(a.Ctx(c), mb, args[0], in)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: rule, Columns: ruleColumns()})
		},
	}
	rf.register(c, true)
	return c
}

func ruleDelete(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <rule-id>...",
		Short: "Delete a rule",
		Long: strings.TrimSpace(`
Delete a rule. To stop a rule acting without losing how it was written, prefer
` + "`cloudmail rule update <id> --disable`" + `.`),
		Args: cobra.MinimumNArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			for _, id := range args {
				if _, err := a.Client.DeleteRule(a.Ctx(c), mb, id); err != nil {
					return err
				}
			}
			return a.emitMutation(output.Result{
				Data:    map[string]any{"status": "deleted", "ids": args, "dry_run": a.DryRun()},
				Summary: fmt.Sprintf("%d rule(s) deleted", len(args)),
			})
		},
	}
}

func ruleReorder(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "reorder <rule-id>...",
		Short: "Set the order rules run in",
		Long: strings.TrimSpace(`
Set the order rules are applied in. List every rule id in the order you want.

Order is behaviour, not presentation: a rule that bins a message stops later rules
from seeing it at all.`),
		Example: exampleBlock(
			"cloudmail rule list --output json --select id",
			"cloudmail rule reorder <id-first> <id-second> <id-third>",
		),
		Args: cobra.MinimumNArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.ReorderRules(a.Ctx(c), mb, args)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
}

func rulePreview(a *App) *cobra.Command {
	lf := &ruleLogicFlags{}
	var limit int
	c := &cobra.Command{
		Use:   "preview",
		Short: "Try a rule on recent mail without saving it",
		Long: strings.TrimSpace(`
Run a rule over the newest stored messages and list the ones it would match, with
what it would do to each. Nothing is saved, changed or sent.

Takes the same --when, --if, --unless, --match and --then flags as
` + "`rule create`" + `; --then is optional. --limit sets how many recent messages
to scan: 50 by default, at most 200.`),
		Example: exampleBlock(
			"cloudmail rule preview --if automated:is_true --unless sender_known:is_true --then archive",
			"cloudmail rule preview --if 'header[X-Priority]:equals:1' --then star --limit 200",
		),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			conds, unless, acts, err := lf.parse()
			if err != nil {
				return err
			}
			p, err := a.Client.PreviewRule(a.Ctx(c), mb, api.RulePreviewInput{
				MatchType: lf.matchType, Trigger: lf.when,
				Conditions: conds, Unless: unless, Actions: acts, Limit: limit,
			})
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      p,
				Rows:      p.Matches,
				Columns:   rulePreviewColumns(),
				Summary:   fmt.Sprintf("%d of %d recent messages match", len(p.Matches), p.Scanned),
				Untrusted: []string{"subject", "sender"},
				Empty:     fmt.Sprintf("none of %d recent messages match", p.Scanned),
			})
		},
	}
	lf.register(c)
	c.Flags().IntVar(&limit, "limit", 0, "recent messages to scan (default 50, at most 200)")
	c.Flags().SortFlags = false
	return c
}

func ruleTest(a *App) *cobra.Command {
	var message string
	c := &cobra.Command{
		Use:   "test <rule-id>",
		Short: "Show why a rule does or does not match a message",
		Long: strings.TrimSpace(`
Check a saved rule against one stored message, condition by condition. Prints the
trigger, each condition and each unless condition with whether it matched, then
the result and what the rule would do. Nothing is changed.`),
		Example: exampleBlock(
			"cloudmail rule test <rule-id> --message <email-id>",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.TestRule(a.Ctx(c), mb, args[0], message)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    res,
				Rows:    ruleTestRows(res),
				Columns: ruleTestColumns(),
				Summary: ruleTestVerdict(res),
			})
		},
	}
	c.Flags().StringVar(&message, "message", "", "the message to test against (an email id)")
	_ = c.MarkFlagRequired("message")
	return c
}

func ruleRuns(a *App) *cobra.Command {
	var limit int
	c := &cobra.Command{
		Use:   "runs <rule-id>",
		Short: "List the messages a rule matched lately",
		Long: strings.TrimSpace(`
List the messages a rule acted on, newest first, with what it did to each.
--limit caps the list: 50 by default, at most 200.`),
		Example: exampleBlock(
			"cloudmail rule runs <rule-id> --limit 20",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			runs, err := a.Client.ListRuleRuns(a.Ctx(c), mb, args[0], limit)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      runs,
				Columns:   ruleRunColumns(),
				Summary:   fmt.Sprintf("%d run(s), newest first", len(runs)),
				Untrusted: []string{"subject", "sender"},
				Empty:     "this rule has not matched any message lately",
			})
		},
	}
	c.Flags().IntVar(&limit, "limit", 0, "most runs to list (default 50, at most 200)")
	return c
}

// ruleTestRow is one line of `rule test`: the trigger, a condition or an
// unless condition, and whether it matched.
type ruleTestRow struct {
	Part      string `json:"part"`
	Condition string `json:"condition"`
	Matched   bool   `json:"matched"`
}

func ruleTestRows(t *api.RuleTest) []ruleTestRow {
	// Older deployments do not say which trigger the rule has. A received rule
	// always passes its trigger, so only a reply rule can fail it.
	trigger := t.Trigger
	switch {
	case trigger != "":
	case !t.TriggerMatched:
		trigger = "reply_received"
	default:
		trigger = "trigger"
	}
	rows := []ruleTestRow{{Part: "when", Condition: trigger, Matched: t.TriggerMatched}}
	for _, c := range t.Conditions {
		rows = append(rows, ruleTestRow{Part: "if", Condition: conditionText(c.Condition), Matched: c.Matched})
	}
	for _, c := range t.Unless {
		rows = append(rows, ruleTestRow{Part: "unless", Condition: conditionText(c.Condition), Matched: c.Matched})
	}
	return rows
}

// ruleTestVerdict is the one-line result of `rule test`.
func ruleTestVerdict(t *api.RuleTest) string {
	if t.Matched {
		return "matches: the rule would " + outcomeText(t.Outcome)
	}
	if t.Outcome != nil && !t.Enabled {
		return "the rule is disabled; enabled, it would " + outcomeText(t.Outcome)
	}
	if !t.TriggerMatched {
		return "no match: the rule runs on replies to mail this mailbox sent, and this message is not one"
	}
	for _, u := range t.Unless {
		if u.Matched {
			return "no match: skipped because an unless condition matched (" + conditionText(u.Condition) + ")"
		}
	}
	switch t.MatchType {
	case "any":
		return "no match: none of the conditions is met"
	case "all":
		return "no match: not every condition is met"
	}
	return "no match: the conditions are not met"
}

func ruleTestColumns() []output.Column {
	return []output.Column{
		{Header: "part", Field: "part"},
		{Header: "condition", Field: "condition", Truncate: 60},
		{Header: "matched", Field: "matched", Value: func(r map[string]any) string {
			if truthy(r["matched"]) {
				return "yes"
			}
			return "no"
		}},
	}
}

func rulePreviewColumns() []output.Column {
	return []output.Column{
		{Header: "id", Field: "emailId", Truncate: 24},
		{Header: "date", Field: "date", Truncate: 20},
		{Header: "from", Field: "sender", Truncate: 30},
		{Header: "subject", Field: "subject", Truncate: 40},
		{Header: "would", Field: "outcome", Value: func(r map[string]any) string {
			return outcomeTextOf(r["outcome"])
		}, Truncate: 40},
	}
}

func ruleRunColumns() []output.Column {
	return []output.Column{
		{Header: "at", Field: "at", Truncate: 20},
		{Header: "id", Field: "emailId", Truncate: 24},
		{Header: "from", Field: "sender", Truncate: 30},
		{Header: "subject", Field: "subject", Truncate: 40},
		{Header: "did", Field: "actions", Value: func(r map[string]any) string {
			list, _ := r["actions"].([]any)
			parts := make([]string, 0, len(list))
			for _, v := range list {
				parts = append(parts, output.Stringify(v))
			}
			return strings.Join(parts, ", ")
		}, Truncate: 40},
	}
}

// conditionText writes a condition the way --if takes it.
func conditionText(c api.RuleCondition) string {
	field := c.Field
	if field == "header" {
		field = "header[" + c.Name + "]"
	}
	if c.Value == "" {
		return field + ":" + c.Operator
	}
	return field + ":" + c.Operator + ":" + c.Value
}

// outcomeText says what a rule would do, in words.
func outcomeText(o *api.RuleOutcome) string {
	if o == nil {
		return "do nothing"
	}
	var parts []string
	switch o.Folder {
	case "":
	case "trash":
		parts = append(parts, "move to trash")
	case "spam":
		parts = append(parts, "mark as spam")
	case "archive":
		parts = append(parts, "archive")
	default:
		parts = append(parts, "move to "+o.Folder)
	}
	for _, l := range o.LabelIDs {
		parts = append(parts, "label "+l)
	}
	if o.MarkRead {
		parts = append(parts, "mark read")
	}
	if o.Star {
		parts = append(parts, "star")
	}
	if o.Priority != "" {
		parts = append(parts, "set priority "+o.Priority)
	}
	if o.MuteThread {
		parts = append(parts, "mute the thread")
	}
	if o.SkipAutoDraft {
		parts = append(parts, "skip the auto draft")
	}
	for _, j := range o.Jobs {
		switch j.Type {
		case "forward":
			parts = append(parts, "forward to "+j.Target)
		case "notify":
			parts = append(parts, "notify "+j.Target)
		case "create_ticket":
			parts = append(parts, "open a ticket in "+j.Target)
		default:
			parts = append(parts, "copy to "+j.Target)
		}
	}
	if len(parts) == 0 {
		return "do nothing (no actions)"
	}
	return strings.Join(parts, ", ")
}

// outcomeTextOf reads an outcome from a decoded table row.
func outcomeTextOf(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	var o api.RuleOutcome
	if json.Unmarshal(raw, &o) != nil {
		return ""
	}
	return outcomeText(&o)
}

// ── forward addresses ──────────────────────────────────────────────

func newForwardAddressCommand(a *App) *cobra.Command {
	c := group("forward-address", "Addresses this mailbox may forward to", `
Addresses this mailbox may forward mail to. A rule's forward action sends only to
an address on this list that has confirmed.

Adding an address emails it a confirmation link, valid for 7 days. Forwarding to it
starts once someone follows that link from the address's own inbox; the mailbox's
people are told about each address added. A scoped API token needs the
forwarding:manage scope to add one.

To forward one message now, use `+"`cloudmail mail forward`"+`.`,
		"cloudmail forward-address list",
		"cloudmail forward-address add archive@example.org",
		"cloudmail rule create --name 'Copy invoices' --if subject:contains:invoice \\",
		"    --then forward:archive@example.org",
		"cloudmail forward-address remove archive@example.org",
	)
	list := &cobra.Command{
		Use:   "list",
		Short: "List forward addresses, confirmed or waiting",
		Long: strings.TrimSpace(`
List the addresses this mailbox may forward to. status is verified once the address
confirmed, pending while the link waits; a pending address gets no mail.`),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.ListForwardAddresses(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    items,
				Columns: forwardColumns(),
				Summary: fmt.Sprintf("%d forward address(es)", len(items)),
				Empty:   "no forward addresses",
			})
		},
	}

	add := &cobra.Command{
		Use:   "add <address>",
		Short: "Add a forward address; it must confirm from its own inbox",
		Long: strings.TrimSpace(`
Add an address this mailbox may forward to. The address is emailed a confirmation
link, valid for 7 days, and forwarding starts once that link is followed. Adding a
waiting address again sends a new link.

A scoped API token needs the forwarding:manage scope; without it the server answers
403 forwarding_scope_required.`),
		Example: exampleBlock("cloudmail forward-address add archive@example.org"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.AddForwardAddress(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			var summary string
			switch {
			case a.DryRun():
			case res.Status == "verified":
				summary = fmt.Sprintf("%s is already confirmed; forwarding to it works now", res.Address)
			case res.ConfirmationError != "":
				a.Out.Warn("the confirmation email could not be sent: %s", res.ConfirmationError)
				summary = fmt.Sprintf("%s is waiting, but no link reached it; run `cloudmail forward-address add %s` again to resend",
					res.Address, res.Address)
			default:
				summary = fmt.Sprintf("a confirmation link was emailed to %s; forwarding starts once it is confirmed",
					res.Address)
			}
			return a.emitMutation(output.Result{Data: res, Columns: forwardColumns(), Summary: summary})
		},
	}

	remove := &cobra.Command{
		Use:   "remove <address>",
		Short: "Remove a forward address",
		Long: strings.TrimSpace(`
Remove an address. Rules stop forwarding to it at once; adding it back needs a new
confirmation.`),
		Example: exampleBlock("cloudmail forward-address remove archive@example.org"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if _, err := a.Client.RemoveForwardAddress(a.Ctx(c), mb, args[0]); err != nil {
				return err
			}
			return a.emitMutation(output.Result{
				Data:    map[string]any{"status": "removed", "address": args[0]},
				Summary: fmt.Sprintf("%s removed", args[0]),
			})
		},
	}

	c.AddCommand(list, add, remove)
	return c
}

func forwardColumns() []output.Column {
	return []output.Column{
		{Header: "address", Field: "address", Truncate: 40},
		{Header: "status", Field: "status"},
		{Header: "requested", Field: "requestedAt", Truncate: 20},
		{Header: "expires", Field: "expiresAt", Truncate: 20},
		{Header: "confirmed", Field: "verifiedAt", Truncate: 20},
	}
}

// ── senders ────────────────────────────────────────────────────────

func newSenderCommand(a *App) *cobra.Command {
	c := group("sender", "Block or allow senders", `
Two lists of patterns. A blocked sender's mail is refused; an allowed sender's mail
skips spam filtering.

An explicit block wins over an allow, so listing the same pattern on both leaves it
blocked. A pattern can be a full address or a domain.`,
		"cloudmail sender list blocked",
		"cloudmail sender add blocked noise@example.com --reason 'newsletter spam'",
		"cloudmail sender add allowed partner.example",
	)

	list := &cobra.Command{
		Use:       "list <blocked|allowed>",
		Short:     "Show a sender list",
		Long:      "List the patterns on the blocked or allowed sender list.",
		Args:      cobra.ExactArgs(1),
		ValidArgs: []string{"blocked", "allowed"},
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.ListSenders(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      items,
				Columns:   senderColumns(),
				Summary:   fmt.Sprintf("%d %s pattern(s)", len(items), args[0]),
				Untrusted: []string{"pattern", "reason"},
				Empty:     fmt.Sprintf("nothing on the %s list", args[0]),
			})
		},
	}

	var reason string
	add := &cobra.Command{
		Use:   "add <blocked|allowed> <pattern>",
		Short: "Add a pattern to a sender list",
		Long: strings.TrimSpace(`
Add an address or a domain to the blocked or allowed list. At least three characters.

Applies to mail arriving from now on; messages already delivered are unaffected.`),
		Args:      cobra.ExactArgs(2),
		ValidArgs: []string{"blocked", "allowed"},
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.AddSender(a.Ctx(c), mb, args[0], args[1], reason)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res, Columns: senderColumns()})
		},
	}
	add.Flags().StringVar(&reason, "reason", "", "why, for whoever reads this later")

	remove := &cobra.Command{
		Use:       "remove <blocked|allowed> <entry-id>",
		Short:     "Remove an entry from a sender list",
		Long:      "Remove one entry. Ids come from `cloudmail sender list`.",
		Args:      cobra.ExactArgs(2),
		ValidArgs: []string{"blocked", "allowed"},
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.RemoveSender(a.Ctx(c), mb, args[0], args[1])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}

	c.AddCommand(list, add, remove)
	return c
}

// ── signatures ─────────────────────────────────────────────────────

func newSignatureCommand(a *App) *cobra.Command {
	c := group("signature", "Manage sending signatures", `
Stored HTML signatures for the mailbox. One can be the default.

Writing signatures needs the manageSettings capability.`,
		"cloudmail signature list",
		"cloudmail signature create Work --body-file ./sig.html --default",
	)

	list := &cobra.Command{
		Use:   "list",
		Short: "List signatures",
		Long:  "Show the mailbox's signatures and which is the default.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			sigs, err := a.Client.ListSignatures(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    sigs,
				Columns: signatureColumns(),
				Summary: fmt.Sprintf("%d signature(s)", len(sigs)),
				Empty:   "no signatures yet",
			})
		},
	}

	get := &cobra.Command{
		Use:   "default",
		Short: "Show the default signature",
		Long:  "Show the signature used when none is chosen explicitly.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			sig, err := a.Client.DefaultSignature(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: sig})
		},
	}

	var (
		bodyHTML, bodyFile string
		isDefault          bool
	)
	create := &cobra.Command{
		Use:   "create <name>",
		Short: "Create a signature",
		Long:  "Add a signature. The body is HTML, up to 50,000 characters.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body, err := readBody(bodyHTML, bodyFile)
			if err != nil {
				return err
			}
			sig, err := a.Client.CreateSignature(a.Ctx(c), mb, args[0], body, isDefault)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: sig, Columns: signatureColumns()})
		},
	}
	create.Flags().StringVar(&bodyHTML, "body-html", "", "the signature as HTML")
	create.Flags().StringVar(&bodyFile, "body-file", "", "read the HTML from a file, or - for stdin")
	create.Flags().BoolVar(&isDefault, "default", false, "make this the default signature")

	var (
		upName, upHTML, upFile string
		upDefault, upNotDflt   bool
	)
	update := &cobra.Command{
		Use:   "update <signature-id>",
		Short: "Change a signature",
		Long:  "Change a signature's name, body, or default status.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body, err := readBody(upHTML, upFile)
			if err != nil {
				return err
			}
			var dflt *bool
			if c.Flags().Changed("default") {
				dflt = &upDefault
			}
			if c.Flags().Changed("not-default") {
				v := false
				dflt = &v
			}
			sig, err := a.Client.UpdateSignature(a.Ctx(c), mb, args[0], upName, body, dflt)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: sig, Columns: signatureColumns()})
		},
	}
	update.Flags().StringVar(&upName, "name", "", "new name")
	update.Flags().StringVar(&upHTML, "body-html", "", "new HTML body")
	update.Flags().StringVar(&upFile, "body-file", "", "read the new HTML from a file")
	update.Flags().BoolVar(&upDefault, "default", false, "make this the default")
	update.Flags().BoolVar(&upNotDflt, "not-default", false, "stop this being the default")
	update.MarkFlagsMutuallyExclusive("default", "not-default")

	del := &cobra.Command{
		Use:   "delete <signature-id>",
		Short: "Delete a signature",
		Long:  "Remove a signature.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.DeleteSignature(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}

	c.AddCommand(list, get, create, update, del)
	return c
}

// ── templates ──────────────────────────────────────────────────────

func newTemplateCommand(a *App) *cobra.Command {
	c := group("template", "Reusable message bodies", `
Templates are shared across the whole deployment, not per mailbox. Each has a slug
that identifies it -- lowercase letters, digits and hyphens.

Sequences are built from templates, so changing a template changes what an in-flight
sequence sends, and deleting one breaks any sequence step that named it.`,
		"cloudmail template list",
		"cloudmail template create welcome --name Welcome --subject 'Hello' --body-file ./welcome.html",
	)

	list := &cobra.Command{
		Use:   "list",
		Short: "List templates",
		Long:  "Show every template in the deployment.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			items, err := a.Client.ListTemplates(a.Ctx(c))
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    items,
				Columns: templateColumns(),
				Summary: fmt.Sprintf("%d template(s)", len(items)),
				Empty:   "no templates yet",
			})
		},
	}

	get := &cobra.Command{
		Use:   "get <slug>",
		Short: "Show one template",
		Long:  "Show a template's subject and body.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			t, err := a.Client.GetTemplate(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: t})
		},
	}

	var name, subject, bodyHTML, bodyFile string
	create := &cobra.Command{
		Use:   "create <slug>",
		Short: "Create a template",
		Long: strings.TrimSpace(`
Create a template. The slug is its identifier and must be lowercase letters, digits
and hyphens -- it appears in sequence definitions, so pick something readable.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			body, err := readBody(bodyHTML, bodyFile)
			if err != nil {
				return err
			}
			t, err := a.Client.CreateTemplate(a.Ctx(c), api.Template{
				Slug: args[0], Name: name, Subject: subject, BodyHTML: body,
			})
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: t, Columns: templateColumns()})
		},
	}
	create.Flags().StringVar(&name, "name", "", "human-readable name")
	create.Flags().StringVar(&subject, "subject", "", "subject line")
	create.Flags().StringVar(&bodyHTML, "body-html", "", "body as HTML")
	create.Flags().StringVar(&bodyFile, "body-file", "", "read the body from a file, or - for stdin")

	var upName, upSubject, upHTML, upFile string
	update := &cobra.Command{
		Use:   "update <slug>",
		Short: "Change a template",
		Long: strings.TrimSpace(`
Change a template's name, subject or body.

Sequences already running will use the new content for steps they have not yet sent.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			body, err := readBody(upHTML, upFile)
			if err != nil {
				return err
			}
			t, err := a.Client.UpdateTemplate(a.Ctx(c), args[0], api.Template{
				Name: upName, Subject: upSubject, BodyHTML: body,
			})
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: t, Columns: templateColumns()})
		},
	}
	update.Flags().StringVar(&upName, "name", "", "new name")
	update.Flags().StringVar(&upSubject, "subject", "", "new subject")
	update.Flags().StringVar(&upHTML, "body-html", "", "new HTML body")
	update.Flags().StringVar(&upFile, "body-file", "", "read the new body from a file")

	del := &cobra.Command{
		Use:   "delete <slug>",
		Short: "Delete a template",
		Long: strings.TrimSpace(`
Delete a template.

Any sequence step naming this slug will stop working, so check
` + "`cloudmail sequence list`" + ` first.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			if err := a.Confirm(fmt.Sprintf(
				"delete template %s -- any sequence step using it will break", args[0]),
				true); err != nil {
				return err
			}
			res, err := a.Client.DeleteTemplate(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}

	c.AddCommand(list, get, create, update, del)
	return c
}

// ── sequences ──────────────────────────────────────────────────────

func newSequenceCommand(a *App) *cobra.Command {
	c := group("sequence", "Send a series of templates on a schedule", `
A sequence is an ordered set of templates, each sent after a delay measured in hours
from enrollment. Steps are dispatched by a cron tick every five minutes, so delays are
approximate to that resolution.

Steps are written as templateSlug:delayHours.

Enrollment checks your authority over the --from address at the time you enroll,
because the dispatcher sends the mail later with no caller attached.`,
		"cloudmail sequence create Onboarding --step welcome:0 --step tips:24 --step checkin:72",
		"cloudmail sequence enroll <sequence-id> --person bob@example.com --from hello@example.com",
	)

	list := &cobra.Command{
		Use:   "list",
		Short: "List sequences",
		Long:  "Show every sequence and its steps.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			items, err := a.Client.ListSequences(a.Ctx(c))
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:    items,
				Columns: sequenceColumns(),
				Summary: fmt.Sprintf("%d sequence(s)", len(items)),
				Empty:   "no sequences yet",
			})
		},
	}

	get := &cobra.Command{
		Use:   "get <sequence-id>",
		Short: "Show one sequence",
		Long:  "Show a sequence and its steps.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			s, err := a.Client.GetSequence(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: s})
		},
	}

	var steps []string
	create := &cobra.Command{
		Use:   "create <name>",
		Short: "Create a sequence",
		Long: strings.TrimSpace(`
Create a sequence from a list of steps.

Each --step is templateSlug:delayHours, where the delay is measured from enrollment
rather than from the previous step. A delay of 0 sends at enrollment; the maximum is
8760 hours, which is a year. Up to fifty steps.`),
		Example: exampleBlock(
			"cloudmail sequence create Onboarding \\",
			"    --step welcome:0 --step tips:24 --step checkin:168",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			parsed, err := parseSteps(steps)
			if err != nil {
				return err
			}
			s, err := a.Client.CreateSequence(a.Ctx(c), args[0], parsed)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: s, Columns: sequenceColumns()})
		},
	}
	create.Flags().StringArrayVar(&steps, "step", nil,
		"a step as templateSlug:delayHours (repeatable)")

	var upName string
	var upSteps []string
	update := &cobra.Command{
		Use:   "update <sequence-id>",
		Short: "Change a sequence",
		Long: strings.TrimSpace(`
Change a sequence's name or steps. Passing any --step replaces every step.

People already enrolled follow the amended steps for anything not yet sent.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			parsed, err := parseSteps(upSteps)
			if err != nil {
				return err
			}
			s, err := a.Client.UpdateSequence(a.Ctx(c), args[0], upName, parsed)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: s, Columns: sequenceColumns()})
		},
	}
	update.Flags().StringVar(&upName, "name", "", "new name")
	update.Flags().StringArrayVar(&upSteps, "step", nil,
		"replace the steps; templateSlug:delayHours (repeatable)")

	del := &cobra.Command{
		Use:   "delete <sequence-id>",
		Short: "Delete a sequence",
		Long: strings.TrimSpace(`
Delete a sequence. Anyone enrolled stops receiving the steps they had not yet been
sent.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			if err := a.Confirm(fmt.Sprintf(
				"delete sequence %s and stop the steps enrolled people have not yet received",
				args[0]), true); err != nil {
				return err
			}
			res, err := a.Client.DeleteSequence(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}

	c.AddCommand(list, get, create, update, del,
		sequenceEnroll(a), sequenceEnrollments(a), sequenceUnenroll(a))
	return c
}

// parseSteps reads templateSlug:delayHours.
func parseSteps(specs []string) ([]api.SequenceStep, error) {
	if len(specs) == 0 {
		return nil, nil
	}
	out := make([]api.SequenceStep, 0, len(specs))
	for i, spec := range specs {
		slug, delay, ok := strings.Cut(spec, ":")
		if !ok {
			return nil, fail.Usagef("cannot read step %q", spec).
				WithRemediation("write it as templateSlug:delayHours, e.g. welcome:0")
		}
		hours, err := strconv.Atoi(strings.TrimSpace(delay))
		if err != nil {
			return nil, fail.Usagef("step %q has a delay of %q, which is not a number of hours",
				slug, delay).
				WithRemediation("delays are whole hours, e.g. tips:24")
		}
		out = append(out, api.SequenceStep{
			// The order is the position on the command line, one-based, which is
			// what makes the flag order meaningful rather than incidental.
			Order:        i + 1,
			TemplateSlug: strings.TrimSpace(slug),
			DelayHours:   hours,
		})
	}
	return out, nil
}

func sequenceEnroll(a *App) *cobra.Command {
	var (
		person, personName, from string
		variables                []string
		skipSteps                []int
	)
	c := &cobra.Command{
		Use:   "enroll <sequence-id>",
		Short: "Enrol someone in a sequence",
		Long: strings.TrimSpace(`
Enrol a person, queueing the sequence's steps to be sent from --from over the coming
hours.

Your authority over --from is checked now, not later, because the cron dispatcher
sends the mail with no caller attached. A 403 here means you lack a send capability on
that address.

Enrolling the same person twice is a conflict, exit code 5.`),
		Example: exampleBlock(
			"cloudmail sequence enroll <sequence-id> \\",
			"    --person bob@example.com --person-name 'Bob' --from hello@example.com",
			"",
			"# With template variables",
			"cloudmail sequence enroll <sequence-id> --person bob@example.com \\",
			"    --from hello@example.com --var company=Acme --var plan=pro",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			vars, err := parseKeyValues(variables)
			if err != nil {
				return err
			}
			if from == "" {
				// Defaulting to the configured mailbox is the right guess: it is
				// the address the caller is already working in.
				from = a.Cfg.Mailbox
			}
			if from == "" {
				return fail.Usagef("no sending address given").
					WithRemediation("pass --from, or set a default mailbox with " +
						"`cloudmail config set mailbox you@example.com`")
			}
			res, err := a.Client.Enroll(a.Ctx(c), args[0], api.EnrollInput{
				PersonEmail: person,
				PersonName:  personName,
				FromAddress: from,
				Variables:   vars,
				SkipSteps:   skipSteps,
			})
			if err != nil {
				return err
			}
			return a.emitSend(res, output.Result{}, nil)
		},
	}
	f := c.Flags()
	f.StringVar(&person, "person", "", "the person's email address")
	f.StringVar(&personName, "person-name", "", "the person's display name")
	f.StringVar(&from, "from", "", "address to send from (default: the configured mailbox)")
	f.StringArrayVar(&variables, "var", nil, "template variable as name=value (repeatable)")
	f.IntSliceVar(&skipSteps, "skip-step", nil, "step numbers to skip")
	_ = c.MarkFlagRequired("person")
	return c
}

func sequenceEnrollments(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "enrollments <sequence-id>",
		Short: "List who is enrolled in a sequence",
		Long:  "Show everyone enrolled and how far through they are.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			data, err := a.Client.SequenceEnrollments(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: data, Empty: "nobody is enrolled"})
		},
	}
}

func sequenceUnenroll(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "unenroll <enrollment-id>",
		Short: "Remove someone from a sequence",
		Long: strings.TrimSpace(`
Remove someone from a sequence, cancelling the steps they had not yet received.

Enrollment ids come from ` + "`cloudmail sequence enrollments <sequence-id>`" + `.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			res, err := a.Client.Unenroll(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
}
