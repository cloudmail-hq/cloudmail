/**
 * Whether a composer that is going away still holds typing that autosave has
 * not written yet.
 *
 * Autosave waits for a short idle gap, so anything typed in the last couple of
 * seconds before the composer closes (its X, Escape, opening another message,
 * archiving the thread being answered) was lost. Gmail and Outlook both save on
 * close; the composer now does the same when this says so.
 */
export interface ComposeFlushState {
	/** The message already left (sent, scheduled) or was discarded on purpose. */
	dispatched: boolean;
	/** A reopened draft's own attachments are still loading: the set is incomplete. */
	loadingAttachments: boolean;
	/** JSON of the current fields, in the same shape autosave snapshots. */
	snapshot: string;
	/** JSON of the fields as last written, or null if never written. */
	savedSnapshot: string | null;
	/** The attachment set differs from the one last written. */
	attachmentsChanged: boolean;
	/** Any recipient, subject, prose or attachment at all. */
	hasContent: boolean;
}

/**
 * How long Send or Discard waits, in all, for a draft save still on its way.
 *
 * Enough for an ordinary save. A slow one must not hold the mail back: someone
 * who closes the tab after pressing Send believes it is sent. The draft that
 * save writes is removed when its answer arrives.
 */
export const SAVE_SETTLE_MS = 2_000;

/**
 * Wait until a draft save has finished, however it ends. Never rejects.
 *
 * Send and Discard name the draft they replace or remove. A save that is still
 * on its way has no id to name yet, and one that arrives after its draft is
 * gone makes a new one: either way a copy stayed in Drafts, ready to be sent a
 * second time.
 */
export async function saveSettled(save: Promise<unknown>, ms: number): Promise<void> {
	if (ms <= 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([save.catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
	clearTimeout(timer);
}

export function shouldFlushDraftOnClose(state: ComposeFlushState): boolean {
	if (state.dispatched || state.loadingAttachments) return false;
	if (!state.hasContent) return false;
	return state.snapshot !== state.savedSnapshot || state.attachmentsChanged;
}
