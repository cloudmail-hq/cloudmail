/**
 * ActiveSync Calendar and Contacts folders for one device: each calendar and
 * address book of the mailbox (./calendar.ts) as a folder of class Calendar
 * or Contacts, synced with the same keys, pending answers and lost-answer
 * rules as mail (./eas.ts, ./eas-sync.ts).
 *
 * ## Ids
 *
 * Folder ids are `cal.<calendar id>` and `book.<address book id>`, so they
 * never meet a mail folder's id. An item's ServerId is the event's or
 * contact's row id, which does not change when a client renames or edits it.
 *
 * ## What the device holds
 *
 * `eas_items` keeps one row per item the device holds, with the item's
 * `etag` as the stamp: a change from anywhere (the web app, CalDAV, another
 * phone) gives a new etag, which is what the next sync sends. A change the
 * device made itself is recorded with its new etag, so it is not sent back.
 *
 * Plain functions over `DurableObjectState`, like the mail sync.
 */

import { applyDeviceContact, applyDeviceEvent, PimInputError, readDeviceEvent } from "../lib/eas/pim";
import type { EasNode } from "../../shared/eas/wbxml";
import { extractCalendarObject } from "../../shared/calendar-events";
import * as cal from "./calendar";
import { getDevice, newKeyBase, parseKey } from "./eas";
import { EAS_MAX_WINDOW, easCollection, filterCutoff, settleKey, type EasCaps } from "./eas-sync";

type Sql = DurableObjectState["storage"]["sql"];

function rows<T>(sql: Sql, query: string, ...bindings: unknown[]): T[] {
	return sql.exec(query, ...(bindings as never[])).toArray() as unknown as T[];
}

export const CAL_PREFIX = "cal.";
export const BOOK_PREFIX = "book.";
/** [MS-ASCMD] 2.2.3.186.3: 8 default calendar, 9 default contacts, 13 user calendar, 14 user contacts. */
const TYPE_CALENDAR = 8;
const TYPE_CONTACTS = 9;
const TYPE_USER_CALENDAR = 13;
const TYPE_USER_CONTACTS = 14;

export type PimKind = "event" | "contact";

export interface PimFolder {
	id: string;
	name: string;
	type: number;
	parent: string;
}

/** The calendar or address book a folder id names, or null. */
export function pimFolderOf(folderId: string): { kind: PimKind; collection: string } | null {
	if (folderId.startsWith(CAL_PREFIX)) return { kind: "event", collection: folderId.slice(CAL_PREFIX.length) };
	if (folderId.startsWith(BOOK_PREFIX)) return { kind: "contact", collection: folderId.slice(BOOK_PREFIX.length) };
	return null;
}

export function isPimFolder(folderId: string): boolean {
	return pimFolderOf(folderId) !== null;
}

/** The ActiveSync class a folder holds. */
export function classOf(folderId: string): "Email" | "Calendar" | "Contacts" {
	const pim = pimFolderOf(folderId);
	return pim ? (pim.kind === "event" ? "Calendar" : "Contacts") : "Email";
}

/** Calendars and address books as folders, in a stable order. */
export function pimFolders(ctx: DurableObjectState, now: number): PimFolder[] {
	const out: PimFolder[] = [];
	for (const c of cal.listCalendars(ctx, now)) {
		out.push({ id: `${CAL_PREFIX}${c.id}`, name: c.name, type: c.isDefault ? TYPE_CALENDAR : TYPE_USER_CALENDAR, parent: "0" });
	}
	for (const b of cal.listAddressBooks(ctx, now)) {
		out.push({ id: `${BOOK_PREFIX}${b.id}`, name: b.name, type: b.isDefault ? TYPE_CONTACTS : TYPE_USER_CONTACTS, parent: "0" });
	}
	return out;
}

