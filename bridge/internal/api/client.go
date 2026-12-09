// Package api is the bridge's client for the cloudmail Worker's
// /imap-bridge/v1 routes (workers/routes/imap-bridge.ts).
//
// Every call carries the mail app's own address and app password (HTTP
// Basic) and the bridge key. The bridge keeps no credentials of its own
// beyond the key.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// NoRedirects is the http.Client CheckRedirect the bridge uses: a redirect
// would carry the bridge key to another address, so CLOUDMAIL_URL must be the
// deployment's own.
func NoRedirects(*http.Request, []*http.Request) error {
	return errors.New("cloudmail answered with a redirect; set CLOUDMAIL_URL to the address it redirects to")
}

// Client talks to one cloudmail deployment.
type Client struct {
	BaseURL   string
	BridgeKey string
	HTTP      *http.Client
	UserAgent string
}

// Creds is one mail app's sign-in, passed through on every call.
type Creds struct {
	Username string
	Password string
	// ClientIP is the mail app's address, so the Worker rate limits that app,
	// not the bridge.
	ClientIP string
	// Client is what the mail app said it is (IMAP ID), for "last used by".
	Client string
	// UIDValidity, when set, is the UIDVALIDITY the session holds for the
	// folder it names UIDs in. The Worker refuses the request (409) when the
	// folder was renumbered since.
	UIDValidity uint32
}

// Error is an answer the Worker refused.
type Error struct {
	Status     int
	Message    string
	RetryAfter string
}

func (e *Error) Error() string { return fmt.Sprintf("cloudmail %d: %s", e.Status, e.Message) }

// IsStatus reports whether err is an API error with this status.
func IsStatus(err error, status int) bool {
	var e *Error
	return errors.As(err, &e) && e.Status == status
}

