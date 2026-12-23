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
	draft: () => { id: string | undefined; earlier?: string };
	/** That draft went out from somewhere else: its window has nothing left to show. */
	sentElsewhere: () => void;
	/** An earlier version of its message went out, from the draft it was first in. */
	earlierSent: () => void;
}

const composers = new Set<OpenComposer>();
/** Drafts being sent, and by whom. */
const sending = new Map<string, unknown>();
/** The save under way for a draft, and whether it went well. Never rejects. */
const saving = new Map<string, Promise<boolean>>();
/** How often a draft was sent from this tab. */
const sent = new Map<string, number>();
/** How often this tab has stored a draft. */
const versions = new Map<string, number>();
/** The writes to a draft, one after another. Never rejects. */
const writes = new Map<string, Promise<unknown>>();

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

/** Whether `row` is being sent, by anyone but `owner`. */
export function isSendingDraft(row: string, owner?: unknown): boolean {
	return sending.has(row) && (owner === undefined || sending.get(row) !== owner);
}

/**
 * `row` was sent by `owner`: close it wherever else it is open. Words saved
 * there while it was being sent are not in it; they have a draft of their own.
 */
export function draftSent(row: string, owner: unknown): void {
	sent.set(row, (sent.get(row) ?? 0) + 1);
	for (const composer of [...composers]) {
		const draft = composer.draft();
		if (draft === owner) continue;
		if (draft.id === row) composer.sentElsewhere();
		else if (draft.earlier === row) composer.earlierSent();
	}
}

/** A save of `row` has started. It fails by rejecting, or by resolving to false. */
export function draftSaving(row: string, save: Promise<unknown>): void {
	const quiet = save.then(
		(done) => done !== false,
		() => false,
	);
	saving.set(row, quiet);
	void quiet.then(() => {
		if (saving.get(row) === quiet) saving.delete(row);
	});
}

/**
 * This tab stored `row`. Returns the number of that copy.
 *
 * Counted, because its date does not say which copy is the later one: a
 * scheduled message that was cancelled keeps the date it was to go out.
 */
export function draftWritten(row: string): number {
	const version = draftVersion(row) + 1;
	versions.set(row, version);
	return version;
}

/** The number of the copy of `row` this tab stored last; 0 when it stored none. */
export function draftVersion(row: string): number {
	return versions.get(row) ?? 0;
}

/** Run a write to `row` after the ones before it, whoever they are from. */
export function inTurn<T>(row: string, write: () => Promise<T>): Promise<T> {
	const run = (writes.get(row) ?? Promise.resolve()).then(write);
	const quiet = run.catch(() => {});
	writes.set(row, quiet);
	void quiet.then(() => {
		if (writes.get(row) === quiet) writes.delete(row);
	});
	return run;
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
	const until = Date.now() + SAVE_WAIT_MS;
	let saved = true;
	for (let save = saving.get(row); save; save = saving.get(row)) {
		await saveSettled(save, until - Date.now());
		if (saving.has(row) && Date.now() >= until) throw new Error("This draft is still being saved. Try again in a moment.");
		saved = await save;
	}
	// The stored copy is from before those words, and the person may not know.
	if (!saved) throw new Error("The last changes to this draft could not be saved, so the stored one is older. Try again to use that one.");
	const known = [sent.get(row), draftVersion(row)];
	const copy = await read();
	// Sent or stored while it was being read: what is there now is for the server to say.
	return sent.get(row) === known[0] && draftVersion(row) === known[1] ? copy : read();
}
