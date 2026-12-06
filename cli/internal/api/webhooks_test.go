package api

import (
	"context"
	"net/http"
	"testing"

	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
)

func TestRetryWebhookDeliveryReportsTheOutcome(t *testing.T) {
	status := http.StatusOK
	calls := 0
	c, _ := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != "POST" || r.URL.Path != "/api/v1/webhooks/deliveries/whd_1/retry" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if status == http.StatusOK {
			_, _ = w.Write([]byte(`{"delivery":{"id":"whd_1","status":"failed","attempts":2},"outcome":"paused"}`))
			return
		}
		_, _ = w.Write([]byte(`{"error":"Couldn't check that this webhook's owner still has access, so nothing was sent.","code":"owner_check_unavailable"}`))
	}))
	ctx := context.Background()

	r, err := c.RetryWebhookDelivery(ctx, "whd_1")
	if err != nil || r.Outcome != "paused" || r.Delivery == nil || r.Delivery.ID != "whd_1" {
		t.Fatalf("RetryWebhookDelivery = %+v, %v", r, err)
	}

	status = http.StatusServiceUnavailable
	_, err = c.RetryWebhookDelivery(ctx, "whd_1")
	e := fail.AsError(err)
	if e == nil || e.ExitCode() != fail.Server || e.Status != http.StatusServiceUnavailable {
		t.Fatalf("503 = %v", err)
	}
	if calls != 2 {
		t.Errorf("calls = %d, want 2", calls)
	}
}
