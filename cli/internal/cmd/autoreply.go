package cmd

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/cloudmail-hq/cloudmail/cli/internal/api"
	"github.com/cloudmail-hq/cloudmail/cli/internal/fail"
	"github.com/cloudmail-hq/cloudmail/cli/internal/output"
	"github.com/spf13/cobra"
)

// The away message. It lives in the mailbox settings (settings.autoReply), so
// these commands read and patch those through GET and PUT /mailboxes/{id}; the
// server merges a partial autoReply object into what is stored.

var autoReplyAudiences = []string{"everyone", "known", "internal"}

// autoReplySettings is settings.autoReply as stored.
type autoReplySettings struct {
	Enabled          bool    `json:"enabled"`
	Subject          string  `json:"subject"`
	Message          string  `json:"message"`
	InternalMessage  string  `json:"internalMessage"`
	StartsAt         *string `json:"startsAt"`
	EndsAt           *string `json:"endsAt"`
	Audience         string  `json:"audience"`
	KnownSendersOnly bool    `json:"knownSendersOnly"`
}

// autoReplyView is what `autoreply show` prints.
type autoReplyView struct {
	Enabled         bool    `json:"enabled"`
	From            *string `json:"from"`
	Until           *string `json:"until"`
	Audience        string  `json:"audience"`
	Subject         string  `json:"subject"`
	Message         string  `json:"message"`
	InternalMessage string  `json:"internal_message"`
}

func readAutoReply(box *api.Mailbox) autoReplySettings {
	var s struct {
		AutoReply autoReplySettings `json:"autoReply"`
	}
	if box != nil && len(box.Settings) > 0 {
		_ = json.Unmarshal(box.Settings, &s)
	}
	return s.AutoReply
}

func autoReplyViewOf(s autoReplySettings) autoReplyView {
	// The older knownSendersOnly flag means "known", and the server still reads
	// it that way whatever audience says.
	audience := s.Audience
	switch {
	case s.KnownSendersOnly:
		audience = "known"
	case audience == "":
		audience = "everyone"
	}
	return autoReplyView{
		Enabled: s.Enabled, From: s.StartsAt, Until: s.EndsAt, Audience: audience,
		Subject: s.Subject, Message: s.Message, InternalMessage: s.InternalMessage,
	}
}

func autoReplyColumns() []output.Column {
	return []output.Column{
		{Header: "enabled", Field: "enabled", Value: func(r map[string]any) string {
			if truthy(r["enabled"]) {
				return "yes"
			}
			return "no"
		}},
		{Header: "from", Field: "from"},
		{Header: "until", Field: "until"},
		{Header: "audience", Field: "audience"},
		{Header: "subject", Field: "subject"},
		{Header: "message", Field: "message"},
		{Header: "internal_message", Field: "internal_message"},
	}
}

func newAutoReplyCommand(a *App) *cobra.Command {
	c := group("autoreply", "Send an away message while you are out", `
An away message sent in reply to incoming mail.

Who gets it is set by --audience: everyone, known (people this mailbox has written
to) or internal (people at the mailbox's own domains). Senders at the mailbox's own
domains get the internal message when one is set.

Each sender gets it at most once every 4 days. It is never sent to automated mail,
mailing lists, Bcc copies or senders that fail authentication.`,
		"cloudmail autoreply on --message 'Away until Monday.' --until 2026-12-29",
		"cloudmail autoreply show",
		"cloudmail autoreply off",
	)
	c.AddCommand(autoReplyShow(a), autoReplyOn(a), autoReplyOff(a))
	return c
}

func autoReplyShow(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "show",
		Short: "Show the away message and whether it is on",
		Long:  "Show whether the away message is on, its dates, who gets it, and its text.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			box, err := a.Client.GetMailbox(a.Ctx(c), mb)
			if err != nil {
				return err
			}
			return a.emit(output.Result{Data: autoReplyViewOf(readAutoReply(box)), Columns: autoReplyColumns()})
		},
	}
}

