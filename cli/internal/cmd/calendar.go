package cmd

import (
	"fmt"
	"strings"
	"time"

	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

// ── calendar ───────────────────────────────────────────────────────

func newCalendarCommand(a *App) *cobra.Command {
	c := group("calendar", "Calendars and events", `
The mailbox's calendars and their events. The same calendars sync to calendar
apps over CalDAV (Settings → Mail apps).`,
		"cloudmail calendar events --from 2026-12-01 --to 2026-12-31",
		"cloudmail calendar add \"Planning\" --start 2026-12-10T10:00:00Z --end 2026-12-10T11:00:00Z",
		"cloudmail calendar list",
	)
	c.AddCommand(calendarList(a), calendarCreate(a), calendarRename(a), calendarRemove(a), calendarEvents(a), calendarGet(a), calendarAdd(a), calendarUpdate(a), calendarDelete(a), calendarInvite(a))
	return c
}

func calendarList(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List calendars",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.ListCalendars(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "id", Field: "id", Truncate: 20},
					{Header: "name", Field: "name", Truncate: 30},
					{Header: "zone", Field: "timezone", Truncate: 20},
					{Header: "events", Field: "count"},
					{Header: "default", Field: "isDefault"},
				},
				Summary:   fmt.Sprintf("%d calendar(s)", len(items)),
				Untrusted: []string{"name", "description"},
			})
		},
	}
}

func calendarCreate(a *App) *cobra.Command {
	var zone, color string
	c := &cobra.Command{
		Use:   "create <name>",
		Short: "Make a calendar",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body := map[string]any{"name": args[0]}
			if zone != "" {
				body["timezone"] = zone
			}
			if color != "" {
				body["color"] = color
			}
			res, err := a.Client.CreateCalendar(a.Ctx(c), mb, body)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
	c.Flags().StringVar(&zone, "timezone", "", "IANA zone, e.g. Europe/London")
	c.Flags().StringVar(&color, "color", "", "hex colour, e.g. #2F80ED")
	return c
}

func calendarRename(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "rename <calendar-id> <name>",
		Short: "Rename a calendar",
		Args:  cobra.ExactArgs(2),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.UpdateCalendar(a.Ctx(c), mb, args[0], map[string]any{"name": args[1]})
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
}

func calendarRemove(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "remove <calendar-id>",
		Short: "Delete a calendar and every event in it",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if err := a.Confirm(fmt.Sprintf("delete calendar %s and all its events", args[0]), true); err != nil {
				return err
			}
			if err := a.Client.DeleteCalendar(a.Ctx(c), mb, args[0]); err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: map[string]any{"status": "deleted", "id": args[0], "dry_run": a.DryRun()}, Summary: "calendar deleted"})
		},
	}
}

// dayOrTime accepts YYYY-MM-DD or an ISO 8601 time. A date means the start of
// that day (UTC), or with endOfDay the start of the next, so --to names the
// last day included.
func dayOrTime(v string, endOfDay bool) string {
	if len(v) == 10 {
		if d, err := time.Parse("2006-01-02", v); err == nil {
			if endOfDay {
				d = d.AddDate(0, 0, 1)
			}
			return d.Format("2006-01-02") + "T00:00:00Z"
		}
	}
	return v
}

func calendarEvents(a *App) *cobra.Command {
	var from, to string
	var cals []string
	var limit int
	c := &cobra.Command{
		Use:   "events",
		Short: "List occurrences in a time window",
		Long: strings.TrimSpace(`
Show every occurrence between --from and --to, recurring events expanded.
Default: a week ago to a month ahead.`),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			items, err := a.Client.ListEvents(a.Ctx(c), mb, dayOrTime(from, false), dayOrTime(to, true), cals, limit)
			if err != nil {
				return err
			}
			return a.emit(output.Result{
				Data: items,
				Columns: []output.Column{
					{Header: "start", Field: "start", Truncate: 20},
					{Header: "end", Field: "end", Truncate: 20},
					{Header: "summary", Field: "summary", Truncate: 40},
					{Header: "where", Field: "location", Truncate: 24},
					{Header: "id", Field: "event_id", Truncate: 24},
				},
				Summary:   fmt.Sprintf("%d occurrence(s)", len(items)),
				Untrusted: []string{"summary", "location"},
				Empty:     "nothing in that window",
			})
		},
	}
	c.Flags().StringVar(&from, "from", "", "start of the window (YYYY-MM-DD or ISO 8601)")
	c.Flags().StringVar(&to, "to", "", "end of the window (a date includes that whole day)")
	c.Flags().StringSliceVar(&cals, "calendar", nil, "only these calendar ids")
	c.Flags().IntVar(&limit, "limit", 0, "most occurrences to show (default 1000)")
	return c
}

func calendarGet(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "get <event-id>",
		Short: "Show one event, with its iCalendar text",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			res, err := a.Client.GetEvent(a.Ctx(c), mb, args[0])
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: res, Untrusted: []string{"summary", "location", "description", "ics", "attendees"}})
		},
	}
}

