/**
 * Exchange ActiveSync item sync for one folder of one device.
 *
 * `eas_items` is what the device holds: one row per message, with a short
 * "stamp" of the properties that can change (read, flagged, and for a draft
 * its size). A sync compares the folder with those rows and answers with the
 * difference: Add, Change, Delete, and SoftDelete for mail that aged out of
 * the device's time window.
 *
 * The answer is stored in `eas_pending` and applied to `eas_items` only when
 * the device presents the new key, so a lost answer can be worked out again.
 * See ./eas.ts for the key rules.
 *
 * Message ids are used as the ActiveSync ServerId unchanged. They are stable
 * across folders, so a message keeps its id when it is moved.
 */

import { Folders } from "../../shared/folders";
import { EAS_ID_MAX } from "./eas";

type Sql = DurableObjectState["storage"]["sql"];

function rows<T>(sql: Sql, query: string, ...bindings: unknown[]): T[] {
	return sql.exec(query, ...(bindings as never[])).toArray() as unknown as T[];
}

/** Most commands one Sync answer carries for a folder ([MS-ASCMD] 2.2.3.199). */
export const EAS_MAX_WINDOW = 512;
/** Body characters returned across one answer before it is cut short with MoreAvailable. */
export const EAS_WINDOW_BODY_CHARS = 6_000_000;
/** With a time window, the folder is checked again this often even if nothing changed. */
export const EAS_FILTER_RECHECK_MS = 60 * 60 * 1000;

/**
 * What a device can see change on a message. A draft also carries its last
 * save time (every web autosave writes `date`), its field sizes and its
 * attachment count, because the web app edits drafts in place.
 */
export const EAS_STAMP_SQL = `(e.read || e.starred || CASE WHEN e.folder_id = '${Folders.DRAFT}'
	THEN ':' || COALESCE(e.date, '') || ':' || length(COALESCE(e.body, '')) || ':' || length(COALESCE(e.subject, ''))
		|| ':' || length(COALESCE(e.recipient, '')) || ':' || length(COALESCE(e.cc, '')) || ':' || length(COALESCE(e.bcc, ''))
		|| ':' || (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.id)
	ELSE '' END)`;

/**
 * [MS-ASCMD] 2.2.3.68.2 FilterType, as days back from now. 0 is everything.
 * 6 and 7 (three and six months) are defined for calendars only, but a mail
 * app that sends one means it, so they are honoured.
 */
const FILTER_DAYS: Record<number, number> = { 1: 1, 2: 3, 3: 7, 4: 14, 5: 31, 6: 93, 7: 186 };
export const EAS_MAX_FILTER_TYPE = 7;

/** The oldest date a filter lets through, or null for no filter. */
export function filterCutoff(filterType: number | null | undefined, now: number): string | null {
	const days = FILTER_DAYS[filterType ?? 0];
	return days ? new Date(now - days * 86_400_000).toISOString() : null;
}

export interface EasCaps {
	/** May change read and flag state, and move mail. */
	organise: boolean;
	/** May move mail to Trash. */
	delete: boolean;
	/** May destroy mail. */
	destroy: boolean;
}

export type EasClientOp =
	| { kind: "change"; id: string; read?: boolean; flagged?: boolean }
	| { kind: "delete"; id: string }
	| { kind: "fetch"; id: string };

export interface EasCollectionRequest {
	folderId: string;
	syncKey: string;
	getChanges: boolean;
	windowSize: number;
	deletesAsMoves: boolean;
	/** The Options block as parsed by the Worker. Absent keeps the stored one. */
	options?: EasStoredOptions | null;
	ops: EasClientOp[];
}

/** Stored per folder so a later request without Options uses the same ones. */
export interface EasStoredOptions {
	filterType: number;
	/** Body characters to load per message; see `bodyLoadChars` in the Worker. */
	loadChars?: number;
	/** The device's body preferences, as the Worker parsed them. */
	prefs?: { type: number; truncationSize?: number; allOrNone?: boolean; preview?: number }[];
	mimeSupport?: number;
}

export interface EasAttachmentRow {
	id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id: string | null;
	disposition: string | null;
}

