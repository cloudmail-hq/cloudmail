// Package imapsrv is the IMAP side of the bridge: a go-imap v2 server whose
// sessions are backed by the cloudmail Worker's /imap-bridge/v1 API.
//
// Each connection keeps its own view of the selected folder: the UIDs in
// order (sequence number = index + 1), each message's flags, and the folder's
// HIGHESTMODSEQ. Before every command (Poll) and while IDLE it asks the
// Worker what changed since that MODSEQ and turns the answer into EXPUNGE,
// EXISTS and FETCH FLAGS responses, the way RFC 3501 says a server must.
//
// Nothing is cached across connections, and no mail is stored here.
package imapsrv

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/cloudmail-hq/cloudmail/bridge/internal/api"
)

// Options configures the IMAP side.
type Options struct {
	API *api.Client
	// Logger for errors. Never logs passwords or mail.
	Logger *log.Logger
	// IdleWait is how long one wait call to the Worker runs, in seconds.
	IdleWait int
	// FetchCache is how many message bodies one session keeps in memory.
	FetchCache int
}

// NewSession makes the session for one connection.
func NewSession(opts *Options, conn *imapserver.Conn) *Session {
	remote := ""
	if conn != nil {
		if addr := conn.NetConn().RemoteAddr(); addr != nil {
			remote = addr.String()
			if i := strings.LastIndexByte(remote, ':'); i > 0 {
				remote = strings.Trim(remote[:i], "[]")
			}
		}
	}
	return &Session{opts: opts, conn: conn, remote: remote, cache: newBodyCache(opts.FetchCache)}
}

// Session is one client connection.
type Session struct {
	opts   *Options
	conn   *imapserver.Conn
	remote string

	creds   api.Creds
	session *api.Session

	mu       sync.Mutex
	selected *selection
	cache    *bodyCache
}

var _ imapserver.SessionIMAP4rev2 = (*Session)(nil)

type selection struct {
	folder   api.Folder
	readOnly bool
	modseq   uint64
	// uids in ascending order; sequence number = index + 1
	uids  []uint32
	flags map[uint32][]imap.Flag
	msgs  map[uint32]api.Message
}

func (s *selection) seqOf(uid uint32) uint32 {
	i := sort.Search(len(s.uids), func(i int) bool { return s.uids[i] >= uid })
	if i < len(s.uids) && s.uids[i] == uid {
		return uint32(i + 1)
	}
	return 0
}

// held is the session's credentials plus the UIDVALIDITY it holds for the
// selected folder, for requests that name messages by UID.
func (s *Session) held(sel *selection) api.Creds {
	c := s.creds
	c.UIDValidity = sel.folder.UIDValidity
	return c
}

// errClosing is what a command answers once bye has closed the connection.
// go-imap turns a returned *imap.Error into a tagged reply, and RFC 3501
// allows BYE only untagged, so a BYE is never returned as an error: bye()
// sends it untagged and closes the connection, and the tagged NO that follows
// has nowhere to go.
var errClosing = &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "Closing"}

// bye ends the session with an untagged BYE and closes the connection, so the
// mail app reconnects and syncs again.
func (s *Session) bye(text string) error {
	if s.conn != nil {
		_ = s.conn.Bye(text)
	}
	return errClosing
}

// byeErr marks errFor's answers that must end the session.
type byeErr struct{ text string }

func (b *byeErr) Error() string { return b.text }

// fail turns an error from errFor into what a command returns: a BYE ends the
// session, anything else is the command's NO.
func (s *Session) fail(err error) error {
	var b *byeErr
	if errors.As(err, &b) {
		return s.bye(b.text)
	}
	return err
}

func (s *Session) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 60*time.Second)
}

// errFor turns a Worker answer into an IMAP NO or BYE.
func errFor(err error) error {
	var e *api.Error
	if errors.As(err, &e) {
		switch e.Status {
		case 401:
			return imapserver.ErrAuthFailed
		case 403:
			return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNoPerm, Text: e.Message}
		case 404:
			return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNonExistent, Text: "No such mailbox or message"}
		case 409:
			if strings.Contains(e.Message, "renumbered") {
				return &byeErr{text: "This folder was renumbered; reconnect to sync it again"}
			}
			return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeAlreadyExists, Text: e.Message}
		case 413:
			return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTooBig, Text: e.Message}
		case 429, 503:
			return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: e.Message}
		}
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeServerBug, Text: e.Message}
	}
	return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "The mail server can't be reached. Try again shortly."}
}