export function pimFolderExists(ctx: DurableObjectState, folderId: string): boolean {
	const pim = pimFolderOf(folderId);
	if (!pim) return false;
	return pim.kind === "event" ? !!cal.calendarRow(ctx, pim.collection) : !!cal.bookRow(ctx, pim.collection);
}

/** The counter of a calendar or address book: what "something changed here" is checked against. */
function collectionVersion(ctx: DurableObjectState, folderId: string): number | null {
	const pim = pimFolderOf(folderId);
	if (!pim) return null;
	const row = pim.kind === "event" ? cal.calendarRow(ctx, pim.collection) : cal.bookRow(ctx, pim.collection);
	return row ? row.modseq : null;
}

// ── Items ──────────────────────────────────────────────────────────

export interface PimItem {
	id: string;
	kind: PimKind;
	/** The stored iCalendar or vCard text. */
	text: string;
	/** The calendar's zone, for floating times. */
	zone: string;
}

function loadPimItems(ctx: DurableObjectState, folderId: string, ids: string[]): Map<string, PimItem> {
	const pim = pimFolderOf(folderId)!;
	const out = new Map<string, PimItem>();
	const zone = pim.kind === "event" ? (cal.calendarRow(ctx, pim.collection)?.timezone ?? "UTC") : "UTC";
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		const marks = chunk.map(() => "?").join(",");
		const found =
			pim.kind === "event"
				? rows<{ id: string; text: string }>(ctx.storage.sql, `SELECT id, ics AS text FROM events WHERE calendar_id = ? AND deleted = 0 AND id IN (${marks})`, pim.collection, ...chunk)
				: rows<{ id: string; text: string }>(ctx.storage.sql, `SELECT id, vcard AS text FROM contacts WHERE book_id = ? AND deleted = 0 AND id IN (${marks})`, pim.collection, ...chunk);
		for (const r of found) out.set(r.id, { id: r.id, kind: pim.kind, text: r.text, zone });
	}
	return out;
}

/** One item, if it is in the folder. */
export function pimItem(ctx: DurableObjectState, folderId: string, id: string): PimItem | null {
	if (!isPimFolder(folderId)) return null;
	return loadPimItems(ctx, folderId, [id]).get(id) ?? null;
}

interface PimDiff {
	adds: { id: string; stamp: string }[];
	changes: { id: string; stamp: string }[];
	deletes: string[];
	more: boolean;
}

/**
 * Compare a calendar or address book with what the device holds, up to
 * `limit` commands. A calendar filter (`cutoff`) leaves out events that ended
 * before it; a series that never ends is always in.
 */