export interface EasItem {
	id: string;
	folder_id: string;
	subject: string | null;
	sender: string | null;
	sender_name: string | null;
	recipient: string | null;
	cc: string | null;
	bcc: string | null;
	date: string | null;
	read: boolean;
	starred: boolean;
	/** At most `bodyLimit` characters. */
	body: string;
	/** Characters in the stored body. */
	body_size: number;
	snippet: string | null;
	in_reply_to: string | null;
	references: string[];
	thread_id: string | null;
	message_id: string | null;
	/** The few stored headers a mail app shows, lower-case names. */
	headers: Record<string, string>;
	attachments: EasAttachmentRow[];
}

export interface EasChange {
	id: string;
	/** False when only read or flag state changed: the answer then carries just those. */
	full: boolean;
	readChanged: boolean;
	flagChanged: boolean;
	item: EasItem;
}

export interface EasOpResponse {
	kind: "change" | "delete" | "fetch";
	id: string;
	/** Sync item status: 1 ok, 6 malformed, 8 not found. */
	status: number;
	item?: EasItem;
}

export interface EasCollectionResult {
	folderId: string;
	/** 1 ok, 3 key not valid, 12 no such folder. */
	status: 1 | 3 | 12;
	syncKey: string;
	options: EasStoredOptions | null;
	adds: EasItem[];
	changes: EasChange[];
	deletes: string[];
	softDeletes: string[];
	moreAvailable: boolean;
	responses: EasOpResponse[];
	/** R2 keys of attachments of destroyed messages, for the caller to delete. */
	attachmentKeys: string[];
	/** How many of the device's own commands changed mail. */
	applied: number;
	/** Of those, messages moved to Trash and messages destroyed (for the audit log). */
	trashed: number;
	destroyed: number;
}

export interface EasCollectionRow {
	sync_key: number;
	prev_key: number | null;
	options: string | null;
	seen_version: number | null;
	checked_at: number | null;
	more: number;
}

export function easCollection(sql: Sql, deviceId: string, folderId: string): EasCollectionRow | null {
	return (
		rows<EasCollectionRow>(
			sql,
			`SELECT sync_key, prev_key, options, seen_version, checked_at, more FROM eas_collections WHERE device_id = ? AND folder_id = ?`,
			deviceId,
			folderId,
		)[0] ?? null
	);
}

export function mailboxVersion(sql: Sql): number {
	return Number(rows<{ version: number }>(sql, `SELECT version FROM mailbox_state WHERE id = 1`)[0]?.version ?? 0);
}

export function parseOptions(text: string | null): EasStoredOptions | null {
	if (!text) return null;
	try {
		const value = JSON.parse(text) as EasStoredOptions;
		return value && typeof value === "object" ? value : null;
	} catch {
		return null;
	}
}

// ── Reading messages ───────────────────────────────────────────────

const SHOWN_HEADERS = new Set(["from", "to", "cc", "reply-to", "importance", "x-priority"]);

function pickHeaders(raw: string | null): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	try {
		const list = JSON.parse(raw) as { key?: unknown; value?: unknown }[];
		if (!Array.isArray(list)) return out;
		for (const h of list) {
			const key = typeof h?.key === "string" ? h.key.toLowerCase() : "";
			if (SHOWN_HEADERS.has(key) && typeof h.value === "string" && !(key in out)) out[key] = h.value.slice(0, 4000);
		}
	} catch {
		/* unreadable headers: the columns still describe the message */
	}
	return out;
}

function parseReferences(text: string | null): string[] {
	if (!text) return [];
	try {
		const list = JSON.parse(text);
		return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string").slice(0, 50) : [];
	} catch {
		return [];
	}
}

