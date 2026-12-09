package imapsrv

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/cloudmail-hq/cloudmail/bridge/internal/api"
)

// A fake Worker: one folder with one message. A flags request answers 409
// "renumbered", as the Worker does when the folder's UIDVALIDITY changed.
func fakeWorker(t *testing.T) *httptest.Server {
	t.Helper()
	write := func(w http.ResponseWriter, status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(r.URL.Path, "/imap-bridge/v1")
		switch {
		case p == "/session":
			write(w, 200, map[string]any{"mailbox": "a@example.com", "caps": map[string]bool{"organise": true, "delete": true, "destroy": true}})
		case p == "/folders":
			write(w, 200, map[string]any{"folders": []map[string]any{{"id": "inbox", "name": "INBOX", "uidvalidity": 7, "uidnext": 2, "highestmodseq": 3, "messages": 1}}})
		case p == "/folders/inbox/messages":
			write(w, 200, map[string]any{"messages": []map[string]any{{"uid": 1, "emailId": "e1", "modseq": 3, "flags": []string{}}}, "hasMore": false})
		case p == "/folders/inbox/changes":
			write(w, 200, map[string]any{"uidvalidity": 7, "highestmodseq": 3, "uidnext": 2, "changed": []any{}, "expunged": []any{}, "complete": true})
		case p == "/folders/inbox/flags":
			if r.Header.Get("X-Imap-Uidvalidity") != "7" {
				t.Errorf("flags request carried UIDVALIDITY %q, want 7", r.Header.Get("X-Imap-Uidvalidity"))
			}
			write(w, 409, map[string]any{"error": "This folder was renumbered; sync it again.", "code": "uidvalidity_changed"})
		default:
			write(w, 404, map[string]any{"error": "Not found"})
		}
	}))
}

func TestRenumberedFolderEndsSessionWithUntaggedBye(t *testing.T) {
	worker := fakeWorker(t)
	defer worker.Close()
	opts := &Options{API: &api.Client{BaseURL: worker.URL, BridgeKey: "cmb_test", HTTP: worker.Client()}}
	server := imapserver.New(&imapserver.Options{
		NewSession: func(c *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return NewSession(opts, c), nil, nil
		},
		Caps:         imap.CapSet{imap.CapIMAP4rev1: {}, imap.CapUIDPlus: {}},
		InsecureAuth: true,
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(ln) }()
	defer server.Close()

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	r := bufio.NewReader(conn)
	readUntil := func(tag string) []string {
		var lines []string
		for {
			line, err := r.ReadString('\n')
			if line != "" {
				lines = append(lines, strings.TrimRight(line, "\r\n"))
			}
			if err != nil || strings.HasPrefix(line, tag+" ") {
				return lines
			}
		}
	}
	readUntil("*") // greeting
	_, _ = conn.Write([]byte("a1 LOGIN a@example.com pw\r\n"))
	if got := readUntil("a1"); !strings.Contains(strings.Join(got, "\n"), "a1 OK") {
		t.Fatalf("login: %v", got)
	}
	_, _ = conn.Write([]byte("a2 SELECT INBOX\r\n"))
	if got := readUntil("a2"); !strings.Contains(strings.Join(got, "\n"), "a2 OK") {
		t.Fatalf("select: %v", got)
	}
	_, _ = conn.Write([]byte("a3 UID STORE 1 +FLAGS (\\Seen)\r\n"))
	got := readUntil("a3")
	joined := strings.Join(got, "\n")
	if !strings.Contains(joined, "* BYE") {
		t.Fatalf("no untagged BYE: %v", got)
	}
	if strings.Contains(joined, "a3 BYE") {
		t.Fatalf("BYE was sent tagged: %v", got)
	}
	// The connection is closed after the BYE.
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := r.ReadString('\n'); err == nil {
		t.Fatal("connection still open after BYE")
	}
}
