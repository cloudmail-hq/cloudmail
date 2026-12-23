/**
 * The words of the notice for sends whose outcome is not known. Pure, so
 * they can be tested without rendering.
 */

import { UNCONFIRMED_SEND_NOTICE } from "../../shared/send-errors";

/** The headline: the one sentence for one message, a count for several. */
export function unconfirmedHeadline(count: number): string {
	if (count <= 1) return UNCONFIRMED_SEND_NOTICE;
	return `We don't know if ${count} messages were sent. Check with the recipients before you send them again.`;
}

/** What to tell the person after "Send again" or "It was sent" could not be done. */
export function unconfirmedActionError(error: unknown, fallback: string): string {
	const message = error instanceof Error ? error.message : "";
	// Another device or a second click got there first: not a failure.
	if (/already been dealt with/i.test(message)) return "This message has already been dealt with.";
	return message || fallback;
}

/** Whether that error means someone else already acted, which the notice treats as done. */
export function alreadyHandled(error: unknown): boolean {
	return error instanceof Error && /already been dealt with/i.test(error.message);
}

/**
 * The stored reason, for showing under the headline: what the provider
 * answered, without the opening sentence the headline has already said.
 */
export function unconfirmedReason(lastError: string | null | undefined): string | null {
	const text = (lastError ?? "").trim();
	if (!text) return null;
	return text.replace(/^It is not known whether this message was sent, so it was not tried again\.\s*/, "") || null;
}