func (s *Session) logf(format string, args ...any) {
	if s.opts.Logger != nil {
		s.opts.Logger.Printf(format, args...)
	}
}

func (s *Session) Close() error {
	s.mu.Lock()
	s.selected = nil
	s.mu.Unlock()
	return nil
}

// Login checks the address and app password with the Worker.
func (s *Session) Login(username, password string) error {
	creds := api.Creds{Username: username, Password: password, ClientIP: s.remote}
	ctx, cancel := s.ctx()
	defer cancel()
	sess, err := s.opts.API.Session(ctx, creds)
	if err != nil {
		if api.IsStatus(err, 401) || api.IsStatus(err, 403) {
			return imapserver.ErrAuthFailed
		}
		return s.fail(errFor(err))
	}
	s.creds = creds
	s.session = sess
	return nil
}

// ── Folders ─────────────────────────────────────────────────────────

func (s *Session) folders() ([]api.Folder, error) {
	ctx, cancel := s.ctx()
	defer cancel()
	f, err := s.opts.API.Folders(ctx, s.creds)
	if err != nil {
		return nil, s.fail(errFor(err))
	}
	return f, nil
}

func (s *Session) folderByName(name string) (*api.Folder, error) {
	list, err := s.folders()
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].Name == name || (strings.EqualFold(name, "INBOX") && list[i].ID == "inbox") {
			return &list[i], nil
		}
	}
	return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNonExistent, Text: "No such mailbox"}
}

func attrsOf(f *api.Folder) []imap.MailboxAttr {
	attrs := []imap.MailboxAttr{imap.MailboxAttrHasNoChildren}
	if f.SpecialUse != nil {
		attrs = append(attrs, imap.MailboxAttr(*f.SpecialUse))
	}
	return attrs
}

func (s *Session) List(w *imapserver.ListWriter, ref string, patterns []string, options *imap.ListOptions) error {
	if len(patterns) == 0 {
		return w.WriteList(&imap.ListData{Attrs: []imap.MailboxAttr{imap.MailboxAttrNoSelect}, Delim: '/', Mailbox: ""})
	}
	list, err := s.folders()
	if err != nil {
		return err
	}
	for i := range list {
		f := &list[i]
		match := false
		for _, p := range patterns {
			if imapserver.MatchList(f.Name, '/', ref, p) {
				match = true
				break
			}
		}
		if !match {
			continue
		}
		data := &imap.ListData{Attrs: attrsOf(f), Delim: '/', Mailbox: f.Name}
		if options != nil && options.SelectSubscribed {
			data.Attrs = append(data.Attrs, imap.MailboxAttrSubscribed)
		}
		if options != nil && options.ReturnStatus != nil {
			data.Status = statusOf(f, options.ReturnStatus)
		}
		if err := w.WriteList(data); err != nil {
			return err
		}
	}
	return nil
}

func statusOf(f *api.Folder, options *imap.StatusOptions) *imap.StatusData {
	data := &imap.StatusData{Mailbox: f.Name}
	if options.NumMessages {
		n := f.Messages
		data.NumMessages = &n
	}
	if options.UIDNext {
		data.UIDNext = imap.UID(f.UIDNext)
	}
	if options.UIDValidity {
		data.UIDValidity = f.UIDValidity
	}
	if options.NumUnseen {
		n := f.Unseen
		data.NumUnseen = &n
	}
	if options.NumRecent {
		zero := uint32(0)
		data.NumRecent = &zero
	}
	if options.HighestModSeq {
		data.HighestModSeq = f.HighestModSeq
	}
	return data
}

func (s *Session) Status(mailbox string, options *imap.StatusOptions) (*imap.StatusData, error) {
	f, err := s.folderByName(mailbox)
	if err != nil {
		return nil, err
	}
	return statusOf(f, options), nil
}