function diffPim(ctx: DurableObjectState, deviceId: string, folderId: string, cutoffMs: number | null, limit: number, assumePending = false): PimDiff {
	const pim = pimFolderOf(folderId)!;
	const sql = ctx.storage.sql;
	const table = pim.kind === "event" ? "events" : "contacts";
	const key = pim.kind === "event" ? "calendar_id" : "book_id";
	const inWindow = pim.kind === "event" && cutoffMs !== null ? `AND (x.dtend IS NULL OR x.dtend >= ${Math.floor(cutoffMs)})` : "";
	const pend = assumePending ? 1 : 0;
	const diff: PimDiff = { adds: [], changes: [], deletes: [], more: false };
	let count = 0;
	const full = () => {
		if (count >= limit) {
			diff.more = true;
			return true;
		}
		count++;
		return false;
	};

	// Held items that are gone, out of the window, or changed.
	const held = rows<{ id: string; old: string; stamp: string | null }>(
		sql,
		`SELECT i.item_id AS id, i.stamp AS old, x.etag AS stamp
		   FROM eas_items i LEFT JOIN ${table} x ON x.id = i.item_id AND x.${key} = ?3 AND x.deleted = 0 ${inWindow}
		  WHERE i.device_id = ?1 AND i.folder_id = ?2 AND (x.id IS NULL OR x.etag != i.stamp)
		    AND (?4 = 0 OR NOT EXISTS (SELECT 1 FROM eas_pending p WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.item_id = i.item_id))`,
		deviceId,
		folderId,
		pim.collection,
		pend,
	);
	for (const r of held) {
		if (full()) break;
		if (r.stamp === null) diff.deletes.push(r.id);
		else diff.changes.push({ id: r.id, stamp: r.stamp });
	}
	if (assumePending && !diff.more) {
		// Items the unconfirmed answer sent that have changed (or gone) since:
		// the next Sync has something to send even once that answer is confirmed.
		const told = rows<{ id: string; old: string | null; stamp: string | null }>(
			sql,
			`SELECT p.item_id AS id, p.stamp AS old, x.etag AS stamp
			   FROM eas_pending p LEFT JOIN ${table} x ON x.id = p.item_id AND x.${key} = ?3 AND x.deleted = 0 ${inWindow}
			  WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.op = 'A' AND (x.id IS NULL OR p.stamp IS NULL OR x.etag != p.stamp)`,
			deviceId,
			folderId,
			pim.collection,
		);
		for (const r of told) {
			if (full()) break;
			if (r.stamp === null) diff.deletes.push(r.id);
			else diff.changes.push({ id: r.id, stamp: r.stamp });
		}
	}
	if (!diff.more) {
		const fresh = rows<{ id: string; stamp: string }>(
			sql,
			`SELECT x.id AS id, x.etag AS stamp FROM ${table} x
			  WHERE x.${key} = ?3 AND x.deleted = 0 ${inWindow}
			    AND NOT EXISTS (SELECT 1 FROM eas_items i WHERE i.device_id = ?1 AND i.folder_id = ?2 AND i.item_id = x.id)
			    AND (?4 = 0 OR NOT EXISTS (SELECT 1 FROM eas_pending p WHERE p.device_id = ?1 AND p.folder_id = ?2 AND p.item_id = x.id AND p.op = 'A'))
			  ORDER BY x.updated_at DESC`,
			deviceId,
			folderId,
			pim.collection,
			pend,
		);
		for (const r of fresh) {
			if (full()) break;
			diff.adds.push(r);
		}
	}
	return diff;
}

export function pimHasChanges(ctx: DurableObjectState, deviceId: string, folderId: string, filterType: number | null, now: number): boolean {
	const d = diffPim(ctx, deviceId, folderId, cutoffMs(filterType, now), 1, true);
	return d.adds.length + d.changes.length + d.deletes.length > 0;
}

/** [MS-ASCMD] FilterType for calendars: 4 two weeks back, 5 a month, 6 three months, 7 six months. */
function cutoffMs(filterType: number | null | undefined, now: number): number | null {
	const iso = filterCutoff(filterType, now);
	return iso ? Date.parse(iso) : null;
}

// ── The device's own commands ──────────────────────────────────────

export type PimOp =
	| { kind: "add"; clientId: string; data: EasNode | undefined }
	| { kind: "change"; id: string; data: EasNode | undefined }
	| { kind: "delete"; id: string }
	| { kind: "fetch"; id: string };

export interface PimOpResponse {
	kind: "add" | "change" | "delete" | "fetch";
	/** ServerId; for an Add the new one. */
	id: string;
	clientId?: string;
	/** Sync item status: 1 ok, 5 server error, 6 malformed, 7 conflict, 8 not found. */
	status: number;
	item?: PimItem;
}

export interface PimSyncRequest {
	folderId: string;
	syncKey: string;
	getChanges: boolean;
	windowSize: number;
	filterType: number | null;
	/** Body characters the device wants per item. */
	bodyLimit: number;
	ops: PimOp[];
}

export interface PimSyncResult {
	folderId: string;
	status: 1 | 3 | 12;
	syncKey: string;
	adds: PimItem[];
	changes: PimItem[];
	deletes: string[];
	moreAvailable: boolean;
	responses: PimOpResponse[];
	bodyLimit: number;
	/** How many of the device's commands changed something. */
	applied: number;
}