func autoReplyOn(a *App) *cobra.Command {
	var message, messageFile, internal, internalFile, subject, from, until, audience string
	c := &cobra.Command{
		Use:   "on",
		Short: "Turn the away message on",
		Long: strings.TrimSpace(`
Turn the away message on. Flags you give replace the stored values; the rest are
kept. A message is needed the first time, from --message or --message-file
(- reads stdin).

--from and --until take 2026-12-24T09:00:00Z, or 2026-12-24 09:00 or 2026-12-24
in local time; none clears the date. Without dates it is on until turned off.`),
		Example: exampleBlock(
			"cloudmail autoreply on --message 'Away until Monday. For urgent matters, call the office.'",
			"cloudmail autoreply on --message-file away.txt --from 2026-12-24 --until '2026-12-29 09:00'",
			"cloudmail autoreply on --audience known --internal-message 'Out; ask Sam.'",
		),
		Args: cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			msg, err := readBody(message, messageFile)
			if err != nil {
				return err
			}
			internalMsg, err := readBody(internal, internalFile)
			if err != nil {
				return err
			}
			patch := map[string]any{"enabled": true}
			if strings.TrimSpace(msg) != "" {
				patch["message"] = msg
			}
			if strings.TrimSpace(internalMsg) != "" {
				patch["internalMessage"] = internalMsg
			}
			if c.Flags().Changed("subject") {
				patch["subject"] = subject
			}
			for flag, key := range map[string]string{"from": "startsAt", "until": "endsAt"} {
				if !c.Flags().Changed(flag) {
					continue
				}
				v, _ := c.Flags().GetString(flag)
				if strings.EqualFold(strings.TrimSpace(v), "none") {
					patch[key] = nil
					continue
				}
				when, err := parseWhen(v)
				if err != nil {
					return err
				}
				patch[key] = when
			}
			if c.Flags().Changed("audience") {
				if !containsStr(autoReplyAudiences, audience) {
					return fail.Usagef("unknown audience %q", audience).
						WithRemediation("use everyone, known or internal")
				}
				patch["audience"] = audience
				// The older flag wins over audience on the server, so it is set to
				// agree rather than left behind.
				patch["knownSendersOnly"] = audience == "known"
			}
			if start, ok := patch["startsAt"].(string); ok {
				if end, ok := patch["endsAt"].(string); ok && end <= start {
					return fail.Usagef("--until is not after --from")
				}
			}

			if _, ok := patch["message"]; !ok {
				box, err := a.Client.GetMailbox(a.Ctx(c), mb)
				if err != nil {
					return err
				}
				if strings.TrimSpace(readAutoReply(box).Message) == "" {
					return fail.Usagef("there is no away message yet").
						WithRemediation("add --message 'Away until Monday.' or --message-file away.txt")
				}
			}

			raw, err := json.Marshal(map[string]any{"autoReply": patch})
			if err != nil {
				return fail.Errf("cannot encode the settings: %v", err)
			}
			box, err := a.Client.UpdateMailboxSettings(a.Ctx(c), mb, raw)
			if err != nil {
				return err
			}
			view := autoReplyViewOf(readAutoReply(box))
			return a.emitMutation(output.Result{
				Data:    view,
				Columns: autoReplyColumns(),
				Summary: fmt.Sprintf("away message on for %s (audience: %s)", mb, view.Audience),
			})
		},
	}
	f := c.Flags()
	f.StringVar(&message, "message", "", "the away message")
	f.StringVar(&messageFile, "message-file", "", "read the away message from a file (- for stdin)")
	f.StringVar(&internal, "internal-message", "", "a different message for senders at your own domains")
	f.StringVar(&internalFile, "internal-message-file", "", "read the internal message from a file (- for stdin)")
	f.StringVar(&subject, "subject", "", "subject of the reply")
	f.StringVar(&from, "from", "", "start sending at this time (none clears it)")
	f.StringVar(&until, "until", "", "stop sending at this time (none clears it)")
	f.StringVar(&audience, "audience", "", "who gets it: everyone, known or internal")
	f.SortFlags = false
	c.MarkFlagsMutuallyExclusive("message", "message-file")
	c.MarkFlagsMutuallyExclusive("internal-message", "internal-message-file")
	return c
}

func autoReplyOff(a *App) *cobra.Command {
	return &cobra.Command{
		Use:   "off",
		Short: "Turn the away message off",
		Long:  "Turn the away message off. Its text, dates and audience are kept for next time.",
		Args:  cobra.NoArgs,
		RunE: func(c *cobra.Command, _ []string) error {
			mb, err := a.mustMailbox()
			if err != nil {
				return err
			}
			box, err := a.Client.UpdateMailboxSettings(a.Ctx(c), mb,
				json.RawMessage(`{"autoReply":{"enabled":false}}`))
			if err != nil {
				return err
			}
			return a.emitMutation(output.Result{
				Data:    autoReplyViewOf(readAutoReply(box)),
				Columns: autoReplyColumns(),
				Summary: fmt.Sprintf("away message off for %s", mb),
			})
		},
	}
}
