package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

// ── adapters ───────────────────────────────────────────────────────

func newAdapterCommand(a *App) *cobra.Command {
	c := group("adapter", "Integrations this deployment offers", `
An adapter is a kind of destination a rule can use: one a rule notifies, such as
Discord, or one it opens tickets in, such as GitHub Issues. An administrator
installs it once; then anyone who manages webhooks can connect a
destination with `+"`cloudmail connection create`"+`.

The adapters, and the credential each connection needs:
`+adapterCredentialHelp()+`

Installing costs nothing until a connection uses it. With an API token, installing
and removing need an administrator's token with webhooks:manage or admin.`,
		"cloudmail adapter list",
		"cloudmail adapter install discord",
		"cloudmail adapter install telegram",
		"cloudmail adapter install github",
	)

	list := &cobra.Command{
		Use:   "list",
		Short: "List adapters and whether each is installed",
		Long:  "List the integrations this deployment offers, whether each is installed, and what its credential is.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			items, err := a.Client.ListAdapters(a.Ctx(c))
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "type", Field: "type"},
					{Header: "kind", Field: "kind"},
					{Header: "label", Field: "label", Truncate: 20},
					{Header: "installed", Field: "installed", Value: yesNo("installed")},
					{Header: "description", Field: "description", Truncate: 60},
				},
				Summary: fmt.Sprintf("%d adapter(s)", len(items)),
				Empty:   "this deployment offers no adapters",
			})
		},
	}

	install := &cobra.Command{
		Use:     "install <type>",
		Short:   "Install an adapter (administrators)",
		Long:    "Install an adapter so connections can be made with it. Types come from `cloudmail adapter list`: " + strings.Join(api.AdapterTypes, ", ") + ".",
		Example: exampleBlock("cloudmail adapter install discord", "cloudmail adapter install ntfy"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			res, err := a.Client.InstallAdapter(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			summary := ""
			if !a.DryRun() {
				summary = fmt.Sprintf("installed; connect a destination with `cloudmail connection create %s ...`", args[0])
				if api.IsTicketAdapter(args[0]) {
					summary = fmt.Sprintf("installed; connect a repository with `cloudmail connection create %s --repo owner/name ...`", args[0])
					if args[0] != "github" {
						summary = fmt.Sprintf("installed; connect it with `cloudmail connection create %s ...`", args[0])
					}
				}
			}
			return a.emitMutation(output.Result{Data: res, Summary: summary})
		},
	}

	remove := &cobra.Command{
		Use:   "remove <type>",
		Short: "Remove an adapter and every connection made with it (administrators)",
		Long: strings.TrimSpace(`
Remove an adapter. Every connection made with it is deleted too, and rules that
use those connections stop notifying or opening tickets. Asks first; pass --yes to skip.`),
		Example: exampleBlock("cloudmail adapter remove discord --yes"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			if err := a.Confirm(fmt.Sprintf("remove adapter %s and delete every connection made with it", args[0]), false); err != nil {
				return err
			}
			removed, err := a.Client.RemoveAdapter(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{
				Data:    map[string]any{"adapter": args[0], "removed": removed},
				Summary: fmt.Sprintf("removed %s and %d connection(s)", args[0], len(removed)),
			})
		},
	}

	c.AddCommand(list, install, remove)
	return c
}

// ── connections ────────────────────────────────────────────────────

