/**
 * The ticket adapter contract (GitHub Issues, Linear): how a conversation
 * becomes an issue and each reply a comment, and how the answers are read.
 * Like the notify adapters, pure apart from building Requests, so every one is
 * tested without a network.
 *
 * Duplicates are the hard part (see the design's "Tickets without
 * duplicates"); ConnectorDO runs the state machine, and an adapter says which
 * way it avoids a second issue after an ambiguous failure:
 *   - `search`: the issue carries a marker (a label and a body footer), and
 *     after an ambiguous failure the connection searches for the marker
 *     before creating again (GitHub, later Jira);
 *   - `client_id`: the create names the issue's id itself (a UUID v5 of the
 *     job), so a retry names the same issue and "already exists" counts as
 *     created (Linear).
 */

import type { AdapterType, ConnectionOptions, TicketEvent } from "../../../shared/adapters";
import { clip, retryAfterMs } from "./index";

/** An issue (or comment) on the remote service. */
export interface RemoteTicket {
	/** The service's own id (GitHub's issue number, Linear's issue UUID). Comments use it to address the issue. */
	remoteId: string;
	/** What people call it: `#12`, `ENG-42`. */
	remoteKey: string;
	url: string | null;
}

/** How a create or comment went. */
export type TicketVerdict =
	/**
	 * Done: the issue (or comment) exists. `markerDropped`: the service made the
	 * issue without its marker label (GitHub drops labels on new issues unless
	 * the token's account can push), so a search can never find it.
	 */
	| { kind: "ok"; ticket: RemoteTicket; markerDropped?: boolean }
	/** The service says the client-named issue already exists: read it back. */
	| { kind: "exists" }
	/**
	 * Try again later. `ambiguous`: the request reached the service and it may
	 * have acted on it (a 5xx), so a search-type adapter searches first.
	 */
	| { kind: "retry"; status: number; error: string; retryAfterMs: number | null; ambiguous: boolean }
	/** The credential was refused, or the repository or team is gone: pause the connection. */
	| { kind: "auth"; status: number; error: string }
	/** Refused for good (malformed, too large). */
	| { kind: "reject"; status: number; error: string };

export type SearchVerdict =
	| { kind: "found"; ticket: RemoteTicket }
	| { kind: "none" }
	/** Not an answer to rely on: wait for the next attempt, and do not create. */
	| { kind: "inconclusive"; status: number; error: string; retryAfterMs: number | null }
	/** The service will not run this search for this credential, now or later: nobody but a person can tell. */
	| { kind: "refused"; status: number; error: string }
	| { kind: "auth"; status: number; error: string };

/** What a create needs besides the message: the marker and the client-chosen id, both fixed before any call. */
export interface CreateContext {
	/** `cm-` and 16 hex characters: a label (GitHub) and a footer line. */
	marker: string;
	/** UUID v5 of the create job's id. */
	clientId: string;
}

export interface TicketAdapter {
	type: AdapterType;
	dedup: "search" | "client_id";
	create(event: TicketEvent, secret: string, options: ConnectionOptions, ctx: CreateContext): Request;
	parseCreate(status: number, headers: Headers, body: string, ctx?: { marker: string }): TicketVerdict;
	/** `search` adapters: find the issue carrying this marker. */
	search?(secret: string, options: ConnectionOptions, marker: string): Request;
	parseSearch?(status: number, headers: Headers, body: string, marker?: string): SearchVerdict;
	/**
	 * `search` adapters: find the issue by the marker in its text, for when the
	 * label is gone. A token that cannot search answers `refused`, never
	 * `none`: that is not proof that there is no issue.
	 */
	searchText?(secret: string, options: ConnectionOptions, marker: string): Request;
	parseSearchText?(status: number, headers: Headers, body: string, marker?: string): SearchVerdict;
	/** `client_id` adapters: read the issue that already exists. */
	readBack?(secret: string, options: ConnectionOptions, clientId: string): Request;
	parseReadBack?(status: number, headers: Headers, body: string): TicketVerdict;
	comment(event: TicketEvent, secret: string, options: ConnectionOptions, ticket: RemoteTicket, ctx: { clientId: string }): Request;
	parseComment(status: number, headers: Headers, body: string): TicketVerdict;
	/** A read-only call that proves the credential and the repository or team, for "Test". */
	check(secret: string, options: ConnectionOptions): Request;
	parseCheck(
		status: number,
		headers: Headers,
		body: string,
	): { ok: true; detail: string; markerDropped?: boolean } | { ok: false; status: number; error: string };
}

