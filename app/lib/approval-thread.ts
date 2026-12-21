/**
 * How the approval page lays out the conversation a held reply answers.
 *
 * Oldest first, so the draft under it reads as the next message. The message
 * the draft answers opens; when it cannot be found (deleted, or a Message-ID we
 * never stored), the newest does. A long conversation hides its older messages
 * behind one button, keeping the answered message and the ones around it.
 */

import { bareMessageId } from "shared/message-ids";
import { Folders } from "shared/folders";
import type { HeldMessage, SendApproval } from "~/services/api";
import type { Attachment, Email } from "~/types";
import { getHeldAttachmentUrl } from "~/lib/utils";

/** Messages shown before the rest fold behind "Show N earlier". */
export const VISIBLE_TAIL = 3;

export interface ConversationLayout {
	/** Oldest first. */
	messages: Email[];
	/** The message the draft answers, or the newest. Null for an empty thread. */
	targetId: string | null;
	/** How many of the oldest messages fold away until the reviewer asks. */
	hiddenCount: number;
}

function sameId(email: Email, ref: string): boolean {
	const bare = bareMessageId(ref).toLowerCase();
	if (!bare) return false;
	if (email.id.toLowerCase() === bare) return true;
	return !!email.message_id && bareMessageId(email.message_id).toLowerCase() === bare;
}

export function conversationLayout(thread: Email[], inReplyTo: string | null | undefined): ConversationLayout {
	const messages = [...thread].sort((a, b) => {
		const d = new Date(a.date).getTime() - new Date(b.date).getTime();
		return d !== 0 ? d : a.id.localeCompare(b.id);
	});
	if (messages.length === 0) return { messages, targetId: null, hiddenCount: 0 };
	const targetIndex = inReplyTo ? messages.findIndex((m) => sameId(m, inReplyTo)) : -1;
	const index = targetIndex === -1 ? messages.length - 1 : targetIndex;
	// Keep the answered message visible even when newer ones follow it.
	const firstVisible = Math.min(index, Math.max(0, messages.length - VISIBLE_TAIL));
	// Folding one message saves nothing: the button would take its place.
	const hiddenCount = firstVisible > 1 ? firstVisible : 0;
	return { messages, targetId: messages[index]!.id, hiddenCount };
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** Exactly the stored body: what approve sends, minus tracking. Plain text stays as written, line for line. */
export function heldBodyHtml(m: Pick<HeldMessage, "html" | "text">): string {
	if (m.html) return m.html;
	return m.text ? `<pre style="white-space:pre-wrap;font:inherit;margin:0">${escapeHtml(m.text)}</pre>` : "<p><em>(empty body)</em></p>";
}

/**
 * A held message as an `Email`, so the approval page renders it with the same
 * `MessageCard` as the thread above it. In the Drafts folder, because a draft
 * body is shown exactly as written (no link cleaning).
 *
 * Only the inline parts go on the Email, each pointing at the approval's own
 * attachment route, so the `cid:` images the body draws resolve there. Files
 * are listed by name under the card instead, and remote images stay blocked.
 */
export function heldAsEmail(
	approval: Pick<SendApproval, "id" | "created_at" | "revised_at" | "thread_id" | "in_reply_to">,
	message: HeldMessage,
	index: number,
	mailboxId: string,
): Email {
	const from = typeof message.from === "string" ? { email: message.from, name: null } : message.from;
	return {
		id: `held:${approval.id}:${index}`,
		thread_id: approval.thread_id ?? null,
		folder_id: Folders.DRAFT,
		subject: message.subject,
		sender: from.email,
		sender_name: from.name || null,
		recipient: message.to.join(", "),
		cc: message.cc.length ? message.cc.join(", ") : undefined,
		bcc: message.bcc.length ? message.bcc.join(", ") : undefined,
		date: approval.revised_at || approval.created_at,
		read: true,
		starred: false,
		body: heldBodyHtml(message),
		in_reply_to: approval.in_reply_to ?? null,
		attachments: heldInlineParts(approval.id, message, index, mailboxId),
	};
}

/**
 * An inline image the held body draws with `cid:`: shown in the card, so not
 * listed as a file. `drawn` is `drawnContentIds(message.html)`.
 */
export function isDrawnImage(a: HeldMessage["attachments"][number], drawn: Set<string>): boolean {
	const cid = a.content_id?.trim().replace(/^<|>$/g, "").trim().toLowerCase();
	return a.disposition === "inline" && !!cid && a.type.toLowerCase().startsWith("image/") && drawn.has(cid);
}

/** Content-IDs an `<img src>` draws, lowercased. Text that only mentions `cid:` does not count. */
function drawnContentIds(html: string | null): Set<string> {
	const ids = new Set<string>();
	if (!html) return ids;
	for (const m of html.matchAll(/<img\b[^>]*?\ssrc=(["'])cid:([^"'\s>]+)\1/gi)) {
		ids.add(m[2]!.replace(/^<|>$/g, "").trim().toLowerCase());
	}
	return ids;
}

/** A held message's drawn `cid:` images as attachments served by the approval route. */
function heldInlineParts(approvalId: string, message: HeldMessage, index: number, mailboxId: string): Attachment[] {
	const drawn = drawnContentIds(message.html);
	const out: Attachment[] = [];
	message.attachments.forEach((a, i) => {
		if (!isDrawnImage(a, drawn)) return;
		const cid = a.content_id!.trim().replace(/^<|>$/g, "").trim();
		out.push({
			id: `held:${approvalId}:${index}:${i}`,
			filename: a.filename,
			mimetype: a.type,
			size: 0,
			content_id: cid,
			disposition: "inline",
			url: getHeldAttachmentUrl(mailboxId, approvalId, index, i, { inline: true, sig: a.sig }),
		});
	});
	return out;
}

/**
 * The search params once approval `id` has finished, or null to leave the page
 * as it is because the reviewer has since opened another one.
 *
 * Read from the live `location.search`: an approve or reject that started on A
 * finishes in a closure whose router params still say A, so they cannot tell.
 */
export function searchWithoutApproval(search: string, id: string): URLSearchParams | null {
	const params = new URLSearchParams(search);
	if (params.get("id") !== id) return null;
	params.delete("id");
	return params;
}