func newConnectionCommand(a *App) *cobra.Command {
	c := group("connection", "Destinations rules can use, such as a Discord channel or a GitHub repository", `
A connection is one destination made with an adapter: for Discord, one channel. A
rule posts to it with the action notify:<connection-id>.

A ticket connection, such as GitHub Issues, opens one ticket per conversation
and adds each reply as a comment. A rule uses it with the action
create_ticket:<connection-id>, on received mail or replies. GitHub Issues needs
the repository too: --repo owner/name.

Each connection names the mailboxes whose rules may use it, or --all-mailboxes
(administrators). Its credential is read from stdin, a file or an environment
variable, never from a flag value; it is stored encrypted and never shown again.
The credential each adapter takes:
`+adapterCredentialHelp()+`

A Telegram connection sends nothing until a chat is paired: send any message to
the bot (or add it to the group), then run `+"`connection pair`"+`.

A connection pauses when its destination keeps failing or its owner loses access.
Replacing the credential with `+"`connection update --secret`"+` lifts a pause;
an administrator can take one over with `+"`connection adopt`"+`.`,
		"cloudmail adapter list",
		"cloudmail connection create discord --name 'Sales alerts' --mailbox sales@example.com --secret-env DISCORD_WEBHOOK",
		"cloudmail connection create telegram --name 'On call' --mailbox ops@example.com --secret-env TELEGRAM_BOT_TOKEN",
		"cloudmail connection pair <connection-id>",
		"cloudmail rule create --name 'Big deals' --if subject:contains:contract --then notify:<connection-id>",
		"cloudmail connection test <connection-id>",
		"cloudmail connection create github --name Support --repo acme/support --mailbox help@example.com --secret-env GITHUB_TOKEN",
		"cloudmail rule create --name Tickets --if always:is_true --then create_ticket:<connection-id>",
		"cloudmail connection tickets <connection-id>",
	)
	c.AddCommand(connectionList(a), connectionCreate(a), connectionShow(a), connectionUpdate(a),
		connectionDelete(a), connectionTest(a), connectionPair(a), connectionDeliveries(a),
		connectionRetry(a), connectionTickets(a), connectionRetryTicket(a), connectionAdopt(a))
	return c
}

func connectionColumns() []output.Column {
	return []output.Column{
		{Header: "id", Field: "id", Truncate: 28},
		{Header: "adapter", Field: "adapter"},
		{Header: "name", Field: "name", Truncate: 24},
		{Header: "mailboxes", Field: "mailboxes", Value: func(r map[string]any) string {
			return listOrAll(r["mailboxes"], "all mailboxes")
		}, Truncate: 36},
		{Header: "status", Field: "status"},
		{Header: "paused_reason", Field: "pausedReason", Truncate: 30},
		{Header: "target", Field: "options", Value: connectionTarget, Truncate: 32},
		{Header: "secret", Field: "secretHint", Truncate: 28},
	}
}

// connectionUntrusted are the connection fields set outside this deployment: a
// Telegram chat's name is whatever its maker called it.
var connectionUntrusted = []string{"options"}

// connectionTarget is where a connection points beyond its credential: the
// paired chat of a Telegram connection, as "name (id)" or "not paired"; a
// GitHub connection's repository; a team id. Empty for other adapters.
func connectionTarget(r map[string]any) string {
	opts, _ := r["options"].(map[string]any)
	switch r["adapter"] {
	case "telegram":
		id, _ := opts["chatId"].(string)
		name, _ := opts["chatName"].(string)
		return chatText(id, name)
	case "github":
		repo, _ := opts["repo"].(string)
		return repo
	}
	team, _ := opts["teamId"].(string)
	return team
}

// chatText is a paired chat as "name (id)", or "not paired".
func chatText(id, name string) string {
	switch {
	case id == "":
		return "not paired"
	case strings.TrimSpace(name) == "":
		return id
	}
	return fmt.Sprintf("%s (%s)", api.TelegramChat{Name: name}.DisplayName(), id)
}

// adapterCredentialHelp is one line per adapter: what its credential is.
func adapterCredentialHelp() string {
	var b strings.Builder
	for _, t := range api.AdapterTypes {
		fmt.Fprintf(&b, "  %-9s %s\n", t+":", api.AdapterCredentials[t])
	}
	return strings.TrimRight(b.String(), "\n")
}

// pairHint is the next step for a Telegram connection with no chat.
func pairHint(id string) string {
	return fmt.Sprintf("send any message to your bot (or add it to the group), then run `cloudmail connection pair %s`", id)
}

func yesNo(field string) func(map[string]any) string {
	return func(r map[string]any) string {
		if truthy(r[field]) {
			return "yes"
		}
		return "no"
	}
}

// connectionFlags are the flags create and update share.
type connectionFlags struct {
	name         string
	mailboxes    []string
	allMailboxes bool
	secret       string
	secretFile   string
	secretEnv    string
	chat         string
	repo         string
	team         string
}

