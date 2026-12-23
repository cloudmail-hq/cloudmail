/**
 * The `TicketEvent` a mailbox hands a ticket connection for one stored
 * message (see shared/adapters.ts): pure, so it is tested without a mailbox.
 */

import { TICKET_TEXT_LIMIT, type TicketEvent } from "../../shared/adapters";
import { htmlToTextLines } from "../../shared/html-text";
import { looksLikeHtml, splitQuotedBody, splitQuotedText } from "../../shared/quoted-text";

/** A Message-ID as tickets key it: no angle brackets, no spaces, lowercase. Null when empty or absurd. */
export function normalizeMessageId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const bare = value.trim().replace(/^<+/, "").replace(/>+$/, "").trim().toLowerCase();
	if (!bare || bare.length > 500 || /\s/.test(bare)) return null;
	return bare;
}

/** Every id in a References value: a JSON list (as stored), or a header string with `<…>` ids. */
export function parseReferences(raw: unknown): string[] {
	let items: unknown[] = [];
	if (Array.isArray(raw)) items = raw;
	else if (typeof raw === "string" && raw.trim()) {
		try {
			const parsed = JSON.parse(raw);
			items = Array.isArray(parsed) ? parsed : [raw];
		} catch {
			items = raw.match(/<[^<>\s]+>/g) ?? raw.split(/\s+/);
		}
	}
	// A Set: a hostile header can carry tens of thousands of ids.
	const ids = new Set<string>();
	for (const item of items) {
		const id = normalizeMessageId(item);
		if (id) ids.add(id);
	}
	// The newest ancestors are at the end; keep those when there are too many.
	return [...ids].slice(-50);
}

/** Lines a sender wrote between or after ">" quotes (answers under each question). */
function answersBetweenQuotes(quoted: string): string {
	const lines = quoted.split(/\r?\n/);
	const first = lines.findIndex((line) => /^\s*>/.test(line));
	// No ">" lines: an Outlook-style history, where nothing below the divider is new.
	if (first === -1) return "";
	const rest = lines.slice(first).filter((line) => !/^\s*>/.test(line)).join("\n");
	// An older message below the answers, under a divider or its own headers, is
	// history too. (The split needs a line above the history, so it gets one.)
	return splitQuotedText(`.\n${rest}`).visible.slice(1).trim();
}

/** What the sender wrote, as plain text: the quoted history left out, cut to {@link TICKET_TEXT_LIMIT}. */
export function ticketText(body: string | null | undefined): string {
	const { visible, quoted } = splitQuotedBody(body ?? "");
	const text = looksLikeHtml(body ?? "")
		? htmlToTextLines(visible)
		: [visible.replace(/\r\n/g, "\n").trim(), answersBetweenQuotes(quoted)].filter(Boolean).join("\n\n");
	return text.length <= TICKET_TEXT_LIMIT ? text : `${text.slice(0, TICKET_TEXT_LIMIT - 1)}…`;
}

export function ticketEventFromRow(
	row: {
		id: string;
		subject: string | null;
		sender: string | null;
		sender_name: string | null;
		body: string | null;
		date: string | null;
		message_id: string | null;
		in_reply_to: string | null;
		email_references: string | null;
	},
	ctx: { mailbox: string; deliveredTo: string; receivedId?: string | null; rule: string | null; link: string | null },
): TicketEvent {
	return {
		mailbox: ctx.mailbox,
		emailId: row.id,
		deliveredTo: ctx.deliveredTo.trim().toLowerCase(),
		messageId: normalizeMessageId(row.message_id),
		receivedId: ctx.receivedId ?? null,
		inReplyTo: normalizeMessageId(row.in_reply_to),
		references: parseReferences(row.email_references),
		rule: ctx.rule,
		subject: (row.subject ?? "").slice(0, 500),
		from: row.sender ?? "",
		fromName: row.sender_name,
		text: ticketText(row.body),
		receivedAt: row.date ?? new Date().toISOString(),
		link: ctx.link,
	};
}
