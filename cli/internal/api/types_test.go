package api

import (
	"encoding/json"
	"testing"
)

// The server sends an attachment's `blocked` as the SQLite value 0 or 1; a
// plain bool refused it, which failed every read of a message with a file.
func TestAttachmentBlockedAcceptsNumbersAndBooleans(t *testing.T) {
	cases := map[string]bool{
		`{"id":"a","blocked":0}`:     false,
		`{"id":"a","blocked":1}`:     true,
		`{"id":"a","blocked":true}`:  true,
		`{"id":"a","blocked":false}`: false,
		`{"id":"a","blocked":null}`:  false,
		`{"id":"a"}`:                 false,
	}
	for in, want := range cases {
		var a Attachment
		if err := json.Unmarshal([]byte(in), &a); err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if bool(a.Blocked) != want {
			t.Errorf("%s: blocked = %v, want %v", in, a.Blocked, want)
		}
	}
	var a Attachment
	if err := json.Unmarshal([]byte(`{"id":"a","blocked":"yes"}`), &a); err == nil {
		t.Error("a string should be refused")
	}

	var e Email
	if err := json.Unmarshal([]byte(`{"id":"m","attachments":[{"id":"a","filename":"logo.png","blocked":0}]}`), &e); err != nil {
		t.Fatalf("message with an attachment: %v", err)
	}
}
