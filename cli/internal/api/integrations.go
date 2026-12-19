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
// connections (one configured destination, used by a rule's notify action).

// AdapterTypes are the adapters this CLI knows, in the server's order. The
// server is the authority: a newer deployment may offer more, so the CLI never
// refuses a type that is not listed here.
var AdapterTypes = []string{"discord", "slack", "telegram", "teams", "ntfy"}

// AdapterCredentials says, in one line each, what credential an adapter takes.
var AdapterCredentials = map[string]string{
	"discord":  "the channel's webhook URL (https://discord.com/api/webhooks/…)",
	"slack":    "an incoming webhook URL (https://hooks.slack.com/services/…)",
	"telegram": "the bot token from @BotFather (123456789:AA…); then pair a chat",
	"teams":    "the channel's Workflows URL (…logic.azure.com or …powerplatform.com)",
	"ntfy":     "the topic URL (https://ntfy.sh/a-long-random-name), with ?auth=… for a protected topic",
}

// TelegramChatIDPattern is a Telegram user or group id (negative for groups),
// or a public channel's @name: what the server accepts as options.chatId.
var TelegramChatIDPattern = regexp.MustCompile(`^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$`)

// Adapter is one integration the deployment offers.
type Adapter struct {
	Type        string `json:"type"`
	Label       string `json:"label"`
	Description string `json:"description"`
	SecretLabel string `json:"secretLabel"`
	SecretHelp  string `json:"secretHelp"`
	Installed   bool   `json:"installed"`
	// NeedsPairing is set for Telegram: a connection sends nothing until a
	// chat is paired with `connection pair`.
	NeedsPairing bool `json:"needsPairing,omitempty"`
}

// ConnectionOptions are a connection's settings that are not secret. Telegram
// keeps the paired chat here; other adapters have none.
type ConnectionOptions struct {
	ChatID   string `json:"chatId,omitempty"`
	ChatName string `json:"chatName,omitempty"`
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

// ConnectionTestResult is the answer to sending a sample notification.
type ConnectionTestResult struct {
	OK     bool    `json:"ok"`
	Status *int    `json:"status"`
	Error  *string `json:"error"`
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
	if in.ChatID != "" {
		b["options"] = map[string]any{"chatId": in.ChatID}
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
	if !create {
		if in.Name == "" && !in.AllMailboxes && len(in.Mailboxes) == 0 && in.Secret == "" {
			return fail.Usagef("nothing to change").
				WithRemediation("pass --name, --mailbox, --all-mailboxes or a new credential")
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
