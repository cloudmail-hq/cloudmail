/**
 * What this tab knows about stored drafts, whichever composer or button is
 * working on them.
 *
 * A composer goes away on a page change while its save or its send goes on, and
 * the same draft can be opened again, or sent from the message view, before
 * those end. Kept inside one composer this was forgotten each time: the draft
 * was opened from a copy older than the text just typed, or went out twice.
 */
import { saveSettled } from "~/lib/compose-flush";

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
/** How often a draft was sent from this tab. */
const sent = new Map<string, number>();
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
	sent.set(row, (sent.get(row) ?? 0) + 1);
	const newer = isWrittenSince(row, dates);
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

/** Whether this tab has stored `row` later than the copies dated `dates`. */
export function isWrittenSince(row: string, dates: readonly (string | null | undefined)[]): boolean {
	const last = written.get(row);
	const known = dates.filter((date): date is string => !!date);
	return last !== undefined && known.length > 0 && known.every((date) => Date.parse(date) < Date.parse(last));
}

/** How long opening or sending a draft waits for a save of it. A save takes far less, or is not getting through. */
const SAVE_WAIT_MS = 10_000;

/**
 * The newest copy of a draft, to open or send.
 *
 * What a list or a reader shows can be from before the last edits, or of a
 * draft that has been sent since. Opened from there, those edits would be
 * written over, or the message would go out again. So a save under way is
 * waited for, and then the stored copy is read.
 */
export async function newestDraft<T>(row: string, read: () => Promise<T>): Promise<T> {
	const save = saving.get(row);
	if (save) {
		await saveSettled(save, SAVE_WAIT_MS);
		if (saving.has(row)) throw new Error("This draft is still being saved. Try again in a moment.");
	}
	const times = sent.get(row);
	const copy = await read();
	// Sent while it was being read: whether it is still there is for the server to say.
	return sent.get(row) === times ? copy : read();
}