func (s *Session) Create(mailbox string, options *imap.CreateOptions) error {
	if strings.ContainsRune(mailbox, '/') {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeCannot, Text: "Folders can't be nested"}
	}
	ctx, cancel := s.ctx()
	defer cancel()
	if err := s.opts.API.CreateFolder(ctx, s.creds, mailbox); err != nil {
		return s.fail(errFor(err))
	}
	return nil
}

func (s *Session) Delete(mailbox string) error {
	f, err := s.folderByName(mailbox)
	if err != nil {
		return err
	}
	if !f.Deletable {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeCannot, Text: "Built-in folders can't be deleted"}
	}
	ctx, cancel := s.ctx()
	defer cancel()
	if err := s.opts.API.DeleteFolder(ctx, s.creds, f.ID); err != nil {
		return s.fail(errFor(err))
	}
	return nil
}

func (s *Session) Rename(mailbox, newName string, options *imap.RenameOptions) error {
	f, err := s.folderByName(mailbox)
	if err != nil {
		return err
	}
	if !f.Deletable {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeCannot, Text: "Built-in folders can't be renamed"}
	}
	ctx, cancel := s.ctx()
	defer cancel()
	if err := s.opts.API.RenameFolder(ctx, s.creds, f.ID, newName); err != nil {
		return s.fail(errFor(err))
	}
	return nil
}

// Every folder is always subscribed: there is nothing to hide.
func (s *Session) Subscribe(mailbox string) error   { return nil }
func (s *Session) Unsubscribe(mailbox string) error { return nil }

func (s *Session) Namespace() (*imap.NamespaceData, error) {
	return &imap.NamespaceData{Personal: []imap.NamespaceDescriptor{{Prefix: "", Delim: '/'}}}, nil
}

// ── Selecting ───────────────────────────────────────────────────────

var mailboxFlags = []imap.Flag{imap.FlagSeen, imap.FlagAnswered, imap.FlagFlagged, imap.FlagDeleted, imap.FlagDraft}

func (s *Session) Select(mailbox string, options *imap.SelectOptions) (*imap.SelectData, error) {
	f, err := s.folderByName(mailbox)
	if err != nil {
		return nil, err
	}
	ctx, cancel := s.ctx()
	defer cancel()
	msgs, err := s.opts.API.Messages(ctx, s.creds, f.ID)
	if err != nil {
		return nil, s.fail(errFor(err))
	}
	sel := &selection{
		folder:   *f,
		readOnly: (options != nil && options.ReadOnly) || !s.session.Caps.Organise,
		modseq:   f.HighestModSeq,
		flags:    make(map[uint32][]imap.Flag, len(msgs)),
		msgs:     make(map[uint32]api.Message, len(msgs)),
	}
	var firstUnseen uint32
	for i, m := range msgs {
		sel.uids = append(sel.uids, m.UID)
		sel.flags[m.UID] = toFlags(m.Flags)
		sel.msgs[m.UID] = m
		if firstUnseen == 0 && !hasFlag(m.Flags, `\Seen`) {
			firstUnseen = uint32(i + 1)
		}
	}
	// A listing taken after the folder state may show changes beyond it;
	// the next poll repeats them harmlessly.
	s.mu.Lock()
	s.selected = sel
	s.mu.Unlock()
	s.cache.reset()

	permanent := append([]imap.Flag{}, mailboxFlags...)
	permanent = append(permanent, imap.FlagWildcard)
	if sel.readOnly || !s.session.Caps.Organise {
		permanent = nil
	}
	return &imap.SelectData{
		// Read-only when the client asked (EXAMINE) or the app password can't
		// change mail: the tagged answer then says READ-ONLY.
		ReadOnly:          sel.readOnly || !s.session.Caps.Organise,
		Flags:             mailboxFlags,
		PermanentFlags:    permanent,
		NumMessages:       uint32(len(sel.uids)),
		FirstUnseenSeqNum: firstUnseen,
		UIDNext:           imap.UID(f.UIDNext),
		UIDValidity:       f.UIDValidity,
	}, nil
}