export async function loadTicketAdapter(type: AdapterType): Promise<TicketAdapter | null> {
	switch (type) {
		case "github":
			return (await import("./github")).githubAdapter;
		case "linear":
			return (await import("./linear")).linearAdapter;
		default:
			return null;
	}
}

// ── Ids ────────────────────────────────────────────────────────────

/** The namespace for CloudMail's UUID v5 ids (itself a fixed random UUID). */
export const CLOUDMAIL_UUID_NAMESPACE = "6f1c8f7e-5d0b-4c39-9a51-3b2d6e0c4a17";

/** RFC 9562 UUID version 5 (SHA-1, name-based): the same name always gives the same id. */
export async function uuidV5(name: string, namespace: string = CLOUDMAIL_UUID_NAMESPACE): Promise<string> {
	const ns = namespace.replace(/-/g, "");
	if (!/^[0-9a-f]{32}$/i.test(ns)) throw new Error("uuidV5: the namespace is not a UUID");
	const nsBytes = new Uint8Array(16);
	for (let i = 0; i < 16; i++) nsBytes[i] = Number.parseInt(ns.slice(i * 2, i * 2 + 2), 16);
	const nameBytes = new TextEncoder().encode(name);
	const input = new Uint8Array(16 + nameBytes.length);
	input.set(nsBytes, 0);
	input.set(nameBytes, 16);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The marker for a create job: `cm-` and the first 16 hex characters of its id's SHA-256. */
export async function ticketMarker(createJobId: string): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(createJobId)));
	return `cm-${[...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ── Text ───────────────────────────────────────────────────────────

/**
 * Sender-written text, made safe for a Markdown body: a word joiner after
 * every "@" so an email cannot mention (and notify) people on the service.
 */
export function neutralizeMentions(text: string): string {
	return text.replace(/@/g, "@\u2060");
}

/** "Name <address>", or the address alone. */
function sender(event: TicketEvent): string {
	return event.fromName ? `${event.fromName} <${event.from}>` : event.from || "(unknown sender)";
}

/** The issue's title: the subject, on one line. */
export function ticketTitle(event: TicketEvent, max = 256): string {
	return clip(event.subject || "(no subject)", max);
}

/** The issue's body: who wrote, the text, a link to the message, and the marker footer. */
export function ticketBody(event: TicketEvent, marker: string | null): string {
	const lines = [
		`**From:** ${neutralizeMentions(sender(event))}`,
		`**To:** ${neutralizeMentions(event.deliveredTo)}`,
		`**Received:** ${event.receivedAt}`,
		"",
		neutralizeMentions(event.text.trim()) || "_(no text)_",
		"",
		"---",
		event.link ? `[Open in CloudMail](${event.link})` : "Sent by CloudMail",
	];
	// The footer marker: what a person (or a search) can find the issue by.
	if (marker) lines.push(`<sub>CloudMail ${marker}</sub>`);
	return lines.join("\n");
}

/** A reply's comment: who wrote, and the text. */
export function commentBody(event: TicketEvent): string {
	return [
		`**Reply from ${neutralizeMentions(sender(event))}** · ${event.receivedAt}`,
		"",
		neutralizeMentions(event.text.trim()) || "_(no text)_",
		...(event.link ? ["", `[Open in CloudMail](${event.link})`] : []),
	].join("\n");
}

/** A service's error text, short. */
export function errorText(body: string, status: number): string {
	try {
		const parsed = JSON.parse(body) as { message?: unknown; errors?: { message?: unknown }[] };
		const message = typeof parsed.message === "string" ? parsed.message : typeof parsed.errors?.[0]?.message === "string" ? parsed.errors[0].message : "";
		if (message) return clip(message, 200);
	} catch {
		// not JSON
	}
	return clip(body, 200) || `HTTP ${status}`;
}

export { retryAfterMs };
