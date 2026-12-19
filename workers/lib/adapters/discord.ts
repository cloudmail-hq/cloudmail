/**
 * Discord: one message in a channel through its webhook URL.
 *
 * `POST <webhook>?wait=true` with an embed. Sender-written text goes only into
 * embed fields, which Discord never turns into pings, and `allowed_mentions`
 * is empty, so an email cannot mention @everyone or a role. Limits from
 * Discord's documentation: embed title 256, description 4096, field value
 * 1024 characters; 429 carries `retry_after` (seconds).
 */

import type { ConnectionOptions, NotifyEvent } from "../../../shared/adapters";
import { peopleLine, retryAfterMs, titleLine, type Adapter, type DeliveryVerdict } from "./index";

function clip(text: string, max: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export const discordAdapter: Adapter = {
	type: "discord",

	render(event: NotifyEvent, secret: string, _options?: ConnectionOptions): Request {
		const people = peopleLine(event);
		const body = {
			content: "",
			allowed_mentions: { parse: [] as string[] },
			embeds: [
				{
					title: clip(titleLine(event), 256),
					...(event.link ? { url: event.link } : {}),
					// Discord refuses empty embed text, which would fail the notification for good.
					description: clip(event.snippet, 600) || "(no text)",
					fields: [
						{ name: people.label, value: clip(people.value, 1024) || (people.label === "From" ? "(unknown sender)" : "(unknown)"), inline: true },
						{ name: "Mailbox", value: clip(event.mailbox, 1024), inline: true },
						...(event.rule ? [{ name: "Rule", value: clip(event.rule, 1024), inline: true }] : []),
					],
					timestamp: event.receivedAt,
				},
			],
		};
		const url = new URL(secret);
		url.searchParams.set("wait", "true");
		return new Request(url.toString(), {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "CloudMail" },
			body: JSON.stringify(body),
		});
	},

	classify(status: number, headers: Headers, body: string): DeliveryVerdict {
		if (status >= 200 && status < 300) {
			let id: string | null = null;
			try {
				const parsed = JSON.parse(body) as { id?: unknown };
				if (typeof parsed.id === "string") id = parsed.id;
			} catch {
				// a 204 has no body
			}
			return { kind: "ok", remoteId: id };
		}
		const error = clip(body, 200) || `HTTP ${status}`;
		if (status === 429) {
			let after = retryAfterMs(headers.get("retry-after"));
			try {
				const parsed = JSON.parse(body) as { retry_after?: unknown };
				if (typeof parsed.retry_after === "number") after = Math.round(parsed.retry_after * 1000);
			} catch {
				// keep the header's value
			}
			return { kind: "retry", status, error, retryAfterMs: after };
		}
		// 401/403: the token was revoked; 404: the webhook was deleted.
		if (status === 401 || status === 403 || status === 404) return { kind: "auth", status, error };
		if (status === 400 || status === 413) return { kind: "reject", status, error };
		return { kind: "retry", status, error, retryAfterMs: retryAfterMs(headers.get("retry-after")) };
	},
};
