/**
 * ntfy: a push notification to a phone, through ntfy.sh or a self-hosted server.
 *
 * Published as JSON to the server's root (`POST https://<server>/` with
 * `topic`, `title`, `message`, `click`), which carries UTF-8 safely where
 * headers would not. A protected topic logs in with ntfy's `?auth=` query
 * parameter, kept on the URL. Limits: 4,096 bytes of message. The server is
 * any public https host (checked when the connection is saved, and again
 * before every request: the host must be the topic URL's own).
 *
 * Answers: 200; 401/403 a refused login (pause); 429 too many (Retry-After);
 * 400/413 refused for good.
 */

import type { ConnectionOptions, NotifyEvent } from "../../../shared/adapters";
import { classifyCommon, clip, peopleLine, titleLine, type Adapter, type DeliveryVerdict } from "./index";

/** The publish URL (server root, keeping `?auth=`) and topic of a topic URL. */
export function ntfyTarget(secret: string): { url: string; topic: string } {
	const topicUrl = new URL(secret);
	const topic = topicUrl.pathname.replace(/^\//, "").replace(/\/$/, "");
	const root = new URL("/", topicUrl);
	root.search = topicUrl.search;
	return { url: root.toString(), topic };
}

export const ntfyAdapter: Adapter = {
	type: "ntfy",

	render(event: NotifyEvent, secret: string, _options: ConnectionOptions): Request {
		const { url, topic } = ntfyTarget(secret);
		const people = peopleLine(event);
		const message = [`${people.label} ${clip(people.value, 200)} · ${event.mailbox}`, ...(event.snippet ? [clip(event.snippet, 600)] : [])].join("\n");
		return new Request(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "CloudMail" },
			body: JSON.stringify({
				topic,
				title: clip(titleLine(event), 200),
				message,
				tags: ["email"],
				...(event.link ? { click: event.link } : {}),
			}),
		});
	},

	classify(status: number, headers: Headers, body: string): DeliveryVerdict {
		// ntfy answers 404 only for a wrong path, which a checked topic URL cannot be: retry, do not pause.
		if (status === 404) return { kind: "retry", status, error: clip(body, 200) || "HTTP 404", retryAfterMs: null };
		return classifyCommon(status, headers, body);
	},
};