/** Load messages for an answer, each body cut to `bodyLimit` characters. */
export function loadItems(ctx: DurableObjectState, ids: string[], bodyLimit: number): Map<string, EasItem> {
	const sql = ctx.storage.sql;
	const out = new Map<string, EasItem>();
	const limit = Math.max(0, Math.floor(bodyLimit));
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		const marks = chunk.map(() => "?").join(",");
		const found = rows<Record<string, unknown>>(
			sql,
			`SELECT id, folder_id, subject, sender, sender_name, recipient, cc, bcc, date, read, starred,
			        substr(COALESCE(body, ''), 1, ${limit}) AS body, length(COALESCE(body, '')) AS body_size,
			        snippet, in_reply_to, email_references, thread_id, message_id, raw_headers
			   FROM emails WHERE id IN (${marks})`,
			...chunk,
		);
		const str = (v: unknown) => (typeof v === "string" ? v : null);
		for (const r of found) {
			out.set(String(r.id), {
				id: String(r.id),
				folder_id: String(r.folder_id),
				subject: str(r.subject),
				sender: str(r.sender),
				sender_name: str(r.sender_name),
				recipient: str(r.recipient),
				cc: str(r.cc),
				bcc: str(r.bcc),
				date: str(r.date),
				read: Number(r.read) === 1,
				starred: Number(r.starred) === 1,
				body: str(r.body) ?? "",
				body_size: Number(r.body_size ?? 0),
				snippet: str(r.snippet),
				in_reply_to: str(r.in_reply_to),
				references: parseReferences(str(r.email_references)),
				thread_id: str(r.thread_id),
				message_id: str(r.message_id),
				headers: pickHeaders(str(r.raw_headers)),
				attachments: [],
			});
		}
		const atts = rows<EasAttachmentRow & { email_id: string; blocked?: number | null }>(
			sql,
			`SELECT id, email_id, filename, mimetype, size, content_id, disposition, blocked FROM attachments WHERE email_id IN (${marks})`,
			...chunk,
		);
		for (const a of atts) {
			// A blocked attachment has no bytes to hand out.
			if (Number(a.blocked ?? 0) === 1) continue;
			out.get(a.email_id)?.attachments.push({
				id: a.id,
				filename: a.filename,
				mimetype: a.mimetype,
				size: Number(a.size ?? 0),
				content_id: a.content_id ?? null,
				disposition: a.disposition ?? null,
			});
		}
	}
	return out;
}

// ── Working out the difference ─────────────────────────────────────

export interface EasDiff {
	/** Messages to add, or to send again in full, newest first. */
	adds: { id: string; stamp: string }[];
	changes: { id: string; stamp: string; old: string }[];
	deletes: string[];
	softDeletes: string[];
	more: boolean;
}

interface HeldRow {
	id: string;
	old: string;
	folder: string | null;
	date: string | null;
	stamp: string | null;
}

/**
 * Compare a folder with what the device holds, up to `limit` commands.
 *
 * With `assumePending`, the answer the device was last sent (and has not yet
 * confirmed) counts as held. Ping and GetItemEstimate use that: they carry no
 * sync key, and must not report mail the device was told about a moment ago.
 * Sync itself never sets it, because by then the key has settled the question.
 */
