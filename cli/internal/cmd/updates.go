package cmd

import (
	"fmt"

	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

func newUpdatesCommand(a *App) *cobra.Command {
	var refresh bool
	c := &cobra.Command{
		Use:   "updates",
		Short: "Show whether a newer cloudmail release is out (admin)",
		Long: `Show the version this deployment runs and every newer release, with its flags:
security (update soon) and manual (a step to do by hand, described in the
release notes at its url; --json includes the notes).

This only reports. To update, merge the pull request the cloudmail-update
workflow opens in your copy of the repository, or run ` + "`npm run update`" + ` there.`,
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			u, err := a.Client.GetSystemUpdates(a.Ctx(c), refresh)
			if err != nil {
				return err
			}
			summary := fmt.Sprintf("version %s is the newest release", u.Current)
			switch {
			case u.Error != nil:
				summary = fmt.Sprintf("version %s; %s", u.Current, *u.Error)
			case u.UpdateAvailable && u.Latest != nil:
				summary = fmt.Sprintf("version %s; %s is available", u.Current, *u.Latest)
				if u.Security {
					summary += " (security release: update soon)"
				}
			}
			return a.emit(output.Result{
				// The whole answer for --json, so a failed check (error set,
				// no releases) isn't read as "up to date".
				Data: u,
				Rows: u.Releases,
				Columns: []output.Column{
					{Header: "version", Field: "version"},
					{Header: "published", Field: "published_at"},
					{Header: "security", Field: "security"},
					{Header: "manual", Field: "manual"},
					{Header: "url", Field: "url", Truncate: 80},
				},
				Summary: summary,
			})
		},
	}
	c.Flags().BoolVar(&refresh, "refresh", false, "ask the release feed again instead of the hour's cache")
	return c
}