/** Migration body for `56_eas_calendar_contacts`; see ./migrations.ts. */
export const EAS_PIM_MIGRATION_SQL = `
    ALTER TABLE eas_items RENAME COLUMN email_id TO item_id;
    ALTER TABLE eas_pending RENAME COLUMN email_id TO item_id;
    CREATE TABLE IF NOT EXISTS eas_client_ids (
        device_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (device_id, folder_id, client_id)
    ) WITHOUT ROWID;
`;

/** How long the item an Add made is remembered by the device's ClientId. */
const CLIENT_ID_DAYS = 7;

/**
 * Sync one calendar or address book for one device: apply what the device
 * sent, then answer with what changed here.
 */
export function syncPim(
	ctx: DurableObjectState,
	deviceId: string,
	req: PimSyncRequest,
	caps: EasCaps,
	deps: { now: number; mailbox: string; random?: () => number; newId?: () => string },
): PimSyncResult {
	const sql = ctx.storage.sql;
	const folderId = req.folderId;
	const empty: Omit<PimSyncResult, "status" | "syncKey"> = {
		folderId,
		adds: [],
		changes: [],
		deletes: [],
		moreAvailable: false,
		responses: [],
		bodyLimit: req.bodyLimit,
		applied: 0,
	};
	const newId = deps.newId ?? (() => crypto.randomUUID());
	return ctx.storage.transactionSync((): PimSyncResult => {
		const pim = pimFolderOf(folderId);
		if (!getDevice(ctx, deviceId) || !pim || !pimFolderExists(ctx, folderId)) return { ...empty, status: 12, syncKey: req.syncKey };
		const key = req.syncKey === "current" ? (easCollection(sql, deviceId, folderId)?.sync_key ?? null) : parseKey(req.syncKey);
		if (key === null || (key === 0 && req.syncKey === "current")) return { ...empty, status: 3, syncKey: "0" };
		const options = JSON.stringify({ filterType: req.filterType ?? 0, bodyLimit: req.bodyLimit });

		if (key === 0) {
			const base = newKeyBase(deps.random);
			sql.exec(`DELETE FROM eas_items WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
			sql.exec(`DELETE FROM eas_pending WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
			sql.exec(
				`INSERT OR REPLACE INTO eas_collections (device_id, folder_id, sync_key, prev_key, options, seen_version, checked_at, more)
				 VALUES (?, ?, ?, NULL, ?, NULL, NULL, 0)`,
				deviceId,
				folderId,
				base,
				options,
			);
			return { ...empty, status: 1, syncKey: String(base) };
		}

		const row = settleKey(sql, deviceId, folderId, easCollection(sql, deviceId, folderId), key);
		if (!row) return { ...empty, status: 3, syncKey: "0" };
		const stored = (() => {
			try {
				return JSON.parse(row.options ?? "{}") as { filterType?: number; bodyLimit?: number };
			} catch {
				return {};
			}
		})();
		const filterType = req.filterType ?? stored.filterType ?? 0;
		const bodyLimit = req.bodyLimit >= 0 ? req.bodyLimit : (stored.bodyLimit ?? 0);
		// What this Sync uses is what is kept: a request that leaves the body
		// preference or the window out keeps the stored one.
		const persisted = JSON.stringify({ filterType, bodyLimit });
		const optionsChanged = row.options !== persisted && (req.filterType !== null || req.bodyLimit >= 0);
		if (optionsChanged) sql.exec(`UPDATE eas_collections SET options = ? WHERE device_id = ? AND folder_id = ?`, persisted, deviceId, folderId);

		const calendar = pim.kind === "event" ? cal.calendarRow(ctx, pim.collection) : undefined;
		const zone = calendar?.timezone ?? "UTC";
		const responses: PimOpResponse[] = [];
		let applied = 0;
		let outOfStep = false;
		const remember = (id: string, etag: string) =>
			sql.exec(`INSERT OR REPLACE INTO eas_items (device_id, folder_id, item_id, stamp) VALUES (?, ?, ?, ?)`, deviceId, folderId, id, etag);
		const forget = (id: string) => sql.exec(`DELETE FROM eas_items WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, folderId, id);
		const current = (id: string) => loadPimItems(ctx, folderId, [id]).get(id) ?? null;
		const rowOf = (id: string) =>
			pim.kind === "event" ? cal.eventById(ctx, id) : cal.contactById(ctx, id);

		for (const op of req.ops) {
			if (op.kind === "fetch") {
				const item = current(op.id);
				responses.push(item ? { kind: "fetch", id: op.id, status: 1, item } : { kind: "fetch", id: op.id, status: 8 });
				continue;
			}
			if (!caps.organise) {
				// Read-only: the server's copy wins. A changed or deleted item is sent back.
				if (op.kind === "add") responses.push({ kind: "add", id: "", clientId: op.clientId, status: 6 });
				else {
					if (op.kind === "change") sql.exec(`UPDATE eas_items SET stamp = '' WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, folderId, op.id);
					else forget(op.id);
					outOfStep = true;
				}
				continue;
			}
			try {
				if (op.kind === "delete") {
					const existing = rowOf(op.id);
					if (existing && (existing as { calendar_id?: string; book_id?: string })[pim.kind === "event" ? "calendar_id" : "book_id"] === pim.collection) {
						cal.deleteItem(ctx, pim.kind, pim.collection, existing.name, {}, deps.now);
						applied++;
					}
					forget(op.id);
					continue;
				}
				if (op.kind === "add") {
					// A repeated Add whose answer was lost: answer with the item made the first time.
					const clientId = op.clientId.slice(0, 64);
					const before = rows<{ item_id: string }>(sql, `SELECT item_id FROM eas_client_ids WHERE device_id = ? AND folder_id = ? AND client_id = ?`, deviceId, folderId, clientId)[0];
					if (before && current(before.item_id)) {
						responses.push({ kind: "add", id: before.item_id, clientId: op.clientId, status: 1 });
						continue;
					}
					const id = newId();
					const uidBase = `${id}@cloudmail`;
					const put = writeFromDevice(ctx, pim, zone, null, op.data, uidBase, `${id}.${pim.kind === "event" ? "ics" : "vcf"}`, deps, id);
					if (put.status !== "created") {
						responses.push({ kind: "add", id: "", clientId: op.clientId, status: put.status === "invalid" ? 6 : put.status === "uid_conflict" ? 7 : 5 });
						continue;
					}
					remember(put.id, put.etag);
					sql.exec(`DELETE FROM eas_client_ids WHERE at < ?`, deps.now - CLIENT_ID_DAYS * 24 * 60 * 60 * 1000);
					sql.exec(
						`INSERT OR REPLACE INTO eas_client_ids (device_id, folder_id, client_id, item_id, at) VALUES (?, ?, ?, ?, ?)`,
						deviceId,
						folderId,
						clientId,
						put.id,
						deps.now,
					);
					responses.push({ kind: "add", id: put.id, clientId: op.clientId, status: 1 });
					applied++;
					continue;
				}
				// Change.
				const existing = rowOf(op.id);
				const inFolder = existing && (existing as { calendar_id?: string; book_id?: string })[pim.kind === "event" ? "calendar_id" : "book_id"] === pim.collection;
				if (!existing || !inFolder) {
					responses.push({ kind: "change", id: op.id, status: 8 });
					forget(op.id);
					continue;
				}
				const text = pim.kind === "event" ? (existing as cal.EventRow).ics : (existing as cal.ContactRow).vcard;
				const put = writeFromDevice(ctx, pim, zone, text, op.data, existing.uid, existing.name, deps, existing.id, existing.etag);
				if (put.status === "updated" || put.status === "created") {
					remember(existing.id, put.etag);
					applied++;
				} else {
					responses.push({ kind: "change", id: op.id, status: put.status === "invalid" ? 6 : put.status === "precondition_failed" ? 7 : 5 });
					sql.exec(`UPDATE eas_items SET stamp = '' WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, folderId, op.id);
					outOfStep = true;
				}
			} catch (e) {
				if (!(e instanceof PimInputError)) throw e;
				const id = op.kind === "add" ? "" : op.id;
				responses.push({ kind: op.kind, id, ...(op.kind === "add" ? { clientId: op.clientId } : {}), status: 6 });
				// A refused change: the phone keeps its edit until it is sent the server's copy.
				if (op.kind === "change") {
					sql.exec(`UPDATE eas_items SET stamp = '' WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, folderId, op.id);
					outOfStep = true;
				}
			}
		}

		const result: PimSyncResult = { ...empty, status: 1, syncKey: String(row.sync_key), responses, bodyLimit, applied };
		const settled = (): PimSyncResult => {
			if (req.ops.length === 0) return result;
			sql.exec(`UPDATE eas_collections SET sync_key = ?, prev_key = ? WHERE device_id = ? AND folder_id = ?`, row.sync_key + 1, row.sync_key, deviceId, folderId);
			return { ...result, syncKey: String(row.sync_key + 1) };
		};
		if (!req.getChanges) return settled();

		const version = collectionVersion(ctx, folderId) ?? 0;
		const cutoff = cutoffMs(filterType, deps.now);
		const quiet = !outOfStep && !optionsChanged && row.more === 0 && row.seen_version === version && (cutoff === null || (row.checked_at !== null && deps.now - row.checked_at < 60 * 60 * 1000));
		if (quiet) return settled();

		const window = req.windowSize > 0 && req.windowSize <= EAS_MAX_WINDOW ? Math.floor(req.windowSize) : EAS_MAX_WINDOW;
		const diff = diffPim(ctx, deviceId, folderId, cutoff, window);
		const loaded = loadPimItems(ctx, folderId, [...diff.adds, ...diff.changes].map((x) => x.id));
		const pending: [string, "A" | "D", string | null][] = [];
		const adds: PimItem[] = [];
		const changes: PimItem[] = [];
		for (const a of diff.adds) {
			const item = loaded.get(a.id);
			if (!item) continue;
			adds.push(item);
			pending.push([a.id, "A", a.stamp]);
		}
		for (const c of diff.changes) {
			const item = loaded.get(c.id);
			if (!item) continue;
			changes.push(item);
			pending.push([c.id, "A", c.stamp]);
		}
		for (const id of diff.deletes) pending.push([id, "D", null]);
		if (pending.length === 0) {
			sql.exec(`UPDATE eas_collections SET seen_version = ?, checked_at = ?, more = 0 WHERE device_id = ? AND folder_id = ?`, version, deps.now, deviceId, folderId);
			return settled();
		}
		for (const [id, op, stamp] of pending) {
			sql.exec(`INSERT OR REPLACE INTO eas_pending (device_id, folder_id, item_id, op, stamp) VALUES (?, ?, ?, ?, ?)`, deviceId, folderId, id, op, stamp);
		}
		const nextKey = row.sync_key + 1;
		sql.exec(
			`UPDATE eas_collections SET sync_key = ?, prev_key = ?, seen_version = ?, checked_at = ?, more = ? WHERE device_id = ? AND folder_id = ?`,
			nextKey,
			row.sync_key,
			diff.more ? null : version,
			deps.now,
			diff.more ? 1 : 0,
			deviceId,
			folderId,
		);
		return { ...result, syncKey: String(nextKey), adds, changes, deletes: diff.deletes, moreAvailable: diff.more };
	});
}