export function diffFolder(
	ctx: DurableObjectState,
	deviceId: string,
	folderId: string,
	cutoff: string | null,
	limit: number,
	assumePending = false,
): EasDiff {
	const sql = ctx.storage.sql;
	const diff: EasDiff = { adds: [], changes: [], deletes: [], softDeletes: [], more: false };
	let count = 0;
	const since = cutoff ?? "";
	const pend = assumePending ? 1 : 0;

	/** Sort one held message into the answer. False when the window is full. */
	const place = (r: HeldRow): boolean => {
		const gone = r.folder === null || r.folder !== folderId;
		const aged = !gone && (r.date ?? "") < since;
		if (!gone && !aged && r.stamp === r.old) return true;
		if (count >= limit) {
			diff.more = true;
			return false;
		}
		count++;
		if (gone) diff.deletes.push(r.id);
		else if (aged) diff.softDeletes.push(r.id);
		else diff.changes.push({ id: r.id, stamp: r.stamp ?? "", old: r.old });
		return true;
	};

	// Confirmed messages that are gone, aged out, or changed.
	const held = sql.exec(
		`SELECT i.email_id AS id, i.stamp AS old, e.folder_id AS folder, e.date AS date, ${EAS_STAMP_SQL} AS stamp
		   FROM eas_items i LEFT JOIN emails e ON e.id = i.email_id
		  WHERE i.device_id = ?1 AND i.folder_id = ?2
		    AND (e.id IS NULL OR e.folder_id != ?2 OR COALESCE(e.date, '') < ?3 OR ${EAS_STAMP_SQL} != i.stamp)
		    AND (?4 = 0 OR NOT EXISTS (SELECT 1 FROM eas_pending p
		          WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.email_id = i.email_id))`,
		deviceId,
		folderId,
		since,
		pend,
	);
	for (const raw of held) if (!place(raw as unknown as HeldRow)) break;

	if (assumePending && !diff.more) {
		// Messages the unconfirmed answer added or changed.
		const told = sql.exec(
			`SELECT p.email_id AS id, COALESCE(p.stamp, '') AS old, e.folder_id AS folder, e.date AS date, ${EAS_STAMP_SQL} AS stamp
			   FROM eas_pending p LEFT JOIN emails e ON e.id = p.email_id
			  WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.op = 'A'`,
			deviceId,
			folderId,
		);
		for (const raw of told) if (!place(raw as unknown as HeldRow)) break;
	}

	if (!diff.more) {
		// Messages in the folder the device does not hold, newest first.
		const fresh = sql.exec(
			`SELECT e.id AS id, ${EAS_STAMP_SQL} AS stamp
			   FROM emails e
			  WHERE e.folder_id = ?2 AND COALESCE(e.date, '') >= ?3 AND length(e.id) <= ${EAS_ID_MAX}
			    AND NOT EXISTS (SELECT 1 FROM eas_items i
			          WHERE i.device_id = ?1 AND i.folder_id = ?2 AND i.email_id = e.id
			            AND (?4 = 0 OR NOT EXISTS (SELECT 1 FROM eas_pending p
			                  WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.email_id = e.id)))
			    AND (?4 = 0 OR NOT EXISTS (SELECT 1 FROM eas_pending p
			          WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.email_id = e.id AND p.op = 'A'))
			  ORDER BY e.date DESC`,
			deviceId,
			folderId,
			since,
			pend,
		);
		for (const raw of fresh) {
			const r = raw as unknown as { id: string; stamp: string };
			if (count >= limit) {
				diff.more = true;
				break;
			}
			count++;
			diff.adds.push({ id: r.id, stamp: r.stamp });
		}
	}
	return diff;
}

/** Whether a folder has anything to tell the device. */
export function folderHasChanges(
	ctx: DurableObjectState,
	deviceId: string,
	folderId: string,
	cutoff: string | null,
): boolean {
	const d = diffFolder(ctx, deviceId, folderId, cutoff, 1, true);
	return d.adds.length + d.changes.length + d.deletes.length + d.softDeletes.length > 0;
}

/** Apply the answer the device has now confirmed it received. */
function confirmPending(sql: Sql, deviceId: string, folderId: string): void {
	sql.exec(
		`INSERT OR REPLACE INTO eas_items (device_id, folder_id, email_id, stamp)
		 SELECT device_id, folder_id, email_id, COALESCE(stamp, '') FROM eas_pending
		  WHERE device_id = ?1 AND folder_id = ?2 AND op = 'A'`,
		deviceId,
		folderId,
	);
	sql.exec(
		`DELETE FROM eas_items WHERE device_id = ?1 AND folder_id = ?2
		    AND email_id IN (SELECT email_id FROM eas_pending WHERE device_id = ?1 AND folder_id = ?2 AND op = 'D')`,
		deviceId,
		folderId,
	);
	sql.exec(`DELETE FROM eas_pending WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
}

/**
 * Line the stored state up with the key the device sent. Returns the row to
 * work from, or null when the key is not one this device holds.
 */
export function settleKey(
	sql: Sql,
	deviceId: string,
	folderId: string,
	row: EasCollectionRow | null,
	key: number,
): EasCollectionRow | null {
	if (!row || row.sync_key === 0 || key === 0) return null;
	if (key === row.sync_key) {
		confirmPending(sql, deviceId, folderId);
		if (row.prev_key !== null) {
			sql.exec(`UPDATE eas_collections SET prev_key = NULL WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
		}
		return { ...row, prev_key: null };
	}
	if (row.prev_key !== null && key === row.prev_key) {
		// The last answer never arrived. Drop it and work the changes out again.
		sql.exec(`DELETE FROM eas_pending WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
		sql.exec(
			`UPDATE eas_collections SET sync_key = ?3, prev_key = NULL, seen_version = NULL, more = 0 WHERE device_id = ?1 AND folder_id = ?2`,
			deviceId,
			folderId,
			key,
		);
		return { ...row, sync_key: key, prev_key: null, seen_version: null, more: 0 };
	}
	return null;
}
