package cmd

import (
	"fmt"
	"strings"

	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

// ── contact ────────────────────────────────────────────────────────

func newContactCommand(a *App) *cobra.Command {
	c := group("contact", "Contacts and the directory", `
The mailbox's address books, and the deployment's directory of mailboxes and
groups. Contacts sync to contacts apps over CardDAV (Settings → Mail apps).`,
		"cloudmail contact list --query ada",
		"cloudmail contact add \"Ada Lovelace\" --email ada@example.com",
		"cloudmail contact directory",
	)
	c.AddCommand(contactBooks(a), contactList(a), contactGet(a), contactAdd(a), contactUpdate(a), contactDelete(a), contactDirectory(a))
	return c
}

func contactColumns() []output.Column {
	return []output.Column{
		{Header: "name", Field: "fn", Truncate: 30},
		{Header: "email", Field: "emails", Value: func(r map[string]any) string {
			if list, ok := r["emails"].([]any); ok && len(list) > 0 {
				if m, ok := list[0].(map[string]any); ok {
					return output.Stringify(m["value"])
				}
			}
			return ""
		}, Truncate: 32},
		{Header: "org", Field: "org", Truncate: 20},
		{Header: "id", Field: "id", Truncate: 36},
	}
}

func contactBooks(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "books",
		Short: "List address books",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.ListAddressBooks(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: res, Untrusted: []string{"name", "description"}})
		},
	}
}

func contactList(a *App) *cobra.Command {
	var query string
	var limit, offset int
	c := &cobra.Command{
		Use:   "list",
		Short: "List or search contacts",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, total, err := a.Client.ListContacts(a.Ctx(c), mb, query, limit, offset)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data:      items,
				Columns:   contactColumns(),
				Summary:   fmt.Sprintf("%d of %d contact(s)", len(items), total),
				Untrusted: []string{"fn", "org", "title", "note", "emails", "phones"},
				Empty:     "no contacts",
			})
		},
	}
	c.Flags().StringVar(&query, "query", "", "match name, organisation, address or phone")
	c.Flags().IntVar(&limit, "limit", 0, "most to show (default 100)")
	c.Flags().IntVar(&offset, "offset", 0, "skip this many")
	return c
}

func contactGet(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "get <contact-id>",
		Short: "Show one contact, with its vCard",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.GetContact(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: res, Untrusted: []string{"fn", "org", "title", "note", "vcard", "emails", "phones"}})
		},
	}
}

type contactFlags struct {
	given, family, org, title, note string
	emails, phones                  []string
}

func (f *contactFlags) bind(c *cobra.Command) {
	c.Flags().StringVar(&f.given, "given-name", "", "given name")
	c.Flags().StringVar(&f.family, "family-name", "", "family name")
	c.Flags().StringVar(&f.org, "org", "", "organisation")
	c.Flags().StringVar(&f.title, "title", "", "job title")
	c.Flags().StringVar(&f.note, "note", "", "note")
	c.Flags().StringSliceVar(&f.emails, "email", nil, "address (repeatable; replaces the list on update)")
	c.Flags().StringSliceVar(&f.phones, "phone", nil, "phone number (repeatable; replaces the list on update)")
}

func fieldList(values []string) []map[string]string {
	out := make([]map[string]string, 0, len(values))
	for _, v := range values {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, map[string]string{"value": v})
		}
	}
	return out
}

func (f *contactFlags) body(c *cobra.Command) map[string]any {
	body := map[string]any{}
	set := func(flag, key string, v any) {
		if c.Flags().Changed(flag) {
			body[key] = v
		}
	}
	set("given-name", "given_name", f.given)
	set("family-name", "family_name", f.family)
	set("org", "org", f.org)
	set("title", "title", f.title)
	set("note", "note", f.note)
	if c.Flags().Changed("email") {
		body["emails"] = fieldList(f.emails)
	}
	if c.Flags().Changed("phone") {
		body["phones"] = fieldList(f.phones)
	}
	return body
}

func contactAdd(a *App) *cobra.Command {
	var f contactFlags
	c := &cobra.Command{
		Use:     "add <name>",
		Short:   "Make a contact",
		Example: exampleBlock("cloudmail contact add \"Ada Lovelace\" --email ada@example.com --org \"Analytical Engines\""),
		Args:    cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body := f.body(c)
			body["fn"] = args[0]
			res, err := a.Client.CreateContact(a.Ctx(c), mb, body)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res, Untrusted: []string{"vcard"}})
		},
	}
	f.bind(c)
	return c
}

func contactUpdate(a *App) *cobra.Command {
	var f contactFlags
	var name string
	c := &cobra.Command{
		Use:   "update <contact-id>",
		Short: "Change a contact",
		Long:  "Only the flags given change. Photos and other details a contacts app added are kept.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body := f.body(c)
			if c.Flags().Changed("name") {
				body["fn"] = name
			}
			res, err := a.Client.UpdateContact(a.Ctx(c), mb, args[0], body)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res, Untrusted: []string{"vcard"}})
		},
	}
	f.bind(c)
	c.Flags().StringVar(&name, "name", "", "display name")
	return c
}

func contactDelete(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <contact-id>",
		Short: "Delete a contact",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if err := a.Confirm(fmt.Sprintf("delete contact %s", args[0]), true); err != nil {
				return err
			}
			if err := a.Client.DeleteContact(a.Ctx(c), mb, args[0]); err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: map[string]any{"status": "deleted", "id": args[0], "dry_run": a.DryRun()}, Summary: "contact deleted"})
		},
	}
}

func contactDirectory(a *App) *cobra.Command {
	var query string
	var limit int
	c := &cobra.Command{
		Use:   "directory",
		Short: "The deployment's mailboxes and group addresses",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.SearchDirectory(a.Ctx(c), mb, query, limit)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "address", Field: "address", Truncate: 36},
					{Header: "name", Field: "name", Truncate: 30},
					{Header: "kind", Field: "kind", Truncate: 8},
				},
				Summary:   fmt.Sprintf("%d entr(ies)", len(items)),
				Untrusted: []string{"name"},
			})
		},
	}
	c.Flags().StringVar(&query, "query", "", "match name or address")
	c.Flags().IntVar(&limit, "limit", 0, "most to show (default 50)")
	return c
}
