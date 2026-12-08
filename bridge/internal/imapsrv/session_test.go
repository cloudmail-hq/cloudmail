package imapsrv

import (
	"reflect"
	"testing"

	"github.com/emersion/go-imap/v2"
)

func sel(uids ...uint32) *selection {
	s := &selection{flags: map[uint32][]imap.Flag{}}
	s.uids = append(s.uids, uids...)
	return s
}

func TestSeqOf(t *testing.T) {
	s := sel(2, 5, 9)
	for uid, want := range map[uint32]uint32{2: 1, 5: 2, 9: 3, 1: 0, 6: 0, 10: 0} {
		if got := s.seqOf(uid); got != want {
			t.Errorf("seqOf(%d) = %d, want %d", uid, got, want)
		}
	}
}

func TestResolveSeqAndUID(t *testing.T) {
	s := sel(2, 5, 9, 12)
	cases := []struct {
		name string
		set  imap.NumSet
		want []uint32
	}{
		{"seq 1:2", imap.SeqSetNum(1, 2), []uint32{2, 5}},
		{"seq *", imap.SeqSet{{Start: 0, Stop: 0}}, []uint32{12}},
		{"seq 3:*", imap.SeqSet{{Start: 3, Stop: 0}}, []uint32{9, 12}},
		{"seq past end", imap.SeqSetNum(7), nil},
		{"uid 1:*", imap.UIDSet{{Start: 1, Stop: 0}}, []uint32{2, 5, 9, 12}},
		{"uid 6:10", imap.UIDSet{{Start: 6, Stop: 10}}, []uint32{9}},
		{"uid * when beyond", imap.UIDSet{{Start: 20, Stop: 0}}, []uint32{12}},
		{"uid dupes", imap.UIDSet{{Start: 2, Stop: 5}, {Start: 5, Stop: 5}}, []uint32{2, 5}},
	}
	for _, c := range cases {
		if got := s.resolve(c.set); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestResolveEmpty(t *testing.T) {
	s := sel()
	if got := s.resolve(imap.UIDSet{{Start: 1, Stop: 0}}); len(got) != 0 {
		t.Errorf("empty folder resolved %v", got)
	}
}

func TestWriteExpungedHighestFirst(t *testing.T) {
	sess := &Session{cache: newBodyCache(4)}
	s := sel(2, 5, 9, 12)
	var seqs []uint32
	if err := sess.writeExpunged(s, []uint32{5, 12, 99}, func(seq uint32) error {
		seqs = append(seqs, seq)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// 12 is seq 4, then 5 is seq 2: each number is right at the moment it is sent.
	if !reflect.DeepEqual(seqs, []uint32{4, 2}) {
		t.Errorf("expunge seqs %v", seqs)
	}
	if !reflect.DeepEqual(s.uids, []uint32{2, 9}) {
		t.Errorf("remaining %v", s.uids)
	}
}

func TestBodyCacheBounds(t *testing.T) {
	c := newBodyCache(2)
	c.put(1, []byte("a"))
	c.put(2, []byte("b"))
	c.put(3, []byte("c"))
	if c.get(1) != nil || c.get(3) == nil {
		t.Errorf("oldest not evicted")
	}
	c.put(4, make([]byte, maxCachedBody+1))
	if c.get(4) != nil {
		t.Errorf("oversized body cached")
	}
	c.drop(3)
	if c.get(3) != nil {
		t.Errorf("drop kept the body")
	}
}

func TestFlagsHelpers(t *testing.T) {
	f := toFlags([]string{`\Seen`, `$Work`, `\Answered`})
	if !sameFlags(f, toFlags([]string{`\Answered`, `\Seen`, `$Work`})) {
		t.Errorf("order should not matter: %v", f)
	}
	if !hasImapFlag(f, imap.FlagSeen) || hasImapFlag(f, imap.FlagDeleted) {
		t.Errorf("hasImapFlag wrong for %v", f)
	}
}
