// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "~/services/api";
import { showToast } from "~/lib/toast";
import { alreadyHandled, unconfirmedActionError } from "~/lib/unconfirmed-sends";
import { queryKeys } from "./keys";

/**
 * Scheduled send and Undo Send are the same mechanism at different timescales:
 * the message waits in the Scheduled folder until a Durable Object alarm
 * delivers it, and cancelling before then drops it back into Drafts.
 */

/*
 * Queued messages are listed through the Scheduled folder, where they exist as
 * ordinary email rows, so this module carries only the two mutations. The
 * `/scheduled-sends` list endpoint stays available for API consumers that want
 * the delivery metadata.
 *
 * The undo window itself lives with its only consumer, `hooks/useSendWithUndo`.
 */

/**
 * Both the schedule list and the email lists move when a message is queued or
 * cancelled: it enters or leaves the Scheduled folder as a real email row.
 */
function useInvalidateScheduleData() {
	const qc = useQueryClient();
	return (mailboxId: string) => {
		qc.invalidateQueries({ queryKey: queryKeys.scheduledSends.list(mailboxId) });
		qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
		qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
	};
}

/**
 * Queue a message for later delivery.
 *
 * `email` takes the same fields as a normal send plus either `send_at` (ISO) or
 * `delay_seconds`. Undo Send is a short `delay_seconds` — see
 * `hooks/useSendWithUndo`.
 */
export function useScheduleEmail() {
	const invalidate = useInvalidateScheduleData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			email,
			idempotencyKey,
		}: {
			mailboxId: string;
			email: Record<string, unknown> &
				({ send_at: string } | { delay_seconds: number });
			idempotencyKey?: string;
		}) => api.scheduleEmail(mailboxId, email, idempotencyKey),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/**
 * Cancel a pending send. The message lands in Drafts rather than being
 * discarded, so nothing the user wrote is lost.
 *
 * Fails with 409 once delivery has started — the caller should surface that
 * rather than treating it as a silent no-op.
 */
export function useCancelScheduledSend() {
	const invalidate = useInvalidateScheduleData();
	return useMutation({
		mutationFn: ({ mailboxId, emailId }: { mailboxId: string; emailId: string }) =>
			api.cancelScheduledSend(mailboxId, emailId),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/**
 * Send a queued message immediately instead of waiting for its alarm.
 *
 * The opposite of `useCancelScheduledSend` and the other action offered during
 * the undo window. Delivery runs on the server through the same path the alarm
 * uses, so this moves the message from Scheduled to Sent exactly once.
 *
 * Fails with 409 if the alarm got there first, 503 while the mailbox is over its
 * send quota — in which case the message stays queued rather than being lost.
 */
export function useSendScheduledNow() {
	const invalidate = useInvalidateScheduleData();
	return useMutation({
		mutationFn: ({ mailboxId, emailId }: { mailboxId: string; emailId: string }) =>
			api.sendScheduledNow(mailboxId, emailId),
		// Also on an error: a refused message has moved to Drafts, and the lists
		// would otherwise go on showing it in Scheduled.
		onSettled: (_data, _error, { mailboxId }) => invalidate(mailboxId),
	});
}

/**
 * Sends whose provider gave no clear answer, so it is not known whether they
 * went out. They wait, on the server, until a person chooses.
 *
 * `expected` is the count from the mailbox's state poll: the list is fetched
 * only while there is something to show, again whenever the count moves, and
 * (through the live-update invalidation of this key) whenever anything in the
 * mailbox changes, so a notice never keeps showing a message that has since
 * been dealt with on another device.
 */
export function useUnconfirmedSends(mailboxId: string | undefined, expected: number) {
	return useQuery({
		queryKey: [...queryKeys.scheduledSends.list(mailboxId ?? ""), "unconfirmed", expected] as const,
		queryFn: ({ signal }) => api.listUnconfirmedSends(mailboxId!, { signal }),
		enabled: !!mailboxId && expected > 0,
		// Coming back to a mailbox asks again: another device may have dealt with
		// one of them and added another, with the count unchanged.
		staleTime: 0,
	});
}

/** Sends given up on lately that nobody has dealt with; `expected` as in {@link useUnconfirmedSends}. */
export function useFailedSends(mailboxId: string | undefined, expected: number) {
	return useQuery({
		queryKey: [...queryKeys.scheduledSends.list(mailboxId ?? ""), "failed", expected] as const,
		queryFn: ({ signal }) => api.listFailedSends(mailboxId!, { signal }),
		enabled: !!mailboxId && expected > 0,
		staleTime: 0,
	});
}

/** End the notice for one of them. The message stays in Drafts. */
export function useDismissFailedSend() {
	const invalidate = useInvalidateScheduleData();
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, emailId }: { mailboxId: string; emailId: string }) => api.cancelScheduledSend(mailboxId, emailId),
		onError: () => showToast({ kind: "error", message: "That could not be dismissed. Try again." }),
		onSettled: (_data, _error, { mailboxId }) => {
			invalidate(mailboxId);
			qc.invalidateQueries({ queryKey: ["mailbox-state", mailboxId] });
		},
	});
}

/**
 * The toasts live here, not at the call site: the notice's row can leave the
 * screen while the request is still in flight (the count drops the moment
 * the send is claimed), and a callback passed to `mutate()` is not run after
 * its component is gone.
 */
function useSettleUnconfirmed(
	action: (mailboxId: string, emailId: string, attempts: number) => Promise<{ status: string }>,
	words: { done: string; failed: string },
) {
	const invalidate = useInvalidateScheduleData();
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, emailId, attempts }: { mailboxId: string; emailId: string; attempts: number }) =>
			action(mailboxId, emailId, attempts),
		onSuccess: () => showToast({ kind: "success", message: words.done }),
		onError: (error) =>
			showToast({
				// Someone else already acted (another device, a second click): done, not an error.
				kind: alreadyHandled(error) ? "success" : "error",
				message: unconfirmedActionError(error, words.failed),
			}),
		// Also on an error: "already dealt with" and "still not known" both
		// change what the list should show.
		onSettled: (_data, _error, { mailboxId }) => {
			invalidate(mailboxId);
			qc.invalidateQueries({ queryKey: ["mailbox-state", mailboxId] });
		},
	});
}

/** Send an unconfirmed message once more. The server sends it once, whoever asks twice. */
export function useSendUnconfirmedAgain() {
	return useSettleUnconfirmed(api.sendUnconfirmedAgain, { done: "Message sent.", failed: "The message could not be sent again." });
}

/** Record that an unconfirmed message did arrive. */
export function useMarkUnconfirmedSent() {
	return useSettleUnconfirmed(api.markUnconfirmedSent, { done: "Marked as sent.", failed: "That could not be saved." });
}
