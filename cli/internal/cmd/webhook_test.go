package cmd

import (
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
)

// "all" stands for every event, not for as many events as there are.
func TestHasEveryEvent(t *testing.T) {
	every := make([]any, 0, len(api.WebhookEvents))
	for _, e := range api.WebhookEvents {
		every = append(every, e)
	}
	if !hasEveryEvent(every) {
		t.Error("a list with every event is not recognised")
	}
	if hasEveryEvent(append(append([]any{}, every[1:]...), "something.else")) {
		t.Error("a list as long as the full one, with one event missing, reads as all")
	}
	if hasEveryEvent(nil) {
		t.Error("an empty list reads as all")
	}
}
