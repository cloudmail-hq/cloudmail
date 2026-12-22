package api

import (
	"context"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

// Integrations: adapters (kinds of destination, such as Discord) and
// connections (one configured destination, used by a rule's notify action, or
// by create_ticket for a ticket connection such as GitHub Issues).

// AdapterTypes are the adapters this CLI knows, in the server's order. The
// server is the authority: a newer deployment may offer more, so the CLI never
// refuses a type that is not listed here. Adapters the server offers only as a
// preview are left out, so help never names them.
var AdapterTypes = []string{"discord", "slack", "telegram", "teams", "ntfy", "github"}

// TicketAdapterTypes open a ticket per conversation (rule action
// create_ticket) instead of posting a message (notify). Exhaustive, previews
// included, so the CLI suggests the right action for any of them.
var TicketAdapterTypes = []string{"github", "linear"}

// IsTicketAdapter says whether an adapter opens tickets.
func IsTicketAdapter(adapterType string) bool {
	return contains(TicketAdapterTypes, strings.TrimSpace(adapterType))
}

// GitHubRepoPattern is a repository as the server accepts it: owner/name.
var GitHubRepoPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$`)

// AdapterCredentials says, in one line each, what credential an adapter takes.
var AdapterCredentials = map[string]string{
	"discord":  "the channel's webhook URL (https://discord.com/api/webhooks/…)",
	"slack":    "an incoming webhook URL (https://hooks.slack.com/services/…)",
	"telegram": "the bot token from @BotFather (123456789:AA…); then pair a chat",
	"teams":    "the channel's Workflows URL (…logic.azure.com or …powerplatform.com)",
	"ntfy":     "the topic URL (https://ntfy.sh/a-long-random-name), with ?auth=… for a protected topic",
	"github":   "a fine-grained access token (github_pat_…) with Issues: read and write on one repository; pass the repository with --repo owner/name",
}

// TelegramChatIDPattern is a Telegram user or group id (negative for groups),
// or a public channel's @name: what the server accepts as options.chatId.
var TelegramChatIDPattern = regexp.MustCompile(`^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$`)

// Adapter is one integration the deployment offers.
type Adapter struct {
	Type string `json:"type"`
	// Kind is notify (posts a message) or ticket (opens a ticket per conversation).
	Kind        string `json:"kind,omitempty"`
	Label       string `json:"label"`
	Description string `json:"description"`
	SecretLabel string `json:"secretLabel"`
	SecretHelp  string `json:"secretHelp"`
	Installed   bool   `json:"installed"`
	// NeedsPairing is set for Telegram: a connection sends nothing until a
	// chat is paired with `connection pair`.
	NeedsPairing bool `json:"needsPairing,omitempty"`
	// OptionFields are settings a connection needs beside the credential, such
	// as GitHub's repository.
	OptionFields []AdapterOptionField `json:"optionFields,omitempty"`
	// Preview is set for an adapter the deployment turned on before it is
	// generally offered.
	Preview bool `json:"preview,omitempty"`
}

// AdapterOptionField is one setting a connection of an adapter needs.
type AdapterOptionField struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Help        string `json:"help"`
	Placeholder string `json:"placeholder"`
	Required    bool   `json:"required"`
}

// ConnectionOptions are a connection's settings that are not secret. Telegram
// keeps the paired chat here, GitHub Issues the repository, Linear the team.
type ConnectionOptions struct {
	ChatID   string `json:"chatId,omitempty"`
	ChatName string `json:"chatName,omitempty"`
	Repo     string `json:"repo,omitempty"`
	TeamID   string `json:"teamId,omitempty"`
}

// TelegramChat is a chat that wrote to a Telegram bot lately. Name comes from
// Telegram, set by whoever made the chat: untrusted.
type TelegramChat struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
}

// DisplayName is the chat's name for a terminal. The name is set by whoever
// made the chat, so control characters (terminal escapes) are dropped.
func (ch TelegramChat) DisplayName() string {
	name := strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, ch.Name))
	if name == "" {
		return "(no name)"
	}
	return name
}

// Label is the chat's name and kind, such as "Ops (group)".
func (ch TelegramChat) Label() string {
	if ch.Type == "" {
		return ch.DisplayName()
	}
	return ch.DisplayName() + " (" + ch.Type + ")"
}

// PairResult is the answer to pairing: the chats that wrote to the bot lately,
// and the connection (paired, when a chat was given).
type PairResult struct {
	Chats      []TelegramChat `json:"chats"`
	Connection Connection     `json:"connection"`
}

// Connection is one destination. Its credential is never returned; SecretHint
// is the end of it.
type Connection struct {
	ID      string `json:"id"`
	Adapter string `json:"adapter"`
	Name    string `json:"name"`
	// Mailboxes whose rules may use it; nil means every mailbox.
	Mailboxes    []string `json:"mailboxes"`
	Status       string   `json:"status"` // active or paused
	PausedReason *string  `json:"pausedReason"`
	SecretHint   string   `json:"secretHint"`
	// Options are per-adapter settings; for Telegram, the paired chat.
	Options   ConnectionOptions `json:"options"`
	CreatedBy *string           `json:"createdBy"`
	CreatedAt string            `json:"createdAt"`
	UpdatedAt string            `json:"updatedAt"`
}

// NotifyDelivery is one notification sent, or queued, through a connection.
// Subject and mailbox come from the message: untrusted.
type NotifyDelivery struct {
	ID         string  `json:"id"`
	Status     string  `json:"status"` // pending, sent or failed
	Attempts   int     `json:"attempts"`
	Subject    string  `json:"subject,omitempty"`
	Mailbox    string  `json:"mailbox,omitempty"`
	LastStatus *int    `json:"lastStatus"`
	LastError  *string `json:"lastError"`
	CreatedAt  string  `json:"createdAt"`
	UpdatedAt  string  `json:"updatedAt"`
}

// ConnectionTestResult is the answer to sending a sample notification. For a
// ticket connection it is a read-only check instead, and Detail says what it
// found.
type ConnectionTestResult struct {
	OK     bool    `json:"ok"`
	Status *int    `json:"status"`
	Error  *string `json:"error"`
	Detail string  `json:"detail,omitempty"`
}

// TicketComments counts the replies added, or waiting to be added, as comments.
type TicketComments struct {
	Sent    int `json:"sent"`
	Pending int `json:"pending"`
	Failed  int `json:"failed"`
}

// Ticket is one conversation a ticket connection opened an issue for.
// Subject and mailbox come from the message: untrusted.
type Ticket struct {
	ID string `json:"id"`
	// State is pending, searching, creating, linked or failed.
	State       string         `json:"state"`
	RemoteKey   *string        `json:"remoteKey"`
	URL         *string        `json:"url"`
	Subject     string         `json:"subject"`
	Mailbox     string         `json:"mailbox"`
	DeliveredTo string         `json:"deliveredTo"`
	LastError   *string        `json:"lastError"`
	Comments    TicketComments `json:"comments"`
	CreatedAt   string         `json:"createdAt"`
	UpdatedAt   string         `json:"updatedAt"`
}

// ConnectionInput creates or changes a connection. For a change, empty fields
// are left out. AllMailboxes sends mailboxes: null (every mailbox), which needs
// an administrator.
type ConnectionInput struct {
	Adapter      string
	Name         string
	Mailboxes    []string
	AllMailboxes bool
	Secret       string
	// ChatID sets options.chatId on create: a Telegram chat whose id is known
	// already, instead of pairing.
	ChatID string
	// Repo sets options.repo: GitHub Issues' repository, owner/name.
	Repo string
	// TeamID sets options.teamId: Linear's team.
	TeamID string
}

func (in ConnectionInput) body(create bool) map[string]any {
	b := map[string]any{}
	if create {
		b["adapter"] = in.Adapter
	}
	if in.Name != "" {
		b["name"] = in.Name
	}
	switch {
	case in.AllMailboxes:
		b["mailboxes"] = nil
	case len(in.Mailboxes) > 0:
		b["mailboxes"] = dedupe(in.Mailboxes)
	}
	if in.Secret != "" {
		b["secret"] = in.Secret
	}
	opts := map[string]any{}
	if in.ChatID != "" {
		opts["chatId"] = in.ChatID
	}
	if in.Repo != "" {
		opts["repo"] = in.Repo
	}
	if in.TeamID != "" {
		opts["teamId"] = in.TeamID
	}
	if len(opts) > 0 {
		b["options"] = opts
	}
	return b
}

func (in ConnectionInput) validate(create bool) error {
	if in.AllMailboxes && len(in.Mailboxes) > 0 {
		return fail.Usagef("--mailbox and --all-mailboxes conflict").
			WithRemediation("name mailboxes, or pass --all-mailboxes for every mailbox (administrators)")
	}
	if len(in.Mailboxes) > 100 {
		return fail.Usagef("a connection covers at most 100 mailboxes; %d given", len(in.Mailboxes))
	}
	// Characters, as the server counts them, not UTF-8 bytes.
	if utf8.RuneCountInString(in.Name) > 100 {
		return fail.Usagef("the name is longer than 100 characters")
	}
	if len(in.Secret) > 2000 {
		return fail.Usagef("the credential is longer than 2000 characters")
	}
	if in.Repo != "" && !GitHubRepoPattern.MatchString(in.Repo) {
		return fail.Usagef("%q is not a GitHub repository", in.Repo).
			WithRemediation("write it as owner/name, such as acme/support")
	}
	if in.Repo != "" && in.TeamID != "" {
		return fail.Usagef("--repo and --team conflict").WithRemediation("--repo is for GitHub Issues, --team for a team id")
	}
	if !create {
		if in.Name == "" && !in.AllMailboxes && len(in.Mailboxes) == 0 && in.Secret == "" && in.Repo == "" && in.TeamID == "" {
			return fail.Usagef("nothing to change").
				WithRemediation("pass --name, --mailbox, --all-mailboxes, --repo or a new credential")
		}
		return nil
	}
	if strings.TrimSpace(in.Adapter) == "" {
		return fail.Usagef("no adapter given").WithRemediation("see `cloudmail adapter list`")
	}
	if strings.TrimSpace(in.Name) == "" {
		return fail.Usagef("a connection needs a name").WithRemediation("pass --name")
	}
	if !in.AllMailboxes && len(in.Mailboxes) == 0 {
		return fail.Usagef("say which mailboxes may use it").
			WithRemediation("pass --mailbox you@example.com (repeatable), or --all-mailboxes (administrators)")
	}
	if strings.TrimSpace(in.Secret) == "" {
		return fail.Usagef("no credential given").
			WithRemediation("pass --secret - (stdin), --secret-file <path> or --secret-env <VAR>")
	}
	if in.ChatID != "" {
		if strings.TrimSpace(in.Adapter) != "telegram" {
			return fail.Usagef("--chat is for telegram connections only")
		}
		if err := checkChatID(in.ChatID); err != nil {
			return err
		}
	}
	adapter := strings.TrimSpace(in.Adapter)
	if adapter == "github" && in.Repo == "" {
		return fail.Usagef("a GitHub Issues connection needs the repository").
			WithRemediation("pass --repo owner/name")
	}
	if in.Repo != "" && adapter != "github" {
		return fail.Usagef("--repo is for github connections only")
	}
	if in.TeamID != "" && adapter != "linear" {
		return fail.Usagef("--team is not for %s connections", adapter)
	}
	return nil
}

func checkChatID(id string) error {
	if !TelegramChatIDPattern.MatchString(id) {
		return fail.Usagef("%q is not a Telegram chat id", id).
			WithRemediation("a chat id is a number (negative for a group, such as -1001234567890) or a public channel's @name; " +
				"`cloudmail connection pair <connection-id>` lists the chats that wrote to the bot")
	}
	return nil
}

// ListAdapters returns the integrations on offer and which are installed.
func (c *Client) ListAdapters(ctx context.Context) ([]Adapter, error) {
	var out []Adapter
	if err := c.get(ctx, path("adapters"), nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// InstallAdapter installs an adapter. Administrators only.
func (c *Client) InstallAdapter(ctx context.Context, adapterType string) (*Adapter, error) {
	t, err := pathSegment("adapter type", adapterType)
	if err != nil {
		return nil, err
	}
	var out Adapter
	_, err = c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("adapters", t, "install"),
		Idempotent: true,
		Reversible: true,
		Note:       "costs nothing until a connection uses it",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// RemoveAdapter removes an adapter and every connection made with it, and
// returns the removed connection ids. Administrators only.
func (c *Client) RemoveAdapter(ctx context.Context, adapterType string) ([]string, error) {
	t, err := pathSegment("adapter type", adapterType)
	if err != nil {
		return nil, err
	}
	var out struct {
		Removed []string `json:"removed"`
	}
	_, err = c.mutate(ctx, Request{
		Method:     "DELETE",
		Path:       path("adapters", t),
		Idempotent: true,
		Reversible: false,
		Note:       "every connection made with it is deleted, and rules that notify through them stop",
	}, &out)
	if err != nil {
		return nil, err
	}
	return out.Removed, nil
}

// ListConnections returns the connections the caller can manage, optionally
// only one adapter's or only those covering one mailbox.
func (c *Client) ListConnections(ctx context.Context, adapterType, mailbox string) ([]Connection, error) {
	var out []Connection
	q := NewQuery().Str("adapter", strings.TrimSpace(adapterType)).Str("mailbox", strings.TrimSpace(mailbox))
	if err := c.get(ctx, path("connections"), q, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateConnection adds a destination. The credential is stored encrypted and
// never returned.
func (c *Client) CreateConnection(ctx context.Context, in ConnectionInput) (*Connection, error) {
	if err := in.validate(true); err != nil {
		return nil, err
	}
	var out Connection
	_, err := c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections"),
		Body:       in.body(true),
		Reversible: true,
		Redact:     []string{"secret"},
		Note:       "the credential is stored encrypted and never shown again",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// GetConnection returns one connection.
func (c *Client) GetConnection(ctx context.Context, id string) (*Connection, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	var out Connection
	if err := c.get(ctx, path("connections", id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateConnection renames a connection, changes its mailboxes, or replaces its
// credential (which also lifts a pause).
func (c *Client) UpdateConnection(ctx context.Context, id string, in ConnectionInput) (*Connection, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	if err := in.validate(false); err != nil {
		return nil, err
	}
	var out Connection
	_, err := c.mutate(ctx, Request{
		Method:     "PATCH",
		Path:       path("connections", id),
		Body:       in.body(false),
		Idempotent: true,
		Reversible: true,
		Redact:     []string{"secret"},
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// DeleteConnection removes a connection and its queue.
func (c *Client) DeleteConnection(ctx context.Context, id string) (*StatusResult, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	var out StatusResult
	_, err := c.mutate(ctx, Request{
		Method:     "DELETE",
		Path:       path("connections", id),
		Idempotent: true,
		Reversible: false,
		Note:       "queued notifications are dropped, and rules that notify through it stop",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// TestConnection sends a sample notification now.
func (c *Client) TestConnection(ctx context.Context, id string) (*ConnectionTestResult, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	var out ConnectionTestResult
	_, err := c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections", id, "test"),
		Reversible: false,
		Note:       "posts a sample notification to the destination now",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// PairConnection is Telegram pairing. With chatID empty it only lists the
// chats that wrote to the bot lately and changes nothing, so it runs under
// --read-only and --dry-run. With chatID it pairs that chat, which must be in
// the list.
func (c *Client) PairConnection(ctx context.Context, id, chatID string) (*PairResult, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	chatID = strings.TrimSpace(chatID)
	var out PairResult
	if chatID == "" {
		resp, err := c.Do(ctx, Request{
			Method:     "POST",
			Path:       path("connections", id, "pair"),
			Body:       map[string]any{},
			Idempotent: true,
		})
		if err != nil {
			return nil, err
		}
		if err := resp.Decode(&out); err != nil {
			return nil, err
		}
		return &out, nil
	}
	if err := checkChatID(chatID); err != nil {
		return nil, err
	}
	_, err := c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections", id, "pair"),
		Body:       map[string]any{"chatId": chatID},
		Idempotent: true,
		Reversible: true,
		Note:       "rules that notify through this connection post to this chat from now on",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// ListConnectionDeliveries returns recent notifications through a connection,
// newest first. limit 0 means the server's default of 50.
func (c *Client) ListConnectionDeliveries(ctx context.Context, id string, limit int) ([]NotifyDelivery, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	if limit < 0 || limit > 200 {
		return nil, fail.Usagef("--limit must be between 1 and 200")
	}
	var out []NotifyDelivery
	if err := c.get(ctx, path("connections", id, "deliveries"), NewQuery().Int("limit", limit), &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RetryConnectionDelivery sends one notification again now.
func (c *Client) RetryConnectionDelivery(ctx context.Context, id, deliveryID string) (*NotifyDelivery, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	d, err := pathSegment("delivery id", deliveryID)
	if err != nil {
		return nil, err
	}
	var out NotifyDelivery
	_, err = c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections", id, "deliveries", d, "retry"),
		Reversible: false,
		Note:       "posts the notification to the destination again",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// ListConnectionTickets returns the tickets a ticket connection opened, newest
// first. limit 0 means the server's default of 50.
func (c *Client) ListConnectionTickets(ctx context.Context, id string, limit int) ([]Ticket, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	if limit < 0 || limit > 200 {
		return nil, fail.Usagef("--limit must be between 1 and 200")
	}
	var out []Ticket
	if err := c.get(ctx, path("connections", id, "tickets"), NewQuery().Int("limit", limit), &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RetryConnectionTicket tries a failed ticket again now; for a linked one, it
// sends the replies that failed again. The server looks for an issue a
// failed attempt may have made first, unless its last error says that cannot
// be checked: then look in the repository before retrying.
func (c *Client) RetryConnectionTicket(ctx context.Context, id, ticketID string) (*Ticket, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	t, err := pathSegment("ticket id", ticketID)
	if err != nil {
		return nil, err
	}
	var out Ticket
	_, err = c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections", id, "tickets", t, "retry"),
		Idempotent: true,
		Reversible: false,
		Note:       "tries to open the ticket (or add its failed replies) again",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// AdoptConnection takes over a connection paused because its owner lost
// access. Administrators only.
func (c *Client) AdoptConnection(ctx context.Context, id string) (*Connection, error) {
	if err := requireID("connection", id); err != nil {
		return nil, err
	}
	var out Connection
	_, err := c.mutate(ctx, Request{
		Method:     "POST",
		Path:       path("connections", id, "adopt"),
		Idempotent: true,
		Reversible: false,
		Note:       "you become the connection's owner and it resumes",
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}
