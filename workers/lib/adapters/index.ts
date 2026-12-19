/**
 * The adapter contract: how a notification becomes one HTTP request, and how
 * the answer is read. Pure apart from building the Request, so every adapter
 * is unit tested without a network.
 *
 * ConnectorDO imports an adapter only when a job for it runs, so adapters
 * nobody installed are never loaded.
 */

import type { AdapterType, NotifyEvent } from "../../../shared/adapters";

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
	/** The request for one notification. `secret` is the decrypted credential. */
	render(event: NotifyEvent, secret: string): Request;
	/** What the answer means. */
	classify(status: number, headers: Headers, body: string): DeliveryVerdict;
}

/** Load an adapter's code; only ConnectorDO calls this, and only for a job it is about to send. */
export async function loadAdapter(type: AdapterType): Promise<Adapter> {
	switch (type) {
		case "discord":
			return (await import("./discord")).discordAdapter;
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
