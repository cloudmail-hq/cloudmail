package imapsrv

import (
	"bufio"
	"bytes"
	"context"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-message/textproto"

	"github.com/cloudmail-hq/cloudmail/bridge/internal/api"
)

// matcher answers SEARCH. Flags, UIDs, sequence numbers, dates and sizes are
// matched here from the session's view. TEXT, BODY, SUBJECT, FROM and TO go
// to the Worker's full-text index once per criterion. Other headers and
// SENTSINCE/SENTBEFORE read the message, which is slow on a big folder, but
// mail apps rarely send them.
type matcher struct {
	s    *Session
	sel  *selection
	text map[string]map[uint32]bool
}

func (m *matcher) textHits(field, value string) (map[uint32]bool, error) {
	key := field + "\x00" + value
	if hits, ok := m.text[key]; ok {
		return hits, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	uids, err := m.s.opts.API.SearchText(ctx, m.s.held(m.sel), m.sel.folder.ID, []api.TextQuery{{Field: field, Value: value}})
	if err != nil {
		return nil, m.s.fail(errFor(err))
	}
	hits := make(map[uint32]bool, len(uids))
	for _, u := range uids {
		hits[u] = true
	}
	m.text[key] = hits
	return hits, nil
}

var indexedHeaders = map[string]string{"subject": "subject", "from": "from", "to": "to"}

func dayOf(t time.Time) time.Time {
	y, mo, d := t.UTC().Date()
	return time.Date(y, mo, d, 0, 0, 0, 0, time.UTC)
}

func (m *matcher) match(uid uint32, c *imap.SearchCriteria) (bool, error) {
	m.s.mu.Lock()
	seq := m.sel.seqOf(uid)
	flags := m.sel.flags[uid]
	msg := m.sel.msgs[uid]
	m.s.mu.Unlock()
	if seq == 0 {
		return false, nil
	}
	for _, set := range c.SeqNum {
		if !m.seqContains(set, seq) {
			return false, nil
		}
	}
	for _, set := range c.UID {
		if !m.uidContains(set, uid) {
			return false, nil
		}
	}
	for _, f := range c.Flag {
		if !hasImapFlag(flags, f) {
			return false, nil
		}
	}
	for _, f := range c.NotFlag {
		if hasImapFlag(flags, f) {
			return false, nil
		}
	}
	if !c.Since.IsZero() || !c.Before.IsZero() {
		t := dayOf(msg.InternalDate())
		if !c.Since.IsZero() && t.Before(dayOf(c.Since)) {
			return false, nil
		}
		if !c.Before.IsZero() && !t.Before(dayOf(c.Before)) {
			return false, nil
		}
	}
	if c.Larger != 0 || c.Smaller != 0 {
		var size int64
		if msg.Size != nil {
			size = *msg.Size
		} else {
			b, err := m.s.body(m.sel.folder.ID, uid)
			if err != nil {
				return false, m.s.fail(errFor(err))
			}
			size = int64(len(b))
		}
		if c.Larger != 0 && size <= c.Larger {
			return false, nil
		}
		if c.Smaller != 0 && size >= c.Smaller {
			return false, nil
		}
	}
	for _, t := range c.Text {
		hits, err := m.textHits("text", t)
		if err != nil || !hits[uid] {
			return false, err
		}
	}
	for _, t := range c.Body {
		hits, err := m.textHits("body", t)
		if err != nil || !hits[uid] {
			return false, err
		}
	}
	var header *mail.Header
	for _, h := range c.Header {
		if field, ok := indexedHeaders[strings.ToLower(h.Key)]; ok && h.Value != "" {
			hits, err := m.textHits(field, h.Value)
			if err != nil || !hits[uid] {
				return false, err
			}
			continue
		}
		if header == nil {
			hd, err := m.header(uid)
			if err != nil {
				return false, err
			}
			header = hd
		}
		values := header.Values(h.Key)
		if len(values) == 0 {
			return false, nil
		}
		if h.Value != "" {
			found := false
			for _, v := range values {
				if strings.Contains(strings.ToLower(v), strings.ToLower(h.Value)) {
					found = true
					break
				}
			}
			if !found {
				return false, nil
			}
		}
	}
	if !c.SentSince.IsZero() || !c.SentBefore.IsZero() {
		if header == nil {
			hd, err := m.header(uid)
			if err != nil {
				return false, err
			}
			header = hd
		}
		sent, err := header.Date()
		if err != nil {
			return false, nil
		}
		d := dayOf(sent)
		if !c.SentSince.IsZero() && d.Before(dayOf(c.SentSince)) {
			return false, nil
		}
		if !c.SentBefore.IsZero() && !d.Before(dayOf(c.SentBefore)) {
			return false, nil
		}
	}
	for i := range c.Not {
		ok, err := m.match(uid, &c.Not[i])
		if err != nil {
			return false, err
		}
		if ok {
			return false, nil
		}
	}
	for i := range c.Or {
		a, err := m.match(uid, &c.Or[i][0])
		if err != nil {
			return false, err
		}
		if a {
			continue
		}
		b, err := m.match(uid, &c.Or[i][1])
		if err != nil {
			return false, err
		}
		if !b {
			return false, nil
		}
	}
	return true, nil
}

func (m *matcher) seqContains(set imap.SeqSet, seq uint32) bool {
	m.s.mu.Lock()
	max := uint32(len(m.sel.uids))
	m.s.mu.Unlock()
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
		if seq >= start && seq <= stop {
			return true
		}
	}
	return false
}

func (m *matcher) uidContains(set imap.UIDSet, uid uint32) bool {
	m.s.mu.Lock()
	var max uint32
	if n := len(m.sel.uids); n > 0 {
		max = m.sel.uids[n-1]
	}
	m.s.mu.Unlock()
	for _, r := range set {
		start, stop := uint32(r.Start), uint32(r.Stop)
		if start == 0 {
			start = max
		}
		if stop == 0 {
			stop = max
		}
		if start > stop {
			start, stop = stop, start
		}
		if uid >= start && uid <= stop {
			return true
		}
	}
	return false
}

func (m *matcher) header(uid uint32) (*mail.Header, error) {
	b, err := m.s.body(m.sel.folder.ID, uid)
	if err != nil {
		return nil, m.s.fail(errFor(err))
	}
	h, err := textproto.ReadHeader(bufio.NewReader(bytes.NewReader(b)))
	if err != nil {
		return &mail.Header{}, nil
	}
	return &mail.Header{Header: messageHeader(h)}, nil
}

// envelopeOf reads the ENVELOPE from a message's header.
func envelopeOf(b []byte) *imap.Envelope {
	h, err := textproto.ReadHeader(bufio.NewReader(bytes.NewReader(b)))
	if err != nil {
		return &imap.Envelope{}
	}
	if env := imapserver.ExtractEnvelope(h); env != nil {
		return env
	}
	return &imap.Envelope{}
}
