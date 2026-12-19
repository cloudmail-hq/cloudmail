/**
 * Slack: one message in a channel through an incoming webhook.
 *
 * `POST https://hooks.slack.com/services/…` with `text` (the fallback and the
 * notification preview) and Block Kit blocks. Sender-written text is escaped
 * for mrkdwn (`&`, `<`, `>`), so an email cannot write `<!channel>` or
 * `<!here>` and ping everyone, nor forge a link. Slack's limits: 40,000
 * characters of text (kept far below), 3,000 per section; about one message
 * a second per webhook, 429 with Retry-After.
 *
 * Answers: 200 "ok"; 403 invalid_token, 404 no_service, 410 channel_is_archived
 * mean the webhook is gone (pause); 400 invalid_payload is refused for good.
 */

import type { ConnectionOptions, NotifyEvent } from "../../../shared/adapters";
import { classifyCommon, clip, peopleLine, titleLine, type Adapter, type DeliveryVerdict } from "./index";

/** Slack mrkdwn escaping: the three characters Slack itself asks to escape. */
export function slackEscape(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const slackAdapter: Adapter = {
	type: "slack",

	render(event: NotifyEvent, secret: string, _options: ConnectionOptions): Request {
		// Clipped after escaping: "&" grows to five characters, and a section's text may be 3,000.
		const subject = clip(slackEscape(clip(titleLine(event), 250)), 600);
		const people = peopleLine(event);
		const from = slackEscape(clip(people.value, 300));
		const snippet = clip(slackEscape(clip(event.snippet, 600)), 2000);
		// The link is ours (the app's own address), so it may be a mrkdwn link.
		const title = event.link ? `<${event.link}|${subject}>` : subject;
		const context = [`${people.label} ${from}`, `mailbox ${slackEscape(event.mailbox)}`, ...(event.rule ? [`rule ${slackEscape(clip(event.rule, 100))}`] : [])].join(" · ");
		const body = {
			text: `${subject} (${people.label.toLowerCase()} ${from})`,
			unfurl_links: false,
			unfurl_media: false,
			blocks: [
				// verbatim: Slack does not turn plain "@here" or "#channel" into mentions or links.
				{ type: "section", text: { type: "mrkdwn", text: `*${title}*${snippet ? `\n${snippet}` : ""}`, verbatim: true } },
				{ type: "context", elements: [{ type: "mrkdwn", text: clip(context, 2000), verbatim: true }] },
			],
		};
		return new Request(secret, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "CloudMail" },
			body: JSON.stringify(body),
		});
	},

	classify(status: number, headers: Headers, body: string): DeliveryVerdict {
		return classifyCommon(status, headers, body);
	},
};
