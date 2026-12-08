package api

import (
	"context"
	"encoding/json"
)

// Calendar is one of a mailbox's calendars.
type Calendar struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description string  `json:"description,omitempty"`
	Color       *string `json:"color,omitempty"`
	Timezone    string  `json:"timezone"`
	IsDefault   bool    `json:"isDefault"`
	SyncToken   int     `json:"syncToken"`
	Count       int     `json:"count"`
}

// Occurrence is one occurrence of an event inside a time window.
type Occurrence struct {
	EventID      string  `json:"event_id"`
	CalendarID   string  `json:"calendar_id"`
	Start        string  `json:"start"`
	End          string  `json:"end"`
	AllDay       bool    `json:"all_day"`
	Summary      string  `json:"summary"`
	Location     string  `json:"location,omitempty"`
	Status       *string `json:"status,omitempty"`
	Recurring    bool    `json:"recurring"`
	RecurrenceID string  `json:"recurrence_id,omitempty"`
	Modified     bool    `json:"modified,omitempty"`
}

// Contact is one address book entry.
type Contact struct {
	ID         string            `json:"id"`
	BookID     string            `json:"book_id"`
	UID        string            `json:"uid"`
	FN         string            `json:"fn"`
	GivenName  string            `json:"given_name,omitempty"`
	FamilyName string            `json:"family_name,omitempty"`
	Org        string            `json:"org,omitempty"`
	Title      string            `json:"title,omitempty"`
	Emails     []json.RawMessage `json:"emails"`
	Phones     []json.RawMessage `json:"phones"`
	Note       string            `json:"note,omitempty"`
	VCard      string            `json:"vcard,omitempty"`
}

// DirectoryEntry is a mailbox or group address on the deployment.
type DirectoryEntry struct {
	Address string `json:"address"`
	Name    string `json:"name"`
	Kind    string `json:"kind"`
}

// ListCalendars returns the mailbox's calendars.
func (c *Client) ListCalendars(ctx context.Context, mailbox string) ([]Calendar, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	var out struct {
		Calendars []Calendar `json:"calendars"`
	}
	if err := c.get(ctx, mailboxPath(mailbox, "calendars"), nil, &out); err != nil {
		return nil, err
	}
	return out.Calendars, nil
}

// CreateCalendar makes a calendar.
func (c *Client) CreateCalendar(ctx context.Context, mailbox string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "POST", Path: mailboxPath(mailbox, "calendars"), Body: body, Reversible: true})
}

// UpdateCalendar renames, recolours or re-zones a calendar.
func (c *Client) UpdateCalendar(ctx context.Context, mailbox, id string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("calendar", id); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "PATCH", Path: mailboxPath(mailbox, "calendars", id), Body: body, Idempotent: true, Reversible: true})
}

// DeleteCalendar deletes a calendar and every event in it.
func (c *Client) DeleteCalendar(ctx context.Context, mailbox, id string) error {
	if err := requireMailbox(mailbox); err != nil {
		return err
	}
	if err := requireID("calendar", id); err != nil {
		return err
	}
	_, err := c.mutateRaw(ctx, Request{Method: "DELETE", Path: mailboxPath(mailbox, "calendars", id), Idempotent: true, Note: "deletes every event in the calendar"})
	return err
}

// ListEvents returns occurrences between from and to (ISO 8601; empty for the defaults).
func (c *Client) ListEvents(ctx context.Context, mailbox, from, to string, calendars []string, limit int) ([]Occurrence, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	q := NewQuery().Str("from", from).Str("to", to).Int("limit", limit)
	for _, id := range calendars {
		q.v.Add("calendar", id)
	}
	var out struct {
		Occurrences []Occurrence `json:"occurrences"`
	}
	if err := c.get(ctx, mailboxPath(mailbox, "events"), q, &out); err != nil {
		return nil, err
	}
	return out.Occurrences, nil
}

// GetEvent returns one event with its iCalendar text.
func (c *Client) GetEvent(ctx context.Context, mailbox, id string) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("event", id); err != nil {
		return nil, err
	}
	var out json.RawMessage
	if err := c.get(ctx, mailboxPath(mailbox, "events", id), nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateEvent makes an event.
func (c *Client) CreateEvent(ctx context.Context, mailbox string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "POST", Path: mailboxPath(mailbox, "events"), Body: body, Reversible: true})
}