func (cf *connectionFlags) register(c *cobra.Command) {
	f := c.Flags()
	f.StringVar(&cf.name, "name", "", "a label for the connection")
	f.StringArrayVar(&cf.mailboxes, "mailbox", nil, "a mailbox whose rules may use it (repeatable)")
	f.BoolVar(&cf.allMailboxes, "all-mailboxes", false, "every mailbox (administrators)")
	f.StringVar(&cf.secret, "secret", "", "- to read the credential from stdin (the only value it takes)")
	f.StringVar(&cf.secretFile, "secret-file", "", "read the credential from the first line of this file")
	f.StringVar(&cf.secretEnv, "secret-env", "", "read the credential from this environment variable")
	f.StringVar(&cf.repo, "repo", "", "github: the repository issues go to, as owner/name")
	f.StringVar(&cf.team, "team", "", "team id, for an adapter that needs one")
	// Only preview adapters (not offered yet) take a team, so help leaves it out; it still works.
	_ = f.MarkHidden("team")
	f.SortFlags = false
	c.MarkFlagsMutuallyExclusive("mailbox", "all-mailboxes")
	c.MarkFlagsMutuallyExclusive("secret", "secret-file", "secret-env")
}

// readCredential returns the credential from stdin, a file or an environment
// variable, or "" when none was named. A literal value is refused so the
// credential never reaches argv or shell history.
func (cf *connectionFlags) readCredential(a *App) (string, error) {
	switch {
	case cf.secret != "":
		if cf.secret != "-" {
			return "", fail.Usagef("--secret takes only -, which reads the credential from stdin").
				WithRemediation("pipe it in (… | cloudmail connection create … --secret -), " +
					"or use --secret-file <path> or --secret-env <VAR>; a credential on the command line ends up in shell history")
		}
		v, err := readSecret(a, !isStdinTerminal(), "Paste the credential (input is hidden): ")
		if err != nil {
			return "", err
		}
		if v == "" {
			return "", fail.Usagef("nothing was read from stdin")
		}
		return v, nil
	case cf.secretFile != "":
		v, err := readSecretFile(cf.secretFile)
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(v) == "" {
			return "", fail.Usagef("the file %s is empty", cf.secretFile)
		}
		return v, nil
	case cf.secretEnv != "":
		v := strings.TrimSpace(os.Getenv(cf.secretEnv))
		if v == "" {
			return "", fail.Usagef("the environment variable %s is empty or not set", cf.secretEnv)
		}
		return v, nil
	}
	return "", nil
}

func (cf *connectionFlags) input(a *App) (api.ConnectionInput, error) {
	secret, err := cf.readCredential(a)
	if err != nil {
		return api.ConnectionInput{}, err
	}
	return api.ConnectionInput{
		Name:         strings.TrimSpace(cf.name),
		Mailboxes:    cf.mailboxes,
		AllMailboxes: cf.allMailboxes,
		Secret:       secret,
		ChatID:       strings.TrimSpace(cf.chat),
		Repo:         strings.TrimSpace(cf.repo),
		TeamID:       strings.TrimSpace(cf.team),
	}, nil
}

func connectionList(a *App) *cobra.Command {
	var adapter, mailbox string
	c := &cobra.Command{
		Use:   "list",
		Short: "List the connections you can manage",
		Long:  "List connections, optionally only one adapter's or only those a mailbox's rules may use.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			items, err := a.Client.ListConnections(a.Ctx(c), adapter, mailbox)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      items,
				Columns:   connectionColumns(),
				Summary:   fmt.Sprintf("%d connection(s)", len(items)),
				Untrusted: connectionUntrusted,
				Empty:     "no connections; make one with `cloudmail connection create`",
			})
		},
	}
	c.Flags().StringVar(&adapter, "adapter", "", "only this adapter's connections")
	c.Flags().StringVar(&mailbox, "mailbox", "", "only connections this mailbox's rules may use")
	return c
}

