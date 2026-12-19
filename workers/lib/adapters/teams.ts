/**
 * Microsoft Teams: one card in a channel or chat through a Workflows URL.
 *
 * The old Office 365 connector webhooks were retired in May 2026; a Teams
 * workflow ("Post to a channel when a webhook request is received") gives a
 * URL on Power Automate's hosts that takes a message with an Adaptive Card
 * attachment and answers 202. Its size and rate limits are not published, so
 * the card stays small. The workflow belongs to the person who made it and
 * stops when they leave, which shows here as 401/403/404 (pause).
 *
 * Sender-written text goes into TextBlocks, which Teams renders as plain
 * text with limited markdown and no mentions (a mention needs an explicit
 * `msteams.entities` entry, which we never send).
 */

import type { ConnectionOptions, NotifyEvent } from "../../../shared/adapters";
import { classifyCommon, clip, peopleLine, titleLine, type Adapter, type DeliveryVerdict } from "./index";

/** Neutralise the markdown Teams reads in a TextBlock, so an email cannot style or link its text. */
export function teamsPlain(text: string): string {
	return text.replace(/([\\`*_~[\]()<>#|])/g, "\\$1");
}

export const teamsAdapter: Adapter = {
	type: "teams",

	render(event: NotifyEvent, secret: string, _options: ConnectionOptions): Request {
		const facts = [
			{ title: peopleLine(event).label, value: teamsPlain(clip(peopleLine(event).value, 300)) },
			{ title: "Mailbox", value: teamsPlain(event.mailbox) },
			...(event.rule ? [{ title: "Rule", value: teamsPlain(clip(event.rule, 100)) }] : []),
		];
		const card = {
			$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
			type: "AdaptiveCard",
			version: "1.4",
			body: [
				{ type: "TextBlock", text: teamsPlain(clip(titleLine(event), 250)), weight: "Bolder", size: "Medium", wrap: true },
				{ type: "FactSet", facts },
				...(event.snippet ? [{ type: "TextBlock", text: teamsPlain(clip(event.snippet, 600)), wrap: true, isSubtle: true }] : []),
			],
			...(event.link ? { actions: [{ type: "Action.OpenUrl", title: "Open in CloudMail", url: event.link }] } : {}),
		};
		return new Request(secret, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "CloudMail" },
			body: JSON.stringify({
				type: "message",
				attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }],
			}),
		});
	},

	classify(status: number, headers: Headers, body: string): DeliveryVerdict {
		return classifyCommon(status, headers, body);
	},
};
