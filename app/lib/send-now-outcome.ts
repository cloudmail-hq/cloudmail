import { UNCONFIRMED_SEND_NOTICE } from "../../shared/send-errors";
import { Folders } from "../../shared/folders";
import { ApiError } from "~/services/api";
import type { Email } from "~/types";
import { errorMessage, type ToastInit } from "~/lib/toast";

/**
 * What to tell the person when asking for a queued message to go out at once
 * did not answer "sent".
 *
 * Only `send_failed` means that it will not go out. In every other case the
 * message went, is on its way, or waits on the server for its next try, and
 * "could not send" would make someone send it a second time.
 */
export function sendNowNotice(error: unknown): Pick<ToastInit, "kind" | "message" | "durationMs"> {
	const code = error instanceof ApiError ? error.body.code : undefined;
	// No answer, or one that says nothing (the server failed on the way). The
	// message was queued before this request, and the server sends it by itself.
	if (!(error instanceof ApiError) || (error.status >= 500 && error.status !== 503 && !code)) {
		return { kind: "warning", message: "The app got no answer. The message goes out by itself: look for it in Sent, Scheduled or Drafts.", durationMs: 10_000 };
	}
	// Refused before the message was looked at (signed out, too many requests):
	// it is queued all the same.
	if ([401, 403, 408, 429].includes(error.status)) {
		return { kind: "warning", message: "The message is in Scheduled and goes out by itself.", durationMs: 10_000 };
	}
	const reason = errorMessage(error, "Could not send the message.");
	if (error.status === 409) {
		// The server's own timer was first.
		return /already sending/i.test(reason)
			? { kind: "info", message: "Sending…" }
			: /already sent/i.test(reason)
				? { kind: "success", message: "Message sent." }
				: { kind: "error", message: reason, durationMs: 0 };
	}
	if (code === "send_unconfirmed") return { kind: "warning", message: UNCONFIRMED_SEND_NOTICE, durationMs: 0 };
	if (code === "send_will_retry") {
		return {
			kind: "warning",
			message: `Not sent yet. It waits in Scheduled and is tried again by itself, so there is no need to send it again. ${reason.replace(/^Delivery failed, and will be retried: /, "")}`,
			durationMs: 0,
		};
	}
	// Over the mailbox's own limit: it stays queued.
	if (error.status === 503) return { kind: "warning", message: `Not sent yet. It waits in Scheduled. ${reason}`, durationMs: 0 };
	// The composer has closed, so this is where the person learns of it: it stays until closed.
	return { kind: "error", message: reason, durationMs: 0 };
}

/**
 * What became of a message whose first request to send it was never answered,
 * once a repeat has named it. Null: it still waits in Scheduled.
 */
export function repeatedSendNotice(
	email: Pick<Email, "folder_id" | "delivery_status" | "delivery_error"> | null,
): Pick<ToastInit, "kind" | "message" | "durationMs"> | null {
	if (!email) return { kind: "info", message: "This message was accepted before. Look for it in Sent, Scheduled or Drafts.", durationMs: 0 };
	if (email.folder_id === Folders.SCHEDULED) return null;
	if (email.folder_id === Folders.DRAFT) {
		return { kind: "error", message: ["The message was not sent. It is in Drafts.", email.delivery_error].filter(Boolean).join(" "), durationMs: 0 };
	}
	// Moved on from Drafts since, to the bin for example.
	if (email.delivery_status === "failed" || email.delivery_status === "bounced") {
		return { kind: "error", message: ["The message did not arrive.", email.delivery_error].filter(Boolean).join(" "), durationMs: 0 };
	}
	if (email.delivery_status === "queued") return { kind: "warning", message: UNCONFIRMED_SEND_NOTICE, durationMs: 0 };
	return { kind: "success", message: "Message sent." };
}

/** What to tell whoever pressed Approve when the answer was not "sent". They may have left the page by then. */
export function approveNotice(error: unknown): Pick<ToastInit, "kind" | "message" | "durationMs"> {
	const code = error instanceof ApiError ? error.body.code : undefined;
	// The server's words: for several messages they say how far it got.
	if (code === "send_unconfirmed") return { kind: "warning", message: errorMessage(error, UNCONFIRMED_SEND_NOTICE), durationMs: 0 };
	// 502 and 503 with a reason are answers about this message. Without one they
	// come from the network in between and say nothing about it, like any other server error.
	if (!(error instanceof ApiError) || (error.status >= 500 && !((error.status === 502 || error.status === 503) && error.body.error))) {
		return {
			kind: "warning",
			message: "The app got no answer, so it is not known yet whether the message was sent. Look at this approval again in a few minutes before you do anything.",
			durationMs: 0,
		};
	}
	return { kind: "error", message: errorMessage(error, "Could not send it."), durationMs: 0 };
}