func connectionCreate(a *App) *cobra.Command {
	cf := &connectionFlags{}
	c := &cobra.Command{
		Use:   "create <adapter>",
		Short: "Connect a destination, such as a Discord channel or a GitHub repository",
		Long: `Connect a destination. It needs a name, the mailboxes whose rules may use it (or
--all-mailboxes, administrators only), and the adapter's credential:
` + adapterCredentialHelp() + `

The credential comes from --secret - (stdin), --secret-file or --secret-env, never
from a flag value. Prints the new connection's id; use it in a rule as
--then notify:<connection-id>, or for a ticket connection (GitHub Issues) as
--then create_ticket:<connection-id>.

GitHub Issues also needs the repository: --repo owner/name. Make the token at
GitHub, Settings, Developer settings, Fine-grained tokens, for that one
repository, with Issues: read and write.

A Telegram connection then needs a chat: send any message to the bot (or add it
to the group) and run ` + "`cloudmail connection pair <connection-id>`" + `. If you know
the chat id already, pass --chat instead.`,
		Example: exampleBlock(
			"cloudmail connection create discord --name 'Sales alerts' --mailbox sales@example.com --secret-env DISCORD_WEBHOOK",
			"pbpaste | cloudmail connection create slack --name Ops --all-mailboxes --secret -",
			"cloudmail connection create telegram --name 'On call' --mailbox ops@example.com --secret-file ./bot-token",
			"cloudmail connection create ntfy --name Phone --mailbox me@example.com --secret-env NTFY_TOPIC_URL",
			"cloudmail connection create github --name Support --repo acme/support --mailbox help@example.com --secret-env GITHUB_TOKEN",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			in, err := cf.input(a)
			if err != nil {
				return err
			}
			in.Adapter = args[0]
			conn, err := a.Client.CreateConnection(a.Ctx(c), in)
			if err != nil {
				return err
			}
			summary := ""
			switch {
			case a.DryRun():
			case conn.Adapter == "telegram" && conn.Options.ChatID == "":
				summary = fmt.Sprintf("created %s; next, pair a chat: %s", conn.ID, pairHint(conn.ID))
			case api.IsTicketAdapter(conn.Adapter):
				summary = fmt.Sprintf("created %s; check it with `cloudmail connection test %s`, then use it in a rule with --then create_ticket:%s",
					conn.ID, conn.ID, conn.ID)
			default:
				summary = fmt.Sprintf("created %s; check it with `cloudmail connection test %s`, then use it in a rule with --then notify:%s",
					conn.ID, conn.ID, conn.ID)
			}
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns(), Summary: summary,
				Untrusted: connectionUntrusted})
		},
	}
	cf.register(c)
	c.Flags().StringVar(&cf.chat, "chat", "", "telegram: the chat id to send to, if you know it (otherwise run `connection pair`)")
	return c
}

func connectionShow(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "show <connection-id>",
		Short: "Show one connection",
		Long:  "Show a connection: its adapter, mailboxes, status, the end of its credential and, for Telegram, the paired chat.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			conn, err := a.Client.GetConnection(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			// The record view leaves out an empty options object, so an unpaired
			// Telegram connection says so here.
			summary := ""
			if conn.Adapter == "telegram" && conn.Options.ChatID == "" {
				summary = "not paired: " + pairHint(conn.ID)
			}
			return a.emit(output.Result{Data: conn, Columns: connectionColumns(), Summary: summary,
				Untrusted: connectionUntrusted})
		},
	}
}

func connectionUpdate(a *App) *cobra.Command {
	cf := &connectionFlags{}
	c := &cobra.Command{
		Use:   "update <connection-id>",
		Short: "Rename a connection, change its mailboxes, or replace its credential",
		Long: strings.TrimSpace(`
Change a connection. Only the flags you give change. --mailbox replaces the whole
list. A new credential (--secret -, --secret-file, --secret-env) also lifts a pause,
and so does another repository (--repo) for GitHub Issues.`),
		Example: exampleBlock(
			"cloudmail connection update <connection-id> --name 'Sales'",
			"cloudmail connection update <connection-id> --secret-file ./new-webhook-url",
			"cloudmail connection update <connection-id> --repo acme/helpdesk",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			in, err := cf.input(a)
			if err != nil {
				return err
			}
			conn, err := a.Client.UpdateConnection(a.Ctx(c), args[0], in)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns(), Untrusted: connectionUntrusted})
		},
	}
	cf.register(c)
	return c
}