func (s *Session) Unselect() error {
	s.mu.Lock()
	s.selected = nil
	s.mu.Unlock()
	s.cache.reset()
	return nil
}

func (s *Session) sel() (*selection, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.selected == nil {
		return nil, &imap.Error{Type: imap.StatusResponseTypeBad, Text: "No mailbox selected"}
	}
	return s.selected, nil
}

// ── Updates (Poll, IDLE) ────────────────────────────────────────────

// refresh asks the Worker what changed and writes it to the client.
func (s *Session) refresh(w *imapserver.UpdateWriter, allowExpunge bool) error {
	s.mu.Lock()
	sel := s.selected
	s.mu.Unlock()
	if sel == nil {
		return nil
	}
	ctx, cancel := s.ctx()
	defer cancel()
	ch, err := s.opts.API.Changes(ctx, s.creds, sel.folder.ID, s.modseqOf(sel))
	if err != nil {
		if api.IsStatus(err, 404) {
			return s.bye("This folder is gone")
		}
		if api.IsStatus(err, 401) {
			return s.bye("Sign in again")
		}
		// A failed check must not end the command; the next one retries.
		s.logf("changes for %s failed: %v", sel.folder.ID, err)
		return nil
	}
	if ch.UIDValidity != sel.folder.UIDValidity {
		return s.bye("This folder was recreated; reconnect")
	}
	if !ch.Complete {
		return s.bye("Too many changes; reconnect to resync")
	}
	return s.apply(w, sel, ch, allowExpunge)
}

func (s *Session) apply(w *imapserver.UpdateWriter, sel *selection, ch *api.Changes, allowExpunge bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.selected != sel {
		return nil
	}
	if allowExpunge && len(ch.Expunged) > 0 {
		// Highest first, so earlier sequence numbers stay right.
		gone := append([]uint32(nil), ch.Expunged...)
		sort.Slice(gone, func(i, j int) bool { return gone[i] > gone[j] })
		for _, uid := range gone {
			seq := sel.seqOf(uid)
			if seq == 0 {
				continue
			}
			sel.uids = append(sel.uids[:seq-1], sel.uids[seq:]...)
			delete(sel.flags, uid)
			delete(sel.msgs, uid)
			s.cache.drop(uid)
			if err := w.WriteExpunge(seq); err != nil {
				return err
			}
		}
	}
	added := false
	var flagUpdates []api.Message
	for _, m := range ch.Changed {
		if sel.seqOf(m.UID) == 0 {
			// New UIDs are always above every known one.
			if len(sel.uids) == 0 || m.UID > sel.uids[len(sel.uids)-1] {
				sel.uids = append(sel.uids, m.UID)
				sel.flags[m.UID] = toFlags(m.Flags)
				sel.msgs[m.UID] = m
				added = true
			}
			continue
		}
		old := sel.flags[m.UID]
		next := toFlags(m.Flags)
		sel.msgs[m.UID] = m
		if !sameFlags(old, next) {
			sel.flags[m.UID] = next
			flagUpdates = append(flagUpdates, m)
		}
	}
	if added {
		if err := w.WriteNumMessages(uint32(len(sel.uids))); err != nil {
			return err
		}
	}
	for _, m := range flagUpdates {
		if err := w.WriteMessageFlags(sel.seqOf(m.UID), imap.UID(m.UID), sel.flags[m.UID]); err != nil {
			return err
		}
	}
	// Expunges held back (during FETCH, STORE, SEARCH) are reported next
	// time: keep the old MODSEQ so they come again.
	if allowExpunge || len(ch.Expunged) == 0 {
		sel.modseq = ch.HighestModSeq
	}
	return nil
}

func (s *Session) modseqOf(sel *selection) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return sel.modseq
}

func (s *Session) Poll(w *imapserver.UpdateWriter, allowExpunge bool) error {
	return s.refresh(w, allowExpunge)
}