type eventFlags struct {
	start, end, location, description, zone, rrule, calendar string
	allDay                                                   bool
	attendees                                                []string
}

func (f *eventFlags) bind(c *cobra.Command, create bool) {
	c.Flags().StringVar(&f.start, "start", "", "start (ISO 8601, or YYYY-MM-DD with --all-day)")
	c.Flags().StringVar(&f.end, "end", "", "end (default: an hour after the start, or the next day)")
	c.Flags().StringVar(&f.location, "location", "", "where")
	c.Flags().StringVar(&f.description, "description", "", "notes")
	c.Flags().StringVar(&f.zone, "timezone", "", "IANA zone the event keeps its time in")
	c.Flags().StringVar(&f.rrule, "rrule", "", "RFC 5545 rule, e.g. FREQ=WEEKLY;BYDAY=MO")
	c.Flags().BoolVar(&f.allDay, "all-day", false, "an all-day event")
	c.Flags().StringSliceVar(&f.attendees, "attendee", nil, "attendee address (repeatable); stored, no invitation is sent")
	if create {
		c.Flags().StringVar(&f.calendar, "calendar", "", "calendar id (default: the default calendar)")
	}
}

func (f *eventFlags) body(c *cobra.Command) map[string]any {
	body := map[string]any{}
	set := func(flag, key string, v any) {
		if c.Flags().Changed(flag) {
			body[key] = v
		}
	}
	set("start", "start", f.start)
	set("end", "end", f.end)
	set("location", "location", f.location)
	set("description", "description", f.description)
	set("timezone", "timezone", f.zone)
	set("rrule", "rrule", f.rrule)
	set("all-day", "all_day", f.allDay)
	set("calendar", "calendar_id", f.calendar)
	if c.Flags().Changed("attendee") {
		list := make([]map[string]string, 0, len(f.attendees))
		for _, e := range f.attendees {
			list = append(list, map[string]string{"email": strings.TrimSpace(e)})
		}
		body["attendees"] = list
	}
	return body
}

func calendarAdd(a *App) *cobra.Command {
	var f eventFlags
	c := &cobra.Command{
		Use:   "add <summary> --start <time>",
		Short: "Make an event",
		Example: exampleBlock(
			"cloudmail calendar add \"Planning\" --start 2026-12-10T10:00:00Z --end 2026-12-10T11:00:00Z",
			"cloudmail calendar add \"Stand-up\" --start 2026-12-07T09:00:00+00:00 --timezone Europe/London --rrule \"FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\"",
			"cloudmail calendar add \"Holiday\" --all-day --start 2026-12-24 --end 2026-12-27",
		),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body := f.body(c)
			body["summary"] = args[0]
			res, err := a.Client.CreateEvent(a.Ctx(c), mb, body)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res, Untrusted: []string{"ics"}})
		},
	}
	f.bind(c, true)
	_ = c.MarkFlagRequired("start")
	return c
}

func calendarUpdate(a *App) *cobra.Command {
	var f eventFlags
	var summary string
	c := &cobra.Command{
		Use:   "update <event-id>",
		Short: "Change an event",
		Long:  "Only the flags given change. Alarms and other details a calendar app added are kept.",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			body := f.body(c)
			if c.Flags().Changed("summary") {
				body["summary"] = summary
			}
			res, err := a.Client.UpdateEvent(a.Ctx(c), mb, args[0], body)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res, Untrusted: []string{"ics"}})
		},
	}
	f.bind(c, false)
	c.Flags().StringVar(&summary, "summary", "", "title")
	return c
}

func calendarDelete(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "delete <event-id>",
		Short: "Delete an event, every occurrence",
		Args:  cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if err := a.Confirm(fmt.Sprintf("delete event %s", args[0]), true); err != nil {
				return err
			}
			if err := a.Client.DeleteEvent(a.Ctx(c), mb, args[0]); err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: map[string]any{"status": "deleted", "id": args[0], "dry_run": a.DryRun()}, Summary: "event deleted"})
		},
	}
}

func calendarInvite(a *App) *cobra.Command {
	var cancel bool
	c := &cobra.Command{
		Use:   "invite <event-id>",
		Short: "Email the attendees an invitation (or a cancellation)",
		Long: strings.TrimSpace(`
Send every attendee of an event you organise an invitation they can accept from
Gmail, Outlook or Apple Mail. Their answers update the event. With --cancel,
send a cancellation instead.`),
		Args: cobra.ExactArgs(1),
		RunE: func(c *cobra.Command, args []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			if err := a.Confirm(fmt.Sprintf("email the attendees of %s", args[0]), false); err != nil {
				return err
			}
			res, err := a.Client.SendEventInvitations(a.Ctx(c), mb, args[0], cancel)
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{Data: res})
		},
	}
	c.Flags().BoolVar(&cancel, "cancel", false, "send a cancellation")
	return c
}