func connectionDelete(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <connection-id>",
		Short: "Delete a connection and its queue",
		Long: strings.TrimSpace(`
Delete a connection. Queued notifications and tickets are dropped, and rules that
use it stop notifying or opening tickets. Asks first; pass --yes to skip.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			if err := a.Confirm(fmt.Sprintf("delete connection %s and its queue", args[0]), false); err != nil {
				return err
			}
			if _, err := a.Client.DeleteConnection(a.Ctx(c), args[0]); err != nil {
				return err
			}
			return a.emitMutation(output.Result{
				Data:    map[string]any{"status": "deleted", "id": args[0]},
				Summary: fmt.Sprintf("%s deleted", args[0]),
			})
		},
	}
}

func connectionTest(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "test <connection-id>",
		Short: "Send a sample notification now",
		Long: strings.TrimSpace(`
Post a sample notification to the destination now and print whether it was
accepted. For a ticket connection (GitHub Issues) it only checks the token and
the repository; no issue is opened.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			res, err := a.Client.TestConnection(a.Ctx(c), args[0])
			if err != nil {
				if e := fail.AsError(err); e != nil && e.Code == "NOT_PAIRED" {
					e.Remediation = pairHint(args[0])
					return e
				}
				return err
			}
			cols := []output.Column{
				{Header: "ok", Field: "ok", Value: yesNo("ok")},
				{Header: "status", Field: "status"},
				{Header: "error", Field: "error", Truncate: 60},
			}
			if res.Detail != "" {
				cols = append(cols, output.Column{Header: "detail", Field: "detail", Truncate: 60})
			}
			if !a.DryRun() && !res.OK {
				msg := "no answer"
				if res.Status != nil {
					msg = fmt.Sprintf("status %d", *res.Status)
				}
				if res.Error != nil && *res.Error != "" {
					msg += ": " + *res.Error
				}
				if err := a.emit(output.Result{Data: res, Columns: cols}); err != nil {
					return err
				}
				return fail.Errf("the sample notification failed: %s", msg).
					WithRemediation("check the credential (the webhook, workflow or topic URL still exists, or the bot token is still valid); "+
						"replace it with `cloudmail connection update %s --secret -`", args[0])
			}
			summary := ""
			if !a.DryRun() {
				summary = "ok: the destination accepted the sample"
				if res.Detail != "" {
					summary = "ok: " + res.Detail
				}
			}
			return a.emitMutation(output.Result{Data: res, Columns: cols, Summary: summary})
		},
	}
}

func connectionPair(a *App) *cobra.Command {
	var chat string
	c := &cobra.Command{
		Use:   "pair <connection-id>",
		Short: "Telegram: list the chats that messaged the bot, or pair one",
		Long: strings.TrimSpace(`
A Telegram connection sends nothing until a chat is paired. Send any message to
the bot (or add it to the group or channel), then run this.

Without --chat it lists the chats that wrote to the bot lately and changes
nothing. When exactly one chat wrote, it asks whether to pair it; --yes pairs it
without asking. When several did, pass the one you want with --chat. Only a chat
that wrote to the bot can be paired.`),
		Example: exampleBlock(
			"cloudmail connection pair <connection-id>",
			"cloudmail connection pair <connection-id> --yes",
			"cloudmail connection pair <connection-id> --chat -1001234567890",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			id := args[0]
			if strings.TrimSpace(chat) != "" {
				return pairChat(a, c, id, chat)
			}
			res, err := a.Client.PairConnection(a.Ctx(c), id, "")
			if err != nil {
				return pairError(err, id)
			}
			chats := res.Chats
			yes := a.assumeYes || a.force
			switch {
			case len(chats) == 1 && (yes || isStdinTerminal() && !a.Cfg.ReadOnly):
				if err := a.Confirm(fmt.Sprintf("Pair %s (%s)?", chats[0].DisplayName(), chats[0].ID), false); err != nil {
					return err
				}
				return pairChat(a, c, id, chats[0].ID)
			case len(chats) > 1 && yes:
				return fail.New(fail.Usage, "CHAT_REQUIRED",
					fmt.Sprintf("%d chats wrote to the bot, so --yes cannot pick one", len(chats))).
					WithDetails(chatDetails(chats)...).
					WithRemediation("pass the one to pair: `cloudmail connection pair %s --chat <chat-id>`", id)
			case len(chats) == 0 && yes:
				return fail.New(fail.Conflict, "NO_CHATS", "no chat has written to the bot yet").
					WithRemediation("%s", noChatsYet)
			}
			summary := ""
			switch {
			case len(chats) == 1:
				summary = fmt.Sprintf("pair it with `cloudmail connection pair %s --chat %s` (or --yes)", id, chats[0].ID)
			case len(chats) > 1:
				summary = fmt.Sprintf("%d chats; pass the one to pair: `cloudmail connection pair %s --chat <chat-id>`", len(chats), id)
			}
			return a.emit(output.Result{
				Data: chats,
				Columns: []output.Column{
					{Header: "id", Field: "id"},
					{Header: "name", Field: "name", Truncate: 40},
					{Header: "type", Field: "type"},
				},
				Summary:   summary,
				Untrusted: []string{"name"},
				Empty:     noChatsYet,
			})
		},
	}
	c.Flags().StringVar(&chat, "chat", "", "the chat id to pair, from the list this command prints")
	return c
}

