/**
 * How the approval page lays out the conversation a held reply answers.
 *
 * Oldest first, so the draft under it reads as the next message. The message
 * the draft answers opens; when it cannot be found (deleted, or a Message-ID we
 * never stored), the newest does. A long conversation hides its older messages
 * behind one button, keeping the answered message and the ones around it.
 */

import { bareMessageId } from "shared/message-ids";
import type { Email } from "~/types";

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

/**
 * How the held message relates to its conversation. Only the reply and forward
 * kinds say which it is; a scheduled or plain send that joins a thread can be
 * either, so it gets wording that claims neither.
 */
export type ConversationMode = "reply" | "forward" | "thread";

const REPLY_KINDS: ReadonlySet<string> = new Set(["send_reply", "rest_reply"]);
const FORWARD_KINDS: ReadonlySet<string> = new Set(["forward_email", "rest_forward"]);

export function conversationMode(kind: string): ConversationMode {
	return REPLY_KINDS.has(kind) ? "reply" : FORWARD_KINDS.has(kind) ? "forward" : "thread";
}

/** Headings for the conversation and for the held message under it. */
export const MODE_LABELS: Record<ConversationMode, { conversation: string; held: string }> = {
	reply: { conversation: "Conversation it replies to", held: "Reply" },
	forward: { conversation: "Message being forwarded", held: "Forward" },
	thread: { conversation: "Conversation it belongs to", held: "Message" },
};
