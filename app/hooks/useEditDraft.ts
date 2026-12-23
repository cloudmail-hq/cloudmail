import { useEffect, useRef } from "react";
import { isSendingDraft, newestDraft } from "~/lib/draft-rows";
import { dismissToast, errorMessage, showToast } from "~/lib/toast";
import api, { ApiError } from "~/services/api";
import type { Email } from "~/types";
import { Folders } from "shared/folders";
import { type ComposeOptions, useUIStore } from "~/hooks/useUIStore";

/** Why a stored draft could not be read, in words for a person. */
export function draftReadError(error: unknown, fallback: string): string {
	// Expected: the list can still show a draft that was sent or deleted a moment ago.
	if (error instanceof ApiError && error.status === 404) {
		return "That draft is no longer there. It may have been sent or deleted.";
	}
	return errorMessage(error, fallback);
}

/** Refuse a row that is no longer a draft: it was deleted, and an old card still shows it. */
export function assertStillDraft(email: Email): Email {
	if (email.folder_id && email.folder_id !== Folders.DRAFT) throw new ApiError(404, { error: "Not a draft" });
	return email;
}

/** Counts the clicks on Edit: with two drafts being read, the one clicked last opens. */
let clicks = 0;

/**
 * Open a stored draft in the composer, from its newest copy.
 *
 * Reading it takes a moment. When the person has gone on to something else by
 * then, another message or another mailbox, it does not open: the next words
 * would go into a message they are no longer looking at.
 */
export function useEditDraft(mailboxId: string | undefined) {
	const onPage = useRef(mailboxId);
	useEffect(() => {
		onPage.current = mailboxId;
		return () => {
			onPage.current = undefined;
		};
	}, [mailboxId]);

	return async (id: string, compose: (draft: Email) => ComposeOptions): Promise<void> => {
		if (!mailboxId) return;
		const click = ++clicks;
		const before = useUIStore.getState();
		const toastId = `open-draft:${id}`;
		const slow = setTimeout(() => showToast({ id: toastId, kind: "info", message: "Opening the draft…", durationMs: 0 }), 700);
		try {
			const draft = assertStillDraft(await newestDraft(id, () => api.getEmail(mailboxId, id) as Promise<Email>));
			const now = useUIStore.getState();
			if (
				click !== clicks ||
				onPage.current !== mailboxId ||
				now.composeOptions !== before.composeOptions ||
				now.selectedEmailId !== before.selectedEmailId
			) {
				return;
			}
			if (isSendingDraft(id)) {
				showToast({ kind: "info", message: "This message is being sent." });
				return;
			}
			now.startCompose(compose(draft));
		} catch (error) {
			// Logged too: the notice says little about the cause.
			console.error(`Failed to open draft ${id}:`, error);
			showToast({ kind: "error", message: draftReadError(error, "Could not open that draft.") });
		} finally {
			clearTimeout(slow);
			dismissToast(toastId);
		}
	};
}