// UpdateEvent changes the fields given.
func (c *Client) UpdateEvent(ctx context.Context, mailbox, id string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("event", id); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "PATCH", Path: mailboxPath(mailbox, "events", id), Body: body, Idempotent: true, Reversible: true})
}

// DeleteEvent deletes an event and all its occurrences.
func (c *Client) DeleteEvent(ctx context.Context, mailbox, id string) error {
	if err := requireMailbox(mailbox); err != nil {
		return err
	}
	if err := requireID("event", id); err != nil {
		return err
	}
	_, err := c.mutateRaw(ctx, Request{Method: "DELETE", Path: mailboxPath(mailbox, "events", id), Idempotent: true})
	return err
}

// ListAddressBooks returns the mailbox's address books.
func (c *Client) ListAddressBooks(ctx context.Context, mailbox string) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	var out struct {
		AddressBooks json.RawMessage `json:"address_books"`
	}
	if err := c.get(ctx, mailboxPath(mailbox, "address-books"), nil, &out); err != nil {
		return nil, err
	}
	return out.AddressBooks, nil
}

// ListContacts searches contacts by name, organisation, address or phone.
func (c *Client) ListContacts(ctx context.Context, mailbox, query string, limit, offset int) ([]Contact, int, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, 0, err
	}
	q := NewQuery().Str("q", query).Int("limit", limit).Int("offset", offset)
	var out struct {
		Contacts []Contact `json:"contacts"`
		Total    int       `json:"total"`
	}
	if err := c.get(ctx, mailboxPath(mailbox, "contacts"), q, &out); err != nil {
		return nil, 0, err
	}
	return out.Contacts, out.Total, nil
}

// GetContact returns one contact with its vCard.
func (c *Client) GetContact(ctx context.Context, mailbox, id string) (*Contact, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("contact", id); err != nil {
		return nil, err
	}
	var out Contact
	if err := c.get(ctx, mailboxPath(mailbox, "contacts", id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CreateContact makes a contact.
func (c *Client) CreateContact(ctx context.Context, mailbox string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "POST", Path: mailboxPath(mailbox, "contacts"), Body: body, Reversible: true})
}

// UpdateContact changes the fields given.
func (c *Client) UpdateContact(ctx context.Context, mailbox, id string, body map[string]any) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("contact", id); err != nil {
		return nil, err
	}
	return c.mutateRaw(ctx, Request{Method: "PATCH", Path: mailboxPath(mailbox, "contacts", id), Body: body, Idempotent: true, Reversible: true})
}

// DeleteContact deletes a contact.
func (c *Client) DeleteContact(ctx context.Context, mailbox, id string) error {
	if err := requireMailbox(mailbox); err != nil {
		return err
	}
	if err := requireID("contact", id); err != nil {
		return err
	}
	_, err := c.mutateRaw(ctx, Request{Method: "DELETE", Path: mailboxPath(mailbox, "contacts", id), Idempotent: true})
	return err
}

// SearchDirectory lists the deployment's mailboxes and group addresses.
func (c *Client) SearchDirectory(ctx context.Context, mailbox, query string, limit int) ([]DirectoryEntry, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	var out struct {
		Entries []DirectoryEntry `json:"entries"`
	}
	if err := c.get(ctx, mailboxPath(mailbox, "directory"), NewQuery().Str("q", query).Int("limit", limit), &out); err != nil {
		return nil, err
	}
	return out.Entries, nil
}

// SendEventInvitations mails the attendees a REQUEST, or a cancellation.
func (c *Client) SendEventInvitations(ctx context.Context, mailbox, id string, cancel bool) (json.RawMessage, error) {
	if err := requireMailbox(mailbox); err != nil {
		return nil, err
	}
	if err := requireID("event", id); err != nil {
		return nil, err
	}
	note := "mails every attendee an invitation"
	if cancel {
		note = "mails every attendee a cancellation"
	}
	return c.mutateRaw(ctx, Request{Method: "POST", Path: mailboxPath(mailbox, "events", id, "invite"), Body: map[string]any{"cancel": cancel}, Note: note})
}