const noChatsYet = "No chats yet. Send any message to your bot (or add it to the group), then run this again."

// pairChat pairs one chat and prints the connection.
func pairChat(a *App, c *cobra.Command, id, chat string) error {
	res, err := a.Client.PairConnection(a.Ctx(c), id, chat)
	if err != nil {
		return pairError(err, id)
	}
	summary := ""
	if !a.DryRun() {
		summary = fmt.Sprintf("paired %s; check it with `cloudmail connection test %s`",
			chatText(res.Connection.Options.ChatID, res.Connection.Options.ChatName), id)
	}
	return a.emitMutation(output.Result{Data: res.Connection, Columns: connectionColumns(), Summary: summary,
		Untrusted: connectionUntrusted})
}

// pairError names the next step for the server's pairing refusals.
func pairError(err error, id string) error {
	e := fail.AsError(err)
	if e == nil {
		return err
	}
	switch e.Code {
	case "CHAT_NOT_FOUND":
		if len(e.Details) > 0 {
			e.Remediation = fmt.Sprintf("pair one of the chats above with `cloudmail connection pair %s --chat <chat-id>`, "+
				"or send the bot a message from that chat and run this again", id)
		} else {
			e.Remediation = noChatsYet
		}
	case "NOT_PAIRABLE":
		e.Remediation = fmt.Sprintf("only Telegram connections are paired; check this one with `cloudmail connection test %s`", id)
	case "PAIR_FAILED":
		e.Remediation = fmt.Sprintf("the message above is what Telegram answered. A refused token is replaced with "+
			"`cloudmail connection update %s --secret -`", id)
	}
	return e
}

func chatDetails(chats []api.TelegramChat) []fail.Detail {
	out := make([]fail.Detail, 0, len(chats))
	for _, ch := range chats {
		out = append(out, fail.Detail{Field: ch.ID, Message: ch.Label()})
	}
	return out
}

func connectionDeliveries(a *App) *cobra.Command {
	var limit int
	c := &cobra.Command{
		Use:   "deliveries <connection-id>",
		Short: "List recent notifications through a connection",
		Long:  "List recent notifications through a connection, newest first. --limit: 50 by default, at most 200.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			items, err := a.Client.ListConnectionDeliveries(a.Ctx(c), args[0], limit)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "id", Field: "id", Truncate: 28},
					{Header: "status", Field: "status"},
					{Header: "tries", Field: "attempts", Right: true},
					{Header: "mailbox", Field: "mailbox", Truncate: 28},
					{Header: "subject", Field: "subject", Truncate: 36},
					{Header: "last_status", Field: "lastStatus", Right: true},
					{Header: "last_error", Field: "lastError", Truncate: 30},
					{Header: "created", Field: "createdAt", Truncate: 20},
				},
				Summary:   fmt.Sprintf("%d notification(s), newest first", len(items)),
				Untrusted: []string{"subject", "mailbox"},
				Empty:     "nothing sent through this connection yet",
			})
		},
	}
	c.Flags().IntVar(&limit, "limit", 0, "most notifications to list (default 50, at most 200)")
	return c
}

