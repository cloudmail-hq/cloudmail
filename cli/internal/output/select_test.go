package output

import (
	"bytes"
	"strings"
	"testing"
)

func writer(t *testing.T, sel ...string) (*Writer, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var out, errOut bytes.Buffer
	w, err := NewWriter(Options{Format: "json", Select: sel, Out: &out, ErrOut: &errOut})
	if err != nil {
		t.Fatal(err)
	}
	return w, &out, &errOut
}

type msg struct {
	ID        string `json:"id"`
	Recipient string `json:"recipient"`
}

func TestSelectWarnsAboutFieldsNoRowHas(t *testing.T) {
	w, out, errOut := writer(t, "id", "to")
	if err := w.Emit(Result{Data: []msg{{"m1", "a@x.com"}}}); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != "[\n  {\n    \"id\": \"m1\"\n  }\n]" {
		t.Errorf("stdout = %q", out.String())
	}
	e := errOut.String()
	if !strings.Contains(e, `"to"`) || !strings.Contains(e, "recipient") || strings.Contains(e, `"id"`) {
		t.Errorf("stderr = %q, want a warning naming \"to\" and the fields present", e)
	}
}

func TestSelectWarnsForEnvelopesAndRecords(t *testing.T) {
	w, _, errOut := writer(t, "from")
	_ = w.Emit(Result{Data: map[string]any{"emails": []any{map[string]any{"id": "m1", "sender": "a"}}, "totalCount": 1}})
	if !strings.Contains(errOut.String(), `"from"`) || !strings.Contains(errOut.String(), "sender") {
		t.Errorf("envelope: stderr = %q", errOut.String())
	}

	w, out, errOut := writer(t, "from")
	_ = w.Emit(Result{Data: map[string]any{"id": "m1", "sender": "a"}})
	if !strings.Contains(errOut.String(), `"from"`) {
		t.Errorf("record: stderr = %q", errOut.String())
	}
	if !strings.Contains(out.String(), `"sender"`) {
		t.Errorf("record: stdout = %q, want the record whole", out.String())
	}
}

func TestSelectStaysQuietWhenItMatches(t *testing.T) {
	for name, data := range map[string]any{
		"rows":           []msg{{"m1", "a"}},
		"empty envelope": map[string]any{"emails": []any{}, "totalCount": 0},
		"no rows":        []msg{},
	} {
		w, _, errOut := writer(t, "id")
		if err := w.Emit(Result{Data: data}); err != nil {
			t.Fatal(err)
		}
		if errOut.Len() != 0 {
			t.Errorf("%s: stderr = %q, want nothing", name, errOut.String())
		}
	}
	// --quiet silences the warning like every other note.
	var errOut bytes.Buffer
	w, _ := NewWriter(Options{Format: "json", Select: []string{"nope"}, Quiet: true, Out: &bytes.Buffer{}, ErrOut: &errOut})
	_ = w.Emit(Result{Data: []msg{{"m1", "a"}}})
	if errOut.Len() != 0 {
		t.Errorf("quiet: stderr = %q", errOut.String())
	}
}

func TestSelectWarnsInTableAndNDJSON(t *testing.T) {
	for _, f := range []string{"ndjson", "table", "csv"} {
		var out, errOut bytes.Buffer
		w, err := NewWriter(Options{Format: f, Select: []string{"to"}, Out: &out, ErrOut: &errOut})
		if err != nil {
			t.Fatal(err)
		}
		_ = w.Emit(Result{Data: []msg{{"m1", "a"}}, Columns: []Column{{Header: "ID", Field: "id"}}})
		if strings.Count(errOut.String(), `"to"`) != 1 {
			t.Errorf("%s: stderr = %q, want one warning", f, errOut.String())
		}
	}
}

func TestSelectWarnsForARecordAtATerminal(t *testing.T) {
	for _, f := range []string{"table", "plain"} {
		var out, errOut bytes.Buffer
		w, err := NewWriter(Options{Format: f, Select: []string{"id", "to"}, Out: &out, ErrOut: &errOut})
		if err != nil {
			t.Fatal(err)
		}
		_ = w.Emit(Result{Data: map[string]any{"id": "m1", "recipient": "a"}})
		if !strings.Contains(errOut.String(), `"to"`) {
			t.Errorf("%s: stderr = %q", f, errOut.String())
		}
	}
}

func TestSelectOnARecordWithListsNamesItsOwnFields(t *testing.T) {
	w, _, errOut := writer(t, "suject")
	_ = w.Emit(Result{Data: map[string]any{"id": "m1", "subject": "Hi",
		"attachments": []any{map[string]any{"filename": "a.pdf"}}}})
	if !strings.Contains(errOut.String(), "subject") {
		t.Errorf("stderr = %q, want the record's own fields listed", errOut.String())
	}
	w, _, errOut = writer(t, "subject")
	_ = w.Emit(Result{Data: map[string]any{"id": "m1", "subject": "Hi",
		"attachments": []any{map[string]any{"filename": "a.pdf"}}}})
	if errOut.Len() != 0 {
		t.Errorf("stderr = %q, want nothing", errOut.String())
	}
}

func TestSelectKnowsComputedColumns(t *testing.T) {
	var out, errOut bytes.Buffer
	w, _ := NewWriter(Options{Format: "table", Select: []string{"id", "size"}, Out: &out, ErrOut: &errOut})
	_ = w.Emit(Result{Data: []msg{{"m1", "a"}}, Columns: []Column{
		{Header: "ID", Field: "id"},
		{Header: "SIZE", Field: "size", Value: func(map[string]any) string { return "1 KB" }},
	}})
	if errOut.Len() != 0 {
		t.Errorf("stderr = %q, want nothing for a computed column", errOut.String())
	}
}
