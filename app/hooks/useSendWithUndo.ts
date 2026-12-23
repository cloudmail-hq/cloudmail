import { useRef } from "react";
import { dismissToast, errorMessage, showToast } from "~/lib/toast";
import { usePreferenceValues } from "~/queries/preferences";
import {
	useCancelScheduledSend,
	useScheduleEmail,
	useSendScheduledNow,
} from "~/queries/scheduled-sends";
import { SendAttempts } from "~/lib/send-attempt";
import { repeatedSendNotice, sendNowNotice } from "~/lib/send-now-outcome";
import api from "~/services/api";
import type { Email } from "~/types";

/**
 * The window used when preferences have not been read yet.
 *
 * Long enough to notice a mistake, short enough that mail doesn't feel stuck. The
 * live value comes from `preferences.sending.undoWindowSeconds`; this remains the
 * default that record is created with, and the fallback on the first paint before
 * the request lands.
 */
export const UNDO_SEND_WINDOW_SECONDS = 30;

/**
 * The floor on a configured window, mirrored from `workers/lib/preferences.ts`.
 *
 * Below this a toast cannot realistically be read and clicked, so a shorter value
 * would advertise a safety net that does not exist. Zero is expressed by turning
 * the feature off, not by shrinking the window to nothing.
 */
export const MIN_UNDO_WINDOW_SECONDS = 5;

/**
 * With the delay off, how long the server waits before it sends a message by
 * itself. The app asks for it to go out at once; this is for a tab that closed,
 * or lost its connection, between the two requests.
 */
export const DIRECT_SEND_FALLBACK_SECONDS = 15;

type QueuedEmail = Record<string, unknown> & { delay_seconds: number; supersedes_draft_id?: string };

interface SendWithUndoArgs {
	mailboxId: string;
	/** Same shape as a normal send body: to/cc/bcc/from/subject/html/text/… */
	email: Record<string, unknown>;
	/**
	 * The message being answered or forwarded, if any. Passed to the server so it
	 * can rebuild the `References` chain from the original's ancestry — which the
	 * client doesn't have.
	 */
	replyToEmailId?: string;
	/** Only a reply marks the thread read; a forward does not. */
	threadedMode?: "reply" | "forward";
	/**
	 * The draft this send was composed from, if any.
	 *
	 * Handed to the server so the row goes as part of accepting the send, rather
	 * than in a follow-up `DELETE …?permanent=1` from here. That follow-up made
	 * sending a draft require `deletePermanently` — which the `agent` preset does
	 * not hold — so the send was accepted and then reported as failed, and the
	 * obvious response was to press Send again and queue a second copy.
	 */
	supersedesDraftId?: string;
	/**
	 * What this message is written in, the same at every press of Send: an
	 * unanswered send is repeated only from there. The composer's own object,
	 * since its row can still change; else the stored draft.
	 */
	draft?: unknown;
}

/**
 * Send a message, with an undo window when the user wants one.
 *
 * With the delay on, the message is queued and a toast offers to pull it back.
 * The wait happens server-side — the message sits in the Scheduled folder until a
 * Durable Object alarm delivers it — so the window survives closing the tab, and
 * cancelling drops the message into Drafts instead of discarding what the user
 * wrote.
 *
 * With the delay off (`preferences.sending.undoWindowEnabled === false`) the
 * message takes the same path, and the app asks for it to be sent the moment it
 * is queued. It used to go to `POST …/emails`, which knows neither the message
 * being answered nor the draft: replies left their conversation, and the draft
 * of every sent message stayed in Drafts.
 *
 * Shared by the compose form and the "send draft" action in the email panel so
 * the two can't drift into offering undo in only one place.
 */