/** The zone a stored event's start is in, if it names one. */
function storedZone(ics: string): string | null {
	const x = extractCalendarObject(ics, "UTC");
	const z = x.ok ? x.info.start.zone : null;
	return z && !z.startsWith("fixed:") ? z : null;
}

function writeFromDevice(
	ctx: DurableObjectState,
	pim: { kind: PimKind; collection: string },
	zone: string,
	base: string | null,
	data: EasNode | undefined,
	uid: string,
	name: string,
	deps: { now: number; mailbox: string },
	id: string,
	etag?: string,
): cal.PutResult {
	const pre = etag ? { ifMatch: [etag] } : { ifNoneMatchAny: true };
	if (pim.kind === "event") {
		const device = readDeviceEvent(data, zone, deps.mailbox, { now: deps.now, prefer: base ? storedZone(base) : null });
		// A new event keeps the UID the phone gave it, if any: an invitation it accepted is matched by UID.
		const eventUid = base ? uid : (device.uid && device.uid.length <= 300 ? device.uid : uid);
		const ics = applyDeviceEvent(base, device, eventUid, new Date(deps.now), zone);
		return cal.putEvent(ctx, pim.collection, name, ics, pre, deps.now, id);
	}
	const vcard = applyDeviceContact(base, data, uid, new Date(deps.now).toISOString());
	return cal.putContact(ctx, pim.collection, name, vcard, pre, deps.now, id);
}