func (c *Client) do(ctx context.Context, creds Creds, method, path string, body io.Reader, contentType string, extra map[string]string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+"/imap-bridge/v1"+path, body)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(creds.Username, creds.Password)
	req.Header.Set("X-Cloudmail-Bridge-Key", c.BridgeKey)
	if creds.ClientIP != "" {
		req.Header.Set("X-Cloudmail-Client-Ip", creds.ClientIP)
	}
	if creds.Client != "" {
		req.Header.Set("X-Cloudmail-Client", creds.Client)
	}
	if creds.UIDValidity != 0 {
		req.Header.Set("X-Imap-Uidvalidity", strconv.FormatUint(uint64(creds.UIDValidity), 10))
	}
	if c.UserAgent != "" {
		req.Header.Set("User-Agent", c.UserAgent)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		defer res.Body.Close()
		var e struct {
			Error      string `json:"error"`
			RetryAfter string `json:"retryAfter"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&e)
		if e.Error == "" {
			e.Error = res.Status
		}
		return nil, &Error{Status: res.StatusCode, Message: e.Error, RetryAfter: e.RetryAfter}
	}
	return res, nil
}

func (c *Client) json(ctx context.Context, creds Creds, method, path string, in, out any) error {
	var body io.Reader
	ct := ""
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
		ct = "application/json"
	}
	res, err := c.do(ctx, creds, method, path, body, ct, nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if out == nil {
		_, _ = io.Copy(io.Discard, res.Body)
		return nil
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func folderPath(id string) string { return "/folders/" + url.PathEscape(id) }

// Caps is what the app password may do.
type Caps struct {
	Organise bool `json:"organise"`
	Delete   bool `json:"delete"`
	Destroy  bool `json:"destroy"`
}

// Session is the answer to a sign-in.
type Session struct {
	Mailbox string `json:"mailbox"`
	Caps    Caps   `json:"caps"`
}

func (c *Client) Session(ctx context.Context, creds Creds) (*Session, error) {
	var s Session
	err := c.json(ctx, creds, "GET", "/session", nil, &s)
	return &s, err
}

// Folder is one mailbox folder as IMAP sees it.
type Folder struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	SpecialUse    *string `json:"specialUse"`
	UIDValidity   uint32  `json:"uidvalidity"`
	UIDNext       uint32  `json:"uidnext"`
	HighestModSeq uint64  `json:"highestmodseq"`
	Messages      uint32  `json:"messages"`
	Unseen        uint32  `json:"unseen"`
	Deletable     bool    `json:"deletable"`
}

func (c *Client) Folders(ctx context.Context, creds Creds) ([]Folder, error) {
	var out struct {
		Folders []Folder `json:"folders"`
	}
	err := c.json(ctx, creds, "GET", "/folders", nil, &out)
	return out.Folders, err
}

func (c *Client) CreateFolder(ctx context.Context, creds Creds, name string) error {
	return c.json(ctx, creds, "POST", "/folders", map[string]string{"name": name}, nil)
}

func (c *Client) RenameFolder(ctx context.Context, creds Creds, id, name string) error {
	return c.json(ctx, creds, "PATCH", folderPath(id), map[string]string{"name": name}, nil)
}

func (c *Client) DeleteFolder(ctx context.Context, creds Creds, id string) error {
	return c.json(ctx, creds, "DELETE", folderPath(id), nil, nil)
}

// Message is one message's IMAP identity and flags.
type Message struct {
	UID     uint32   `json:"uid"`
	EmailID string   `json:"emailId"`
	ModSeq  uint64   `json:"modseq"`
	Flags   []string `json:"flags"`
	Date    *string  `json:"date"`
	Size    *int64   `json:"size"`
}

// InternalDate is the message's filing date, or the zero time.
func (m *Message) InternalDate() time.Time {
	if m.Date == nil {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339Nano, *m.Date)
	if err != nil {
		return time.Time{}
	}
	return t
}

// Messages lists every message in a folder in UID order, paging as needed.
func (c *Client) Messages(ctx context.Context, creds Creds, folderID string) ([]Message, error) {
	var all []Message
	from := uint32(1)
	for {
		var page struct {
			Messages []Message `json:"messages"`
			HasMore  bool      `json:"hasMore"`
		}
		if err := c.json(ctx, creds, "GET", folderPath(folderID)+"/messages?from="+strconv.FormatUint(uint64(from), 10), nil, &page); err != nil {
			return nil, err
		}
		all = append(all, page.Messages...)
		if !page.HasMore || len(page.Messages) == 0 {
			return all, nil
		}
		from = page.Messages[len(page.Messages)-1].UID + 1
	}
}

// Changes is what changed in a folder since a MODSEQ.
type Changes struct {
	UIDValidity   uint32    `json:"uidvalidity"`
	HighestModSeq uint64    `json:"highestmodseq"`
	UIDNext       uint32    `json:"uidnext"`
	Changed       []Message `json:"changed"`
	Expunged      []uint32  `json:"expunged"`
	Complete      bool      `json:"complete"`
}

func (c *Client) Changes(ctx context.Context, creds Creds, folderID string, since uint64) (*Changes, error) {
	var ch Changes
	err := c.json(ctx, creds, "GET", folderPath(folderID)+"/changes?since="+strconv.FormatUint(since, 10), nil, &ch)
	return &ch, err
}

// Raw opens a message's bytes. The caller closes it.
func (c *Client) Raw(ctx context.Context, creds Creds, folderID string, uid uint32) (io.ReadCloser, int64, error) {
	res, err := c.do(ctx, creds, "GET", folderPath(folderID)+"/messages/"+strconv.FormatUint(uint64(uid), 10)+"/raw", nil, "", nil)
	if err != nil {
		return nil, 0, err
	}
	return res.Body, res.ContentLength, nil
}

// FlagChange is one STORE.
// Set is a pointer so "replace with no flags" (STORE FLAGS ()) is sent as an
// empty list, not left out.
type FlagChange struct {
	UID    uint32    `json:"uid"`
	Add    []string  `json:"add,omitempty"`
	Remove []string  `json:"remove,omitempty"`
	Set    *[]string `json:"set,omitempty"`
}

// Chunk is how many UIDs one request carries. The Worker takes up to 5,000
// and 1 MB; a mail app's "select all" in a big folder is split into several.
const Chunk = 1000

func (c *Client) StoreFlags(ctx context.Context, creds Creds, folderID string, changes []FlagChange) ([]Message, error) {
	var all []Message
	for i := 0; i < len(changes); i += Chunk {
		end := min(i+Chunk, len(changes))
		var out struct {
			Messages []Message `json:"messages"`
		}
		if err := c.json(ctx, creds, "POST", folderPath(folderID)+"/flags", map[string]any{"changes": changes[i:end]}, &out); err != nil {
			return all, err
		}
		all = append(all, out.Messages...)
	}
	return all, nil
}

// MoveResult says where each message went.
type MoveResult struct {
	Moved       []struct{ From, To uint32 } `json:"moved"`
	Refused     []uint32                    `json:"refused"`
	UIDValidity uint32                      `json:"uidvalidity"`
}

func (c *Client) Move(ctx context.Context, creds Creds, folderID string, uids []uint32, to string) (*MoveResult, error) {
	total := &MoveResult{}
	for i := 0; i < len(uids); i += Chunk {
		end := min(i+Chunk, len(uids))
		var out MoveResult
		if err := c.json(ctx, creds, "POST", folderPath(folderID)+"/move", map[string]any{"uids": uids[i:end], "to": to}, &out); err != nil {
			if len(total.Moved) == 0 {
				return nil, err
			}
			// What moved is reported; the rest counts as refused, so the
			// command answers NO and the client keeps those messages.
			total.Refused = append(total.Refused, uids[i:]...)
			return total, nil
		}
		total.Moved = append(total.Moved, out.Moved...)
		total.Refused = append(total.Refused, out.Refused...)
		total.UIDValidity = out.UIDValidity
	}
	return total, nil
}

// Expunge removes the \Deleted messages (all, or only these UIDs).
func (c *Client) Expunge(ctx context.Context, creds Creds, folderID string, only []uint32) ([]uint32, int, error) {
	type answer struct {
		Expunged []uint32 `json:"expunged"`
		Refused  int      `json:"refused"`
	}
	if only == nil {
		var out answer
		err := c.json(ctx, creds, "POST", folderPath(folderID)+"/expunge", map[string]any{}, &out)
		return out.Expunged, out.Refused, err
	}
	var gone []uint32
	refused := 0
	for i := 0; i < len(only); i += Chunk {
		end := min(i+Chunk, len(only))
		var out answer
		if err := c.json(ctx, creds, "POST", folderPath(folderID)+"/expunge", map[string]any{"uids": only[i:end]}, &out); err != nil {
			return gone, refused, err
		}
		gone = append(gone, out.Expunged...)
		refused += out.Refused
	}
	return gone, refused, nil
}

// AppendResult is the stored message's UID, when it landed in that folder.
type AppendResult struct {
	OK        bool    `json:"ok"`
	Duplicate bool    `json:"duplicate"`
	UID       *uint32 `json:"uid"`
}

// Append stores a message. copy marks it as part of a COPY, so a message
// with the same Message-ID already in the folder is not stored again when a
// client retries a COPY that failed partway.
func (c *Client) Append(ctx context.Context, creds Creds, folderID string, raw []byte, flags []string, copy bool) (*AppendResult, error) {
	headers := map[string]string{"X-Imap-Flags": strings.Join(flags, " ")}
	if copy {
		headers["X-Imap-Copy"] = "1"
	}
	res, err := c.do(ctx, creds, "POST", folderPath(folderID)+"/messages", bytes.NewReader(raw), "message/rfc822", headers)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var out AppendResult
	return &out, json.NewDecoder(res.Body).Decode(&out)
}

// TextQuery is one SEARCH text criterion.
type TextQuery struct {
	Field string `json:"field"`
	Value string `json:"value"`
}

func (c *Client) SearchText(ctx context.Context, creds Creds, folderID string, q []TextQuery) ([]uint32, error) {
	var out struct {
		UIDs []uint32 `json:"uids"`
	}
	err := c.json(ctx, creds, "POST", folderPath(folderID)+"/search", map[string]any{"text": q}, &out)
	return out.UIDs, err
}

// Wait blocks until the folder changes after `since`, or `seconds` pass.
func (c *Client) Wait(ctx context.Context, creds Creds, folderID string, since uint64, seconds int) (bool, uint64, error) {
	var out struct {
		Changed       bool   `json:"changed"`
		HighestModSeq uint64 `json:"highestmodseq"`
	}
	err := c.json(ctx, creds, "GET", fmt.Sprintf("%s/wait?since=%d&seconds=%d", folderPath(folderID), since, seconds), nil, &out)
	return out.Changed, out.HighestModSeq, err
}
