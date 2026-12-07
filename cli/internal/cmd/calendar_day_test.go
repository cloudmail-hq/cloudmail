package cmd

import "testing"

func TestDayOrTimeEndOfDay(t *testing.T) {
	cases := []struct {
		in   string
		end  bool
		want string
	}{
		{"2026-12-31", false, "2026-12-31T00:00:00Z"},
		{"2026-12-31", true, "2027-01-01T00:00:00Z"},
		{"2026-12-31T10:00:00Z", true, "2026-12-31T10:00:00Z"},
		{"", true, ""},
	}
	for _, c := range cases {
		if got := dayOrTime(c.in, c.end); got != c.want {
			t.Errorf("dayOrTime(%q, %v) = %q, want %q", c.in, c.end, got, c.want)
		}
	}
}