// Idle waits on the Worker's change signal and reports changes as they come.
func (s *Session) Idle(w *imapserver.UpdateWriter, stop <-chan struct{}) error {
	if err := s.refresh(w, true); err != nil {
		return err
	}
	wait := s.opts.IdleWait
	if wait <= 0 {
		wait = 240
	}
	for {
		s.mu.Lock()
		sel := s.selected
		s.mu.Unlock()
		if sel == nil {
			<-stop
			return nil
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		var changed bool
		var err error
		since := s.modseqOf(sel)
		go func() {
			defer close(done)
			changed, _, err = s.opts.API.Wait(ctx, s.creds, sel.folder.ID, since, wait)
		}()
		select {
		case <-stop:
			cancel()
			<-done
			return nil
		case <-done:
			cancel()
		}
		if err != nil {
			if api.IsStatus(err, 401) {
				return s.bye("Sign in again")
			}
			if api.IsStatus(err, 404) {
				return s.bye("This folder is gone")
			}
			// Back off briefly and keep idling.
			select {
			case <-stop:
				return nil
			case <-time.After(10 * time.Second):
			}
			continue
		}
		if changed {
			before := s.modseqOf(sel)
			if err := s.refresh(w, true); err != nil {
				return err
			}
			// The wait said "changed" but the change check could not run: pause
			// rather than ask again at once.
			if s.modseqOf(sel) == before {
				select {
				case <-stop:
					return nil
				case <-time.After(10 * time.Second):
				}
			}
		}
	}
}

// ── Messages ────────────────────────────────────────────────────────

// resolve turns a sequence or UID set into UIDs the session knows, in order.
func (sel *selection) resolve(numSet imap.NumSet) []uint32 {
	var out []uint32
	switch set := numSet.(type) {
	case imap.SeqSet:
		max := uint32(len(sel.uids))
		for _, r := range set {
			start, stop := r.Start, r.Stop
			if start == 0 {
				start = max
			}
			if stop == 0 {
				stop = max
			}
			if start > stop {
				start, stop = stop, start
			}
			for seq := start; seq <= stop && seq <= max; seq++ {
				if seq >= 1 {
					out = append(out, sel.uids[seq-1])
				}
			}
		}
	case imap.UIDSet:
		var maxUID uint32
		if n := len(sel.uids); n > 0 {
			maxUID = sel.uids[n-1]
		}
		for _, r := range set {
			start, stop := uint32(r.Start), uint32(r.Stop)
			if start == 0 {
				start = maxUID
			}
			if stop == 0 {
				stop = maxUID
			}
			if start > stop {
				start, stop = stop, start
			}
			i := sort.Search(len(sel.uids), func(i int) bool { return sel.uids[i] >= start })
			for ; i < len(sel.uids) && sel.uids[i] <= stop; i++ {
				out = append(out, sel.uids[i])
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return dedupe(out)
}

func dedupe(in []uint32) []uint32 {
	if len(in) < 2 {
		return in
	}
	out := in[:1]
	for _, v := range in[1:] {
		if v != out[len(out)-1] {
			out = append(out, v)
		}
	}
	return out
}

func needsBody(o *imap.FetchOptions) bool {
	return o.Envelope || o.BodyStructure != nil || len(o.BodySection) > 0 || len(o.BinarySection) > 0 || len(o.BinarySectionSize) > 0
}

func (s *Session) body(folderID string, uid uint32) ([]byte, error) {
	if b := s.cache.get(uid); b != nil {
		return b, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	creds := s.creds
	s.mu.Lock()
	if s.selected != nil && s.selected.folder.ID == folderID {
		creds.UIDValidity = s.selected.folder.UIDValidity
	}
	s.mu.Unlock()
	rc, _, err := s.opts.API.Raw(ctx, creds, folderID, uid)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b, err := io.ReadAll(io.LimitReader(rc, 64<<20))
	if err != nil {
		return nil, err
	}
	s.cache.put(uid, b)
	return b, nil
}

func (s *Session) Fetch(w *imapserver.FetchWriter, numSet imap.NumSet, options *imap.FetchOptions) error {
	sel, err := s.sel()
	if err != nil {
		return err
	}
	s.mu.Lock()
	uids := sel.resolve(numSet)
	s.mu.Unlock()

	markSeen := false
	if !sel.readOnly && s.session.Caps.Organise {
		for _, bs := range options.BodySection {
			if !bs.Peek {
				markSeen = true
				break
			}
		}
	}
	var toSeen []api.FlagChange
	for _, uid := range uids {
		s.mu.Lock()
		seq := sel.seqOf(uid)
		msg := sel.msgs[uid]
		flags := sel.flags[uid]
		s.mu.Unlock()
		if seq == 0 {
			continue
		}
		var buf []byte
		if needsBody(options) || (options.RFC822Size && msg.Size == nil) {
			buf, err = s.body(sel.folder.ID, uid)
			if err != nil {
				if api.IsStatus(err, 404) {
					continue
				}
				return s.fail(errFor(err))
			}
		}
		// A non-PEEK body fetch marks the message read. It is stored first and
		// reported only once stored, so the client never shows a state the
		// server doesn't have.
		if markSeen && !hasImapFlag(flags, imap.FlagSeen) {
			ctx, cancel := s.ctx()
			stored, err := s.opts.API.StoreFlags(ctx, s.held(sel), sel.folder.ID, []api.FlagChange{{UID: uid, Add: []string{`\Seen`}}})
			cancel()
			if err != nil {
				if api.IsStatus(err, 409) {
					return s.fail(errFor(err))
				}
				s.logf("mark seen failed: %v", err)
			} else if len(stored) == 1 {
				flags = toFlags(stored[0].Flags)
				s.mu.Lock()
				sel.flags[uid] = flags
				sel.msgs[uid] = stored[0]
				s.mu.Unlock()
				toSeen = append(toSeen, api.FlagChange{UID: uid})
			}
		}
		rw := w.CreateMessage(seq)
		rw.WriteUID(imap.UID(uid))
		if options.Flags || len(toSeen) > 0 && toSeen[len(toSeen)-1].UID == uid {
			rw.WriteFlags(flags)
		}
		if options.InternalDate {
			t := msg.InternalDate()
			if t.IsZero() {
				t = time.Unix(0, 0)
			}
			rw.WriteInternalDate(t)
		}
		if options.RFC822Size {
			if buf != nil {
				rw.WriteRFC822Size(int64(len(buf)))
			} else {
				rw.WriteRFC822Size(*msg.Size)
			}
		}
		if options.Envelope {
			rw.WriteEnvelope(envelopeOf(buf))
		}
		if options.BodyStructure != nil {
			rw.WriteBodyStructure(imapserver.ExtractBodyStructure(bytes.NewReader(buf)))
		}
		for _, bs := range options.BodySection {
			part := imapserver.ExtractBodySection(bytes.NewReader(buf), bs)
			wc := rw.WriteBodySection(bs, int64(len(part)))
			_, werr := wc.Write(part)
			cerr := wc.Close()
			if werr != nil {
				return werr
			}
			if cerr != nil {
				return cerr
			}
		}
		for _, bs := range options.BinarySection {
			part := imapserver.ExtractBinarySection(bytes.NewReader(buf), bs)
			wc := rw.WriteBinarySection(bs, int64(len(part)))
			_, werr := wc.Write(part)
			cerr := wc.Close()
			if werr != nil {
				return werr
			}
			if cerr != nil {
				return cerr
			}
		}
		for _, bss := range options.BinarySectionSize {
			rw.WriteBinarySectionSize(bss, imapserver.ExtractBinarySectionSize(bytes.NewReader(buf), bss))
		}
		if err := rw.Close(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) Store(w *imapserver.FetchWriter, numSet imap.NumSet, flags *imap.StoreFlags, options *imap.StoreOptions) error {
	sel, err := s.sel()
	if err != nil {
		return err
	}
	if sel.readOnly {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeCannot, Text: "The mailbox is read-only"}
	}
	if !s.session.Caps.Organise {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNoPerm, Text: "This app password may not change flags"}
	}
	s.mu.Lock()
	uids := sel.resolve(numSet)
	s.mu.Unlock()
	if len(uids) == 0 {
		return nil
	}
	names := make([]string, 0, len(flags.Flags))
	for _, f := range flags.Flags {
		names = append(names, string(f))
	}
	changes := make([]api.FlagChange, 0, len(uids))
	for _, uid := range uids {
		c := api.FlagChange{UID: uid}
		switch flags.Op {
		case imap.StoreFlagsSet:
			set := names
			if set == nil {
				set = []string{}
			}
			c.Set = &set
		case imap.StoreFlagsAdd:
			c.Add = names
		case imap.StoreFlagsDel:
			c.Remove = names
		}
		changes = append(changes, c)
	}
	ctx, cancel := s.ctx()
	defer cancel()
	result, err := s.opts.API.StoreFlags(ctx, s.held(sel), sel.folder.ID, changes)
	if err != nil {
		return s.fail(errFor(err))
	}
	s.mu.Lock()
	for _, m := range result {
		sel.flags[m.UID] = toFlags(m.Flags)
		sel.msgs[m.UID] = m
	}
	s.mu.Unlock()
	if flags.Silent {
		return nil
	}
	for _, m := range result {
		s.mu.Lock()
		seq := sel.seqOf(m.UID)
		f := sel.flags[m.UID]
		s.mu.Unlock()
		if seq == 0 {
			continue
		}
		rw := w.CreateMessage(seq)
		rw.WriteUID(imap.UID(m.UID))
		rw.WriteFlags(f)
		if err := rw.Close(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) Expunge(w *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
	sel, err := s.sel()
	if err != nil {
		return err
	}
	if sel.readOnly {
		return nil
	}
	var only []uint32
	if uids != nil {
		s.mu.Lock()
		only = sel.resolve(*uids)
		s.mu.Unlock()
		if len(only) == 0 {
			return nil
		}
	}
	ctx, cancel := s.ctx()
	defer cancel()
	gone, refused, err := s.opts.API.Expunge(ctx, s.held(sel), sel.folder.ID, only)
	if err != nil {
		return s.fail(errFor(err))
	}
	if err := s.writeExpunged(sel, gone, w.WriteExpunge); err != nil {
		return err
	}
	if refused > 0 {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeNoPerm, Text: "This app password may not delete some of these messages"}
	}
	return nil
}

// writeExpunged removes UIDs from the view, highest first, and reports each.
func (s *Session) writeExpunged(sel *selection, gone []uint32, write func(uint32) error) error {
	sorted := append([]uint32(nil), gone...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] > sorted[j] })
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, uid := range sorted {
		seq := sel.seqOf(uid)
		if seq == 0 {
			continue
		}
		sel.uids = append(sel.uids[:seq-1], sel.uids[seq:]...)
		delete(sel.flags, uid)
		delete(sel.msgs, uid)
		s.cache.drop(uid)
		if err := write(seq); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) Move(w *imapserver.MoveWriter, numSet imap.NumSet, dest string) error {
	sel, err := s.sel()
	if err != nil {
		return err
	}
	target, err := s.folderByName(dest)
	if err != nil {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTryCreate, Text: "No such mailbox"}
	}
	s.mu.Lock()
	uids := sel.resolve(numSet)
	s.mu.Unlock()
	if len(uids) == 0 {
		return nil
	}
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.opts.API.Move(ctx, s.held(sel), sel.folder.ID, uids, target.ID)
	if err != nil {
		return s.fail(errFor(err))
	}
	if len(res.Moved) > 0 {
		var src, dst imap.UIDSet
		gone := make([]uint32, 0, len(res.Moved))
		for _, m := range res.Moved {
			src.AddNum(imap.UID(m.From))
			dst.AddNum(imap.UID(m.To))
			gone = append(gone, m.From)
		}
		if err := w.WriteCopyData(&imap.CopyData{UIDValidity: res.UIDValidity, SourceUIDs: src, DestUIDs: dst}); err != nil {
			return err
		}
		if err := s.writeExpunged(sel, gone, w.WriteExpunge); err != nil {
			return err
		}
	}
	if len(res.Refused) > 0 {
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeCannot, Text: "Some messages can't be moved there"}
	}
	return nil
}

// Copy stores a copy of each message in another folder. The app keeps one
// copy of a message, so a copy is the original bytes appended again.
func (s *Session) Copy(numSet imap.NumSet, dest string) (*imap.CopyData, error) {
	sel, err := s.sel()
	if err != nil {
		return nil, err
	}
	target, err := s.folderByName(dest)
	if err != nil {
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTryCreate, Text: "No such mailbox"}
	}
	if target.ID == sel.folder.ID {
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Text: "Source and destination are the same"}
	}
	s.mu.Lock()
	uids := sel.resolve(numSet)
	s.mu.Unlock()
	data := &imap.CopyData{UIDValidity: target.UIDValidity}
	for _, uid := range uids {
		buf, err := s.body(sel.folder.ID, uid)
		if err != nil {
			return nil, s.fail(errFor(err))
		}
		s.mu.Lock()
		flags := flagNames(sel.flags[uid])
		s.mu.Unlock()
		ctx, cancel := s.ctx()
		res, err := s.opts.API.Append(ctx, s.creds, target.ID, buf, flags, true)
		cancel()
		if err != nil {
			return nil, s.fail(errFor(err))
		}
		if res.UID != nil {
			data.SourceUIDs.AddNum(imap.UID(uid))
			data.DestUIDs.AddNum(imap.UID(*res.UID))
		}
	}
	return data, nil
}

func (s *Session) Append(mailbox string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	f, err := s.folderByName(mailbox)
	if err != nil {
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTryCreate, Text: "No such mailbox"}
	}
	buf, err := io.ReadAll(io.LimitReader(r, 25<<20+1))
	if err != nil {
		return nil, err
	}
	if len(buf) > 25<<20 {
		return nil, &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeTooBig, Text: "Messages can be 25 MB at most"}
	}
	var flags []string
	if options != nil {
		flags = flagNames(options.Flags)
	}
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.opts.API.Append(ctx, s.creds, f.ID, buf, flags, false)
	if err != nil {
		return nil, s.fail(errFor(err))
	}
	data := &imap.AppendData{UIDValidity: f.UIDValidity}
	if res.UID != nil {
		data.UID = imap.UID(*res.UID)
	}
	return data, nil
}

