/**
 * The adapter contract: how a notification becomes one HTTP request, and how
 * the answer is read. Pure apart from building the Request, so every adapter
 * is unit tested without a network.
 *
 * ConnectorDO imports an adapter only when a job for it runs, so adapters
 * nobody installed are never loaded.
 */

import { NOTIFY_TRIGGER_LABELS, type AdapterType, type ConnectionOptions, type NotifyEvent } from "../../../shared/adapters";

/** How a send went, as the queue needs to know it. */
export type DeliveryVerdict =
	/** Accepted. */
	| { kind: "ok"; remoteId: string | null }
	/** Try again later; `retryAfterMs` when the service said how long. */
	| { kind: "retry"; status: number; error: string; retryAfterMs: number | null }
	/** The credential was refused or the destination is gone: pause the connection. */
	| { kind: "auth"; status: number; error: string }
	/** The service refused this message for good (malformed, too large). */
	| { kind: "reject"; status: number; error: string };

export interface Adapter {
	type: AdapterType;
	/**
	 * The request for one notification. `secret` is the decrypted credential;
	 * `options` the connection's plain settings. Throws when the connection is
	 * not ready (a Telegram bot with no paired chat): the job fails with that message.
	 */
	render(event: NotifyEvent, secret: string, options: ConnectionOptions): Request;
	/** What the answer means. */
	classify(status: number, headers: Headers, body: string): DeliveryVerdict;
}

/** Load an adapter's code; only ConnectorDO calls this, and only for a job it is about to send. */
export async function loadAdapter(type: AdapterType): Promise<Adapter> {
	switch (type) {
		case "discord":
			return (await import("./discord")).discordAdapter;
		case "slack":
			return (await import("./slack")).slackAdapter;
		case "telegram":
			return (await import("./telegram")).telegramAdapter;
		case "teams":
			return (await import("./teams")).teamsAdapter;
		case "ntfy":
			return (await import("./ntfy")).ntfyAdapter;
		case "github":
		case "linear":
			// Ticket adapters have their own contract (./ticket.ts) and never post a notification.
			throw new Error(`${type} opens tickets; it does not send notifications`);
	}
}

/** Retry-After as milliseconds: seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(value: string | null, now = Date.now()): number | null {
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
	const at = Date.parse(value);
	return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Collapse whitespace and cut to `max` characters, with an ellipsis. */
export function clip(text: string, max: number): string {
	const clean = String(text ?? "").replace(/\s+/g, " ").trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** "Name <address>", or the address alone. */
export function senderLine(event: NotifyEvent): string {
	return event.fromName ? `${event.fromName} <${event.from}>` : event.from;
}

/** The subject, led by what happened for an event on sent mail ("Bounced: …"). */
export function titleLine(event: NotifyEvent): string {
	const subject = event.subject || "(no subject)";
	return event.trigger ? `${NOTIFY_TRIGGER_LABELS[event.trigger]}: ${subject}` : subject;
}

/** Who the card is about: the sender of incoming mail, or the recipients of sent mail. */
export function peopleLine(event: NotifyEvent): { label: "From" | "To"; value: string } {
	return event.trigger ? { label: "To", value: event.to || "(unknown)" } : { label: "From", value: senderLine(event) };
}

/** The common answers: 2xx ok, 429 wait, 401/403/404 credential gone, 400/413 refused, else retry. */
export function classifyCommon(status: number, headers: Headers, body: string, retryAfterBodyMs: number | null = null): DeliveryVerdict {
	if (status >= 200 && status < 300) return { kind: "ok", remoteId: null };
	const error = clip(body, 200) || `HTTP ${status}`;
	if (status === 429) return { kind: "retry", status, error, retryAfterMs: retryAfterBodyMs ?? retryAfterMs(headers.get("retry-after")) };
	if (status === 401 || status === 403 || status === 404 || status === 410) return { kind: "auth", status, error };
	if (status === 400 || status === 413 || status === 422) return { kind: "reject", status, error };
	return { kind: "retry", status, error, retryAfterMs: retryAfterMs(headers.get("retry-after")) };
}