func connectionRetry(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "retry <connection-id> <delivery-id>",
		Short: "Send one notification again now",
		Long:  "Send one notification again now. Delivery ids come from `cloudmail connection deliveries`.",
		Args:  cobra.ExactArgs(2),
		RunE: func(c *cobra.Command, args []string) error {
			d, err := a.Client.RetryConnectionDelivery(a.Ctx(c), args[0], args[1])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: d, Untrusted: []string{"subject", "mailbox"}})
		},
	}
}

func connectionTickets(a *App) *cobra.Command {
	var limit int
	c := &cobra.Command{
		Use:   "tickets <connection-id>",
		Short: "List recent tickets a ticket connection opened",
		Long: strings.TrimSpace(`
List recent tickets a ticket connection (GitHub Issues) opened, newest first: one
per conversation, with replies added as comments. state is pending, creating or
searching while the ticket is being made, linked once it exists, and failed when
it was given up (try it again with ` + "`connection retry-ticket`" + `).
--limit: 50 by default, at most 200.`),
		Example: exampleBlock("cloudmail connection tickets <connection-id>", "cloudmail connection tickets <connection-id> --json"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			items, err := a.Client.ListConnectionTickets(a.Ctx(c), args[0], limit)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "id", Field: "id", Truncate: 28},
					{Header: "state", Field: "state"},
					{Header: "key", Field: "remoteKey", Truncate: 14},
					{Header: "replies", Field: "comments", Value: ticketReplies, Right: true},
					{Header: "mailbox", Field: "mailbox", Truncate: 28},
					{Header: "subject", Field: "subject", Truncate: 36},
					{Header: "url", Field: "url", Truncate: 40},
					{Header: "last_error", Field: "lastError", Truncate: 30},
				},
				Summary:   fmt.Sprintf("%d ticket(s), newest first", len(items)),
				Untrusted: []string{"subject", "mailbox", "deliveredTo"},
				Empty:     "no tickets through this connection yet",
			})
		},
	}
	c.Flags().IntVar(&limit, "limit", 0, "most tickets to list (default 50, at most 200)")
	return c
}

// ticketReplies is "sent", or "sent (+pending, failed)" when some are not added yet.
func ticketReplies(r map[string]any) string {
	m, _ := r["comments"].(map[string]any)
	n := func(k string) int {
		v, _ := m[k].(float64)
		return int(v)
	}
	out := fmt.Sprintf("%d", n("sent"))
	if n("pending") > 0 {
		out += fmt.Sprintf(" +%d waiting", n("pending"))
	}
	if n("failed") > 0 {
		out += fmt.Sprintf(" %d failed", n("failed"))
	}
	return out
}

func connectionRetryTicket(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "retry-ticket <connection-id> <ticket-id>",
		Short: "Try a failed ticket again now",
		Long: strings.TrimSpace(`
Try a failed ticket again now. If an earlier try may have opened the issue, it is
looked for first. The exception: when its error says CloudMail cannot check for a
duplicate, look in the repository before you retry, because that retry opens a
new issue. For a linked ticket, the replies that failed are added again. Ticket ids come from ` + "`cloudmail connection tickets`" + `.`),
		Args: cobra.ExactArgs(2),
		RunE: func(c *cobra.Command, args []string) error {
			t, err := a.Client.RetryConnectionTicket(a.Ctx(c), args[0], args[1])
			if err != nil {
				return err
			}
			summary := ""
			if !a.DryRun() {
				summary = fmt.Sprintf("%s is %s", t.ID, t.State)
			}
			return a.emitMutation(output.Result{Data: t, Summary: summary, Untrusted: []string{"subject", "mailbox", "deliveredTo"}})
		},
	}
}

func connectionAdopt(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "adopt <connection-id>",
		Short: "Take over a connection whose owner lost access (administrators)",
		Long: strings.TrimSpace(`
Take over a connection that paused because the person who made it lost access.
You become its owner and it resumes. Administrators only.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			conn, err := a.Client.AdoptConnection(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns(), Untrusted: connectionUntrusted})
		},
	}
}