/** Ping and the wait loop: whether a calendar or address book has news for the device. */
export function checkPim(ctx: DurableObjectState, deviceId: string, folderId: string, now: number): "changed" | "missing" | "quiet" {
	if (!pimFolderExists(ctx, folderId)) return "missing";
	const sql = ctx.storage.sql;
	const row = easCollection(sql, deviceId, folderId);
	if (!row || row.sync_key === 0) return "changed";
	const version = collectionVersion(ctx, folderId);
	let filterType = 0;
	try {
		filterType = (JSON.parse(row.options ?? "{}") as { filterType?: number }).filterType ?? 0;
	} catch {
		/* none */
	}
	const fresh = filterType === 0 || (row.checked_at !== null && now - row.checked_at < 60 * 60 * 1000);
	if (row.more === 0 && row.seen_version === version && fresh) return "quiet";
	if (row.more === 1 || pimHasChanges(ctx, deviceId, folderId, filterType, now)) return "changed";
	sql.exec(`UPDATE eas_collections SET seen_version = ?, checked_at = ? WHERE device_id = ? AND folder_id = ?`, version, now, deviceId, folderId);
	return "quiet";
}

/** GetItemEstimate for a calendar or address book. */
export function estimatePim(ctx: DurableObjectState, deviceId: string, folderId: string, keyText: string, filterType: number | null, now: number): { status: 1 | 2 | 3 | 4; estimate: number } {
	if (!pimFolderExists(ctx, folderId)) return { status: 2, estimate: 0 };
	const row = easCollection(ctx.storage.sql, deviceId, folderId);
	const key = parseKey(keyText);
	if (key === 0 || !row || row.sync_key === 0) return { status: 3, estimate: 0 };
	if (key === null || (key !== row.sync_key && key !== row.prev_key)) return { status: 4, estimate: 0 };
	let stored = 0;
	try {
		stored = (JSON.parse(row.options ?? "{}") as { filterType?: number }).filterType ?? 0;
	} catch {
		/* none */
	}
	const d = diffPim(ctx, deviceId, folderId, cutoffMs(filterType ?? stored, now), EAS_MAX_WINDOW, key === row.sync_key);
	return { status: 1, estimate: d.adds.length + d.changes.length + d.deletes.length };
}

/** The calendar of an event, for MeetingResponse. */
export function eventFolder(ctx: DurableObjectState, eventId: string): string | null {
	const e = cal.eventById(ctx, eventId);
	return e ? `${CAL_PREFIX}${e.calendar_id}` : null;
}