export function useSendWithUndo() {
	const scheduleEmail = useScheduleEmail();
	const cancelScheduled = useCancelScheduledSend();
	const sendNow = useSendScheduledNow();
	const attempts = useRef(new SendAttempts<QueuedEmail>()).current;
	const { sending } = usePreferenceValues();

	/**
	 * Ask for a queued message to go out now, and say what became of it.
	 *
	 * `mutateAsync` here and for Undo below: the composer this runs in has closed
	 * by the time of the answer, and callbacks given to `mutate` are dropped then.
	 */
	const deliverNow = (mailboxId: string, emailId: string) =>
		void sendNow.mutateAsync({ mailboxId, emailId }).then(
			() => showToast({ kind: "success", message: "Message sent." }),
			(error) => showToast(sendNowNotice(error)),
		);

	/**
	 * The toast is the only way to reach Undo, so it has to outlive the default
	 * dismiss delay — otherwise the button vanishes while the send is still
	 * cancellable.
	 *
	 * It carries Send now beside Undo because the wait applies to messages the
	 * user is certain about too. Without a way out of the front of the window the
	 * only remedy for "go, now" is to watch the countdown, and the message looks
	 * stuck.
	 *
	 * `windowSeconds` is passed in rather than read here so the countdown the user
	 * reads and the delay the server was actually given come from one value. Two
	 * independent reads could disagree — the toast promising 30s over a 10s
	 * schedule would offer an Undo that is already too late.
	 */
	const offerUndo = (
		mailboxId: string,
		emailId: string,
		windowSeconds: number,
	) => {
		showToast({
			// Scoped to the queued message so two sends in a row each get their
			// own undo rather than one replacing the other.
			id: `undo-send:${emailId}`,
			message: `Sending in ${windowSeconds}s`,
			durationMs: windowSeconds * 1000,
			action: {
				label: "Undo",
				onClick: (dismiss) =>
					void cancelScheduled.mutateAsync({ mailboxId, emailId }).then(
						() => {
							dismiss();
							showToast({ kind: "success", message: "Send undone. Saved to Drafts." });
						},
						// A 409 means delivery already started. Say so rather than
						// letting the user believe they stopped it.
						(err) => {
							dismissToast(`undo-send:${emailId}`);
							showToast({ kind: "error", message: errorMessage(err, "Too late to undo — the message has gone out.") });
						},
					),
			},
			actions: [
				{
					label: "Send now",
					onClick: (dismiss) => {
						/**
						 * Dismissed before the request rather than after it.
						 *
						 * The card's whole purpose is to offer a choice that is still
						 * open, and it stops being open the moment this is clicked. Leaving
						 * Undo on screen during the round trip invites a second click that
						 * can only ever lose the race and report failure.
						 */
						dismiss();
						deliverNow(mailboxId, emailId);
					},
				},
			],
		});
	};

	return async function sendWithUndo({
		mailboxId,
		email,
		replyToEmailId,
		threadedMode,
		supersedesDraftId,
		draft = supersedesDraftId,
	}: SendWithUndoArgs): Promise<{ id: string; /** The draft the server was told to remove. */ replaced: string | undefined }> {
		/**
		 * Read once, then used for both the schedule and the countdown.
		 *
		 * Clamped defensively: the API and the stored schema both bound this, but a
		 * cached record from a build with a different range would otherwise put a
		 * value on the wire that the server rejects — turning a stale preference
		 * into a failed send rather than a slightly wrong countdown.
		 */
		const windowSeconds = Math.max(
			MIN_UNDO_WINDOW_SECONDS,
			sending.undoWindowSeconds || UNDO_SEND_WINDOW_SECONDS,
		);

		// The draft is not part of what makes it the same message: a late autosave
		// may have given it one between two presses.
		const { key, request } = attempts.begin(
			draft,
			JSON.stringify([mailboxId, email, replyToEmailId, threadedMode]),
			() => ({
				...email,
				...(replyToEmailId
					? { reply_to_email_id: replyToEmailId, threaded_mode: threadedMode ?? "reply" }
					: {}),
				...(supersedesDraftId ? { supersedes_draft_id: supersedesDraftId } : {}),
				delay_seconds: sending.undoWindowEnabled ? windowSeconds : DIRECT_SEND_FALLBACK_SECONDS,
			}),
		);
		let result: Awaited<ReturnType<typeof scheduleEmail.mutateAsync>>;
		try {
			result = await scheduleEmail.mutateAsync({ mailboxId, email: request, idempotencyKey: key });
			attempts.end(draft, key);
		} catch (error) {
			attempts.end(draft, key, error);
			throw error;
		}

		const accepted = { id: result.id, replaced: request.supersedes_draft_id };
		let seconds = windowSeconds;
		if (result.replayed) {
			// The first request got through and took its course: say how that went.
			const notice = repeatedSendNotice(await (api.getEmail(mailboxId, result.id) as Promise<Email>).catch(() => null));
			if (notice) {
				showToast(notice);
				return accepted;
			}
			seconds = Math.min(windowSeconds, Math.floor(result.remainingMs / 1000));
		}

		// With the delay off, or used up, there is nothing to undo, and a card would be a lie.
		if (sending.undoWindowEnabled && seconds >= MIN_UNDO_WINDOW_SECONDS) offerUndo(mailboxId, result.id, seconds);
		else deliverNow(mailboxId, result.id);
		return accepted;
	};
}
