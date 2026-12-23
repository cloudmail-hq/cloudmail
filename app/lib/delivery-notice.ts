/**
 * The words of the banner the reading pane shows on a message that did not
 * get there. Kept out of the component and pure, so what each case says can
 * be tested without rendering.
 */

import { isMissedSendError } from "../../shared/send-errors";

export interface DeliveryNotice {
	title: string;
	body: string;
	/**
	 * The stored reason, shown word for word under the body: the provider's or
	 * the remote server's own text. Null when the body already says it.
	 */
	detail: string | null;
	/** Label of the button that reopens the draft in the composer, or null for none. */
	action: string | null;
}

export function deliveryNotice(input: {
	status: "failed" | "bounced";
	/** Whether the message is a draft that can be reopened. */
	isDraft: boolean;
	error: string | null | undefined;
}): DeliveryNotice {
	const detail = input.error?.trim() || null;

	if (input.status === "bounced") {
		// Accepted and then refused downstream: resending the same message to
		// the same address just reproduces it, and there is no draft to reopen.
		return { title: "Delivery failed", body: "The receiving server rejected this message.", detail, action: null };
	}

	if (isMissedSendError(input.error)) {
		// Not a delivery failure this time: the scheduled time went by while
		// scheduled sending was not running, and the message was held back
		// rather than sent late. An earlier attempt may have failed for a
		// reason of its own, which is kept after "Before that:".
		const earlier = /\bBefore that: (.+)$/s.exec(input.error ?? "")?.[1]?.trim() || null;
		return {
			title: "Not sent: it was more than a day late",
			body: input.isDraft
				? "This message was scheduled, but sending was not running at its time, and more than a day had passed when it started again. It was not sent and will not go out by itself. It's saved here as a draft: open it to send it now."
				: "This message was scheduled, but sending was not running at its time, and more than a day had passed when it started again. It was not sent and will not go out by itself.",
			detail: earlier ? `An earlier attempt had failed: ${earlier}` : null,
			action: input.isDraft ? "Review and send" : null,
		};
	}

	if (input.isDraft) {
		// Reopening the composer rather than firing a send straight off: the
		// send failed for a reason, and the address is the most likely one.
		return { title: "Couldn't be sent", body: "It wasn't sent. It's saved here as a draft.", detail, action: "Retry" };
	}
	return {
		title: "Couldn't be sent",
		body: "The sending provider didn't accept this message, so it wasn't delivered.",
		detail,
		action: null,
	};
}
