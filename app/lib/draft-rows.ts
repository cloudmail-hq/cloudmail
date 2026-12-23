/**
 * What this tab knows about stored drafts, whichever composer or button is
 * working on them.
 *
 * A composer goes away on a page change while its save or its send goes on, and
 * the same draft can be opened again, or sent from the message view, before
 * those end. Kept inside one composer this was forgotten each time: the draft
 * was opened from a copy older than the text just typed, or went out twice.
 */

/** A composer that is on the page. */
export interface OpenComposer {
	/** The draft it has open. */
	draft: () => { id: string | undefined };
	/**
	 * That draft went out from somewhere else: its window has nothing left to
	 * show. `newer`: it was stored again after the message was put together, so
	 * those words were not sent and are stored nowhere now.
	 */
	sentElsewhere: (newer: boolean) => void;
}

const composers = new Set<OpenComposer>();
/** Drafts being sent, and by whom. */
const sending = new Map<string, unknown>();
/** The save under way for a draft. Never rejects. */
const saving = new Map<string, Promise<unknown>>();
/** The date of the copy of a draft that this tab stored last. */
const written = new Map<string, string>();

/** Register a composer for as long as it is on the page. Returns how to end that. */
export function addComposer(composer: OpenComposer): () => void {
	composers.add(composer);
	return () => void composers.delete(composer);
}

/** Whether a composer has `row` open as another draft than `own`. */
export function isOpenElsewhere(row: string, own: unknown): boolean {
	return [...composers].some((composer) => composer.draft() !== own && composer.draft().id === row);
}

/** Start sending `row` for `owner`. False when someone is sending it already. */
export function startSending(row: string, owner: unknown): boolean {
	if (sending.has(row)) return sending.get(row) === owner;
	sending.set(row, owner);
	return true;
}

/** `owner` has finished, however it went: none of its drafts is being sent any more. */
export function endSending(owner: unknown): void {
	for (const [row, by] of sending) if (by === owner) sending.delete(row);
}

export function isSendingDraft(row: string): boolean {
	return sending.has(row);
}

/** `row` was sent by `owner`, from its copies dated `dates`: close it wherever else it is open. */
export function draftSent(row: string, owner: unknown, dates: readonly (string | null | undefined)[]): void {
	const last = written.get(row);
	const newer = last !== undefined && !dates.includes(last);
	for (const composer of [...composers]) {
		if (composer.draft() !== owner && composer.draft().id === row) composer.sentElsewhere(newer);
	}
}

/** A save of `row` has started. */
export function draftSaving(row: string, save: Promise<unknown>): void {
	const quiet = save.catch(() => {});
	saving.set(row, quiet);
	void quiet.then(() => {
		if (saving.get(row) === quiet) saving.delete(row);
	});
}

/** This tab stored `row`, and the server dated it `date`. */
export function draftWritten(row: string, date: string): void {
	written.set(row, date);
}

/** When this tab last stored `row`, if it did. */
export function draftWrittenAt(row: string): string | undefined {
	return written.get(row);
}

/**
 * The newest copy of a draft to open or send.
 *
 * A list or a reader can still hold the copy from before the last edits. Edited
 * from there, those edits would be written over. So a save under way is waited
 * for, and a copy that is not the one this tab stored last is read again.
 */
export async function newestDraft<T extends { id: string; date?: string | null }>(
	copy: T,
	read: (id: string) => Promise<T>,
): Promise<T> {
	await saving.get(copy.id);
	const at = written.get(copy.id);
	return at === undefined || at === copy.date ? copy : read(copy.id);
}
