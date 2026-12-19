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
An adapter is a kind of destination a rule can notify, such as Discord. An
administrator installs it once; then anyone who manages webhooks can connect a
destination with `+"`cloudmail connection create`"+`.

Installing costs nothing until a connection uses it. With an API token, installing
and removing need an administrator's token with webhooks:manage or admin.`,
		"cloudmail adapter list",
		"cloudmail adapter install discord",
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
		Long:    "Install an adapter so connections can be made with it. Types come from `cloudmail adapter list`.",
		Example: exampleBlock("cloudmail adapter install discord"),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			res, err := a.Client.InstallAdapter(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			summary := ""
			if !a.DryRun() {
				summary = fmt.Sprintf("installed; connect a destination with `cloudmail connection create %s ...`", args[0])
			}
			return a.emitMutation(output.Result{Data: res, Summary: summary})
		},
	}

	remove := &cobra.Command{
		Use:   "remove <type>",
		Short: "Remove an adapter and every connection made with it (administrators)",
		Long: strings.TrimSpace(`
Remove an adapter. Every connection made with it is deleted too, and rules that
notify through those connections stop notifying. Asks first; pass --yes to skip.`),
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
	c := group("connection", "Destinations rules can notify, such as a Discord channel", `
A connection is one destination made with an adapter: for Discord, one channel. A
rule posts to it with the action notify:<connection-id>.

Each connection names the mailboxes whose rules may use it, or --all-mailboxes
(administrators). Its credential (for Discord, the channel's webhook URL) is read
from stdin, a file or an environment variable, never from a flag value; it is
stored encrypted and never shown again.

A connection pauses when its destination keeps failing or its owner loses access.
Replacing the credential with `+"`connection update --secret`"+` lifts a pause;
an administrator can take one over with `+"`connection adopt`"+`.`,
		"cloudmail adapter list",
		"cloudmail connection create discord --name 'Sales alerts' --mailbox sales@example.com --secret-env DISCORD_WEBHOOK",
		"cloudmail rule create --name 'Big deals' --if subject:contains:contract --then notify:<connection-id>",
		"cloudmail connection test <connection-id>",
	)
	c.AddCommand(connectionList(a), connectionCreate(a), connectionShow(a), connectionUpdate(a),
		connectionDelete(a), connectionTest(a), connectionDeliveries(a), connectionRetry(a),
		connectionAdopt(a))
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
		{Header: "secret", Field: "secretHint", Truncate: 12},
	}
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
}

func (cf *connectionFlags) register(c *cobra.Command) {
	f := c.Flags()
	f.StringVar(&cf.name, "name", "", "a label for the connection")
	f.StringArrayVar(&cf.mailboxes, "mailbox", nil, "a mailbox whose rules may use it (repeatable)")
	f.BoolVar(&cf.allMailboxes, "all-mailboxes", false, "every mailbox (administrators)")
	f.StringVar(&cf.secret, "secret", "", "- to read the credential from stdin (the only value it takes)")
	f.StringVar(&cf.secretFile, "secret-file", "", "read the credential from the first line of this file")
	f.StringVar(&cf.secretEnv, "secret-env", "", "read the credential from this environment variable")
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
				Data:    items,
				Columns: connectionColumns(),
				Summary: fmt.Sprintf("%d connection(s)", len(items)),
				Empty:   "no connections; make one with `cloudmail connection create`",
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
		Short: "Connect a destination, such as a Discord channel",
		Long: strings.TrimSpace(`
Connect a destination. It needs a name, the mailboxes whose rules may use it (or
--all-mailboxes, administrators only), and the adapter's credential: for Discord,
the channel's webhook URL (Channel settings, Integrations, Webhooks).

The credential comes from --secret - (stdin), --secret-file or --secret-env, never
from a flag value. Prints the new connection's id; use it in a rule as
--then notify:<connection-id>.`),
		Example: exampleBlock(
			"cloudmail connection create discord --name 'Sales alerts' --mailbox sales@example.com --secret-env DISCORD_WEBHOOK",
			"pbpaste | cloudmail connection create discord --name Ops --all-mailboxes --secret -",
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
			if !a.DryRun() {
				summary = fmt.Sprintf("created %s; check it with `cloudmail connection test %s`, then use it in a rule with --then notify:%s",
					conn.ID, conn.ID, conn.ID)
			}
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns(), Summary: summary})
		},
	}
	cf.register(c)
	return c
}

func connectionShow(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "show <connection-id>",
		Short: "Show one connection",
		Long:  "Show a connection: its adapter, mailboxes, status and the end of its credential.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			conn, err := a.Client.GetConnection(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: conn, Columns: connectionColumns()})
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
list. A new credential (--secret -, --secret-file, --secret-env) also lifts a pause.`),
		Example: exampleBlock(
			"cloudmail connection update <connection-id> --name 'Sales'",
			"cloudmail connection update <connection-id> --secret-file ./new-webhook-url",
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
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns()})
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
Delete a connection. Queued notifications are dropped, and rules that notify
through it stop notifying. Asks first; pass --yes to skip.`),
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
		Long:  "Post a sample notification to the destination now and print whether it was accepted.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			res, err := a.Client.TestConnection(a.Ctx(c), args[0])
			if err != nil {
				return err
			}
			cols := []output.Column{
				{Header: "ok", Field: "ok", Value: yesNo("ok")},
				{Header: "status", Field: "status"},
				{Header: "error", Field: "error", Truncate: 60},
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
					WithRemediation("check the credential (for Discord, that the channel webhook still exists); "+
						"replace it with `cloudmail connection update %s --secret -`", args[0])
			}
			summary := ""
			if !a.DryRun() {
				summary = "ok: the destination accepted the sample"
			}
			return a.emitMutation(output.Result{Data: res, Columns: cols, Summary: summary})
		},
	}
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
			return a.emitMutation(output.Result{Data: conn, Columns: connectionColumns()})
		},
	}
}
