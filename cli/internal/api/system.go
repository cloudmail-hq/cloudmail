package api

import "context"

// StatusCheck is one line of the deployment checklist.
type StatusCheck struct {
	ID       string  `json:"id"`
	Label    string  `json:"label"`
	OK       bool    `json:"ok"`
	Detail   *string `json:"detail"`
	Required bool    `json:"required"`
}

// SystemStatus is GET /api/v1/system/status (administrators).
type SystemStatus struct {
	Version string        `json:"version"`
	OK      bool          `json:"ok"`
	Checks  []StatusCheck `json:"checks"`
}

// GetSystemStatus returns the deployment's version and checklist.
func (c *Client) GetSystemStatus(ctx context.Context) (*SystemStatus, error) {
	var out SystemStatus
	if err := c.get(ctx, path("system", "status"), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// Release is one cloudmail release in the update check.
type Release struct {
	Version     string `json:"version"`
	PublishedAt string `json:"published_at"`
	Security    bool   `json:"security"`
	Manual      bool   `json:"manual"`
	Notes       string `json:"notes"`
	URL         string `json:"url"`
}

// SystemUpdates is GET /api/v1/system/updates (administrators).
type SystemUpdates struct {
	Current         string    `json:"current"`
	Latest          *string   `json:"latest"`
	UpdateAvailable bool      `json:"updateAvailable"`
	Security        bool      `json:"security"`
	Manual          bool      `json:"manual"`
	Releases        []Release `json:"releases"`
	CheckedAt       *int64    `json:"checkedAt"`
	Error           *string   `json:"error"`
}

// GetSystemUpdates returns the running version and any newer releases.
// refresh asks the release feed again instead of the deployment's hour cache.
func (c *Client) GetSystemUpdates(ctx context.Context, refresh bool) (*SystemUpdates, error) {
	q := NewQuery()
	if refresh {
		q.Str("refresh", "1")
	}
	var out SystemUpdates
	if err := c.get(ctx, path("system", "updates"), q, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