func (s *Session) Search(kind imapserver.NumKind, criteria *imap.SearchCriteria, options *imap.SearchOptions) (*imap.SearchData, error) {
	sel, err := s.sel()
	if err != nil {
		return nil, err
	}
	m := &matcher{s: s, sel: sel, text: map[string]map[uint32]bool{}}
	s.mu.Lock()
	uids := append([]uint32(nil), sel.uids...)
	s.mu.Unlock()
	data := &imap.SearchData{}
	var seqSet imap.SeqSet
	var uidSet imap.UIDSet
	for _, uid := range uids {
		ok, err := m.match(uid, criteria)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		s.mu.Lock()
		seq := sel.seqOf(uid)
		s.mu.Unlock()
		num := uid
		if kind == imapserver.NumKindSeq {
			num = seq
			seqSet.AddNum(seq)
		} else {
			uidSet.AddNum(imap.UID(uid))
		}
		if data.Min == 0 || num < data.Min {
			data.Min = num
		}
		if num > data.Max {
			data.Max = num
		}
		data.Count++
	}
	if kind == imapserver.NumKindSeq {
		data.All = seqSet
	} else {
		data.All = uidSet
	}
	return data, nil
}

// ── Flags ───────────────────────────────────────────────────────────

func toFlags(names []string) []imap.Flag {
	out := make([]imap.Flag, 0, len(names))
	for _, n := range names {
		out = append(out, imap.Flag(n))
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func flagNames(flags []imap.Flag) []string {
	out := make([]string, 0, len(flags))
	for _, f := range flags {
		out = append(out, string(f))
	}
	return out
}

func hasFlag(names []string, flag string) bool {
	for _, n := range names {
		if strings.EqualFold(n, flag) {
			return true
		}
	}
	return false
}

func hasImapFlag(flags []imap.Flag, flag imap.Flag) bool {
	for _, f := range flags {
		if strings.EqualFold(string(f), string(flag)) {
			return true
		}
	}
	return false
}

func sameFlags(a, b []imap.Flag) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// String for logs.
func (s *Session) String() string {
	return fmt.Sprintf("session(%s)", s.creds.Username)
}
