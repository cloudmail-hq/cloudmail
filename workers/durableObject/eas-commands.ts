/**
 * The Exchange ActiveSync commands that read or change one mailbox's mail:
 * Sync for a folder, the change check behind Ping, GetItemEstimate, MoveItems,
 * and the lookups ItemOperations needs.
 *
 * Each runs in one SQL transaction, so a device never sees part of a change.
 * What the device may do comes in as {@link EasCaps}, worked out by the Worker
 * from the app password's mailbox grant; nothing here decides authority.
 *
 * Two rules differ from what a device asks for, on purpose:
 *
 * - A delete never destroys mail that is not already in Trash or Spam, even
 *   when the device sends `DeletesAsMoves` 0. That is the app's own rule (see
 *   ./trash.ts): one tap on a phone must be recoverable.
 * - A change the device is not allowed to make is not reported as an error.
 *   The server's copy wins, and the next answer puts the device's copy back
 *   the way it was.
 */

import { Folders, canMoveInto } from "../../shared/folders";
import { attachmentKey } from "../lib/attachments";
import * as bulk from "./bulk";
import { getDevice, isSyncableFolder, newKeyBase, parseKey } from "./eas";
import {
	EAS_FILTER_RECHECK_MS,
	EAS_MAX_WINDOW,
	EAS_STAMP_SQL,
	EAS_WINDOW_BODY_CHARS,
	diffFolder,
	easCollection,
	filterCutoff,
	folderHasChanges,
	loadItems,
	mailboxVersion,
	parseOptions,
	settleKey,
	type EasCaps,
	type EasChange,
	type EasCollectionRequest,
	type EasCollectionResult,
	type EasItem,
	type EasOpResponse,
	type EasStoredOptions,
} from "./eas-sync";
import * as trash from "./trash";
import { checkPim, estimatePim, isPimFolder } from "./eas-pim";

type Sql = DurableObjectState["storage"]["sql"];

function rows<T>(sql: Sql, query: string, ...bindings: unknown[]): T[] {
	return sql.exec(query, ...(bindings as never[])).toArray() as unknown as T[];
}

/** Stands for "the key this device was last given", for an empty Sync request. */
export const EAS_CURRENT_KEY = "current";

/** Body characters loaded per message when the device's options do not say. */
export const EAS_DEFAULT_LOAD_CHARS = 200_000;
/** Most body characters one message carries in a Sync answer. */
export const EAS_MAX_SYNC_BODY_CHARS = 1_000_000;
/** Most body characters a single fetch returns. */
export const EAS_MAX_FETCH_BODY_CHARS = 8_000_000;

function loadChars(options: EasStoredOptions | null): number {
	const wanted = typeof options?.loadChars === "number" ? options.loadChars : EAS_DEFAULT_LOAD_CHARS;
	return Math.min(Math.max(0, Math.floor(wanted)), EAS_MAX_SYNC_BODY_CHARS);
}

function stampOf(sql: Sql, id: string, folderId: string): string | null {
	return (
		rows<{ stamp: string }>(sql, `SELECT ${EAS_STAMP_SQL} AS stamp FROM emails e WHERE e.id = ? AND e.folder_id = ?`, id, folderId)[0]
			?.stamp ?? null
	);
}

export interface SyncDeps {
	now: number;
	random?: () => number;
	mailboxAddress?: string | null;
	/** Body characters left for this answer; shared by the folders of one request. */
	budget?: { chars: number };
	/** MoveItems: called for a move that passed every check, just before it is made. */
	beforeMove?: (move: MoveRequest) => void;
}

/** Sync one folder for one device. */
export function syncCollection(
	ctx: DurableObjectState,
	deviceId: string,
	req: EasCollectionRequest,
	caps: EasCaps,
	deps: SyncDeps,
): EasCollectionResult {
	const sql = ctx.storage.sql;
	const folderId = req.folderId;
	const empty = {
		folderId,
		options: null,
		adds: [],
		changes: [],
		deletes: [],
		softDeletes: [],
		moreAvailable: false,
		responses: [],
		attachmentKeys: [],
		applied: 0,
		trashed: 0,
		destroyed: 0,
	};

	return ctx.storage.transactionSync((): EasCollectionResult => {
		if (!getDevice(ctx, deviceId) || !isSyncableFolder(ctx, folderId)) {
			return { ...empty, status: 12, syncKey: req.syncKey };
		}
		// An empty Sync request repeats the previous one, which carries no key:
		// the device means "the key you last gave me".
		const key =
			req.syncKey === EAS_CURRENT_KEY ? (easCollection(sql, deviceId, folderId)?.sync_key ?? null) : parseKey(req.syncKey);
		if (key === null || (key === 0 && req.syncKey === EAS_CURRENT_KEY)) return { ...empty, status: 3, syncKey: "0" };

		if (key === 0) {
			// A fresh start: forget what the device held and hand out a new key.
			// The mail itself comes with the next request ([MS-ASCMD] 3.1.5.4).
			const base = newKeyBase(deps.random);
			sql.exec(`DELETE FROM eas_items WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
			sql.exec(`DELETE FROM eas_pending WHERE device_id = ? AND folder_id = ?`, deviceId, folderId);
			sql.exec(
				`INSERT OR REPLACE INTO eas_collections (device_id, folder_id, sync_key, prev_key, options, seen_version, checked_at, more)
				 VALUES (?, ?, ?, NULL, ?, NULL, NULL, 0)`,
				deviceId,
				folderId,
				base,
				req.options ? JSON.stringify(req.options) : null,
			);
			return { ...empty, status: 1, syncKey: String(base), options: req.options ?? null };
		}

		const row = settleKey(sql, deviceId, folderId, easCollection(sql, deviceId, folderId), key);
		if (!row) return { ...empty, status: 3, syncKey: "0" };

		let options = parseOptions(row.options);
		let optionsChanged = false;
		if (req.options) {
			optionsChanged = JSON.stringify(req.options) !== row.options;
			options = req.options;
			if (optionsChanged) {
				sql.exec(
					`UPDATE eas_collections SET options = ? WHERE device_id = ? AND folder_id = ?`,
					JSON.stringify(options),
					deviceId,
					folderId,
				);
			}
		}

		// ── What the device did ──
		const versionBefore = mailboxVersion(sql);
		const responses: EasOpResponse[] = [];
		const attachmentKeys: string[] = [];
		let applied = 0;
		let trashed = 0;
		let destroyed = 0;
		/** A refused command leaves the device out of step; the diff below fixes it. */
		let outOfStep = false;
		const forget = (id: string) =>
			sql.exec(`DELETE FROM eas_items WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, folderId, id);

		for (const op of req.ops) {
			if (op.kind === "fetch") {
				const item = stampOf(sql, op.id, folderId) === null ? undefined : loadItems(ctx, [op.id], EAS_MAX_SYNC_BODY_CHARS).get(op.id);
				responses.push(item ? { kind: "fetch", id: op.id, status: 1, item } : { kind: "fetch", id: op.id, status: 8 });
				continue;
			}
			const stamp = stampOf(sql, op.id, folderId);
			if (op.kind === "change") {
				if (stamp === null) {
					responses.push({ kind: "change", id: op.id, status: 8 });
					continue;
				}
				if (op.read === undefined && op.flagged === undefined) continue;
				if (!caps.organise) {
					// Mark the device's copy as stale so the server's state is sent back.
					sql.exec(
						`UPDATE eas_items SET stamp = '' WHERE device_id = ? AND folder_id = ? AND item_id = ?`,
						deviceId,
						folderId,
						op.id,
					);
					outOfStep = true;
					continue;
				}
				const read = op.read === undefined ? stamp[0] === "1" : op.read;
				const flagged = op.flagged === undefined ? stamp[1] === "1" : op.flagged;
				sql.exec(`UPDATE emails SET read = ?, starred = ? WHERE id = ?`, read ? 1 : 0, flagged ? 1 : 0, op.id);
				// Only the parts the device changed are recorded as known to it: a
				// change made elsewhere that it has not been sent yet stays unsent.
				const held = rows<{ stamp: string }>(
					sql,
					`SELECT stamp FROM eas_items WHERE device_id = ? AND folder_id = ? AND item_id = ?`,
					deviceId,
					folderId,
					op.id,
				)[0]?.stamp;
				if (held !== undefined && held.length >= 2) {
					const next =
						(op.read === undefined ? held[0] : read ? "1" : "0") +
						(op.flagged === undefined ? held[1] : flagged ? "1" : "0") +
						held.slice(2);
					sql.exec(
						`UPDATE eas_items SET stamp = ? WHERE device_id = ? AND folder_id = ? AND item_id = ?`,
						next,
						deviceId,
						folderId,
						op.id,
					);
				}
				applied++;
				continue;
			}
			// Delete. Already gone is success: the device and the server agree.
			if (stamp === null) {
				forget(op.id);
				continue;
			}
			const destroys = trash.TERMINAL_FOLDERS.includes(folderId);
			if (destroys ? !caps.destroy : !caps.delete) {
				// Forgetting it makes the diff below send it back as new.
				forget(op.id);
				outOfStep = true;
				continue;
			}
			const outcome = trash.deleteOrTrash(ctx, [op.id], { now: new Date(deps.now).toISOString() });
			attachmentKeys.push(...outcome.attachmentKeys);
			trashed += outcome.trashed;
			destroyed += outcome.deleted;
			forget(op.id);
			applied++;
		}

		const result: EasCollectionResult = {
			...empty,
			status: 1,
			syncKey: String(row.sync_key),
			options,
			responses,
			attachmentKeys,
			applied,
			trashed,
			destroyed,
		};
		/**
		 * A request that carried commands gets a new key even when the server has
		 * nothing to report, as mail apps expect. If that answer is lost the
		 * device repeats the old key and its commands, which are safe to apply
		 * twice.
		 */
		const settled = (): EasCollectionResult => {
			if (req.ops.length === 0) return result;
			sql.exec(
				`UPDATE eas_collections SET sync_key = ?, prev_key = ? WHERE device_id = ? AND folder_id = ?`,
				row.sync_key + 1,
				row.sync_key,
				deviceId,
				folderId,
			);
			return { ...result, syncKey: String(row.sync_key + 1) };
		};
		if (!req.getChanges) return settled();

		// ── What changed on the server ──
		const cutoff = filterCutoff(options?.filterType, deps.now);
		const quiet =
			!outOfStep &&
			!optionsChanged &&
			row.more === 0 &&
			row.seen_version === versionBefore &&
			(cutoff === null || (row.checked_at !== null && deps.now - row.checked_at < EAS_FILTER_RECHECK_MS));
		const versionNow = mailboxVersion(sql);
		if (quiet) {
			if (versionNow !== versionBefore) {
				sql.exec(
					`UPDATE eas_collections SET seen_version = ? WHERE device_id = ? AND folder_id = ?`,
					versionNow,
					deviceId,
					folderId,
				);
			}
			return settled();
		}

		const window = req.windowSize > 0 && req.windowSize <= EAS_MAX_WINDOW ? Math.floor(req.windowSize) : EAS_MAX_WINDOW;
		const diff = diffFolder(ctx, deviceId, folderId, cutoff, window);
		const limit = loadChars(options);
		// Shared across the folders of one request, so the whole answer stays bounded.
		const budget = deps.budget ?? { chars: EAS_WINDOW_BODY_CHARS };

		let more = diff.more;
		const pending: [string, "A" | "D", string | null][] = [];
		const changes: EasChange[] = [];
		const adds: EasItem[] = [];

		// A stamp is read, flagged, then (for a draft) its sizes.
		const isFull = (c: { old: string; stamp: string }) => c.old.length >= 2 && c.old.slice(2) !== c.stamp.slice(2);
		const flagOnly = diff.changes.filter((c) => !isFull(c));
		const bare = loadItems(ctx, flagOnly.map((c) => c.id), 0);
		for (const c of flagOnly) {
			const item = bare.get(c.id);
			if (!item) continue;
			const fresh = c.old.length < 2;
			changes.push({
				id: c.id,
				full: false,
				readChanged: fresh || c.old[0] !== c.stamp[0],
				flagChanged: fresh || c.old[1] !== c.stamp[1],
				item,
			});
			pending.push([c.id, "A", c.stamp]);
		}

		// Messages that carry a body are loaded a few at a time and only while
		// the budget lasts, so a folder of large messages is paged, not loaded whole.
		const withBody = [
			...diff.changes.filter(isFull).map((c) => ({ ...c, change: true })),
			...diff.adds.map((a) => ({ ...a, old: "", change: false })),
		];
		for (let at = 0; at < withBody.length; ) {
			if (budget.chars <= 0 && adds.length + changes.length > 0) {
				more = true;
				break;
			}
			const size = Math.max(1, Math.min(25, Math.floor(budget.chars / Math.max(limit, 1))));
			const chunk = withBody.slice(at, at + size);
			at += chunk.length;
			const loaded = loadItems(ctx, chunk.map((c) => c.id), limit);
			for (const c of chunk) {
				const item = loaded.get(c.id);
				if (!item) continue;
				budget.chars -= item.body.length;
				if (c.change) changes.push({ id: c.id, full: true, readChanged: true, flagChanged: true, item });
				else adds.push(item);
				pending.push([c.id, "A", c.stamp]);
			}
		}
		for (const id of [...diff.deletes, ...diff.softDeletes]) pending.push([id, "D", null]);

		if (pending.length === 0) {
			sql.exec(
				`UPDATE eas_collections SET seen_version = ?, checked_at = ?, more = 0 WHERE device_id = ? AND folder_id = ?`,
				versionNow,
				deps.now,
				deviceId,
				folderId,
			);
			return settled();
		}

		for (const [id, op, stamp] of pending) {
			sql.exec(
				`INSERT OR REPLACE INTO eas_pending (device_id, folder_id, item_id, op, stamp) VALUES (?, ?, ?, ?, ?)`,
				deviceId,
				folderId,
				id,
				op,
				stamp,
			);
		}
		const nextKey = row.sync_key + 1;
		sql.exec(
			`UPDATE eas_collections SET sync_key = ?, prev_key = ?, seen_version = ?, checked_at = ?, more = ? WHERE device_id = ? AND folder_id = ?`,
			nextKey,
			row.sync_key,
			more ? null : versionNow,
			deps.now,
			more ? 1 : 0,
			deviceId,
			folderId,
		);
		return {
			...result,
			syncKey: String(nextKey),
			adds,
			changes,
			deletes: diff.deletes,
			softDeletes: diff.softDeletes,
			moreAvailable: more,
		};
	});
}

/**
 * Sync several folders, in the order the device listed them.
 *
 * `globalWindow` is the most commands the whole answer may carry ([MS-ASCMD]
 * 2.2.3.199). Once it is used up, the folders after it still have the
 * device's own commands applied, but are not asked for server changes: the
 * device gets those on its next request.
 */
export function syncAll(
	ctx: DurableObjectState,
	deviceId: string,
	requests: EasCollectionRequest[],
	caps: EasCaps,
	deps: SyncDeps,
	globalWindow: number | null = null,
): EasCollectionResult[] {
	let remaining = globalWindow !== null && globalWindow > 0 ? Math.min(globalWindow, EAS_MAX_WINDOW) : EAS_MAX_WINDOW;
	const shared: SyncDeps = { ...deps, budget: deps.budget ?? { chars: EAS_WINDOW_BODY_CHARS } };
	return requests.map((req) => {
		const window = req.windowSize > 0 && req.windowSize <= EAS_MAX_WINDOW ? req.windowSize : EAS_MAX_WINDOW;
		const result = syncCollection(
			ctx,
			deviceId,
			{ ...req, windowSize: Math.min(window, Math.max(remaining, 1)), getChanges: req.getChanges && remaining > 0 },
			caps,
			shared,
		);
		remaining -= result.adds.length + result.changes.length + result.deletes.length + result.softDeletes.length;
		return result;
	});
}

// ── Ping and estimates ─────────────────────────────────────────────

export interface ChangeCheck {
	/** Folders with something to sync. */
	changed: string[];
	/** Folders that no longer exist (or never did): the device must FolderSync. */
	missing: string[];
}

/**
 * Which of these folders have something new for the device. Cheap when
 * nothing happened: one read of the mailbox's change counter per folder.
 */
export function checkChanges(ctx: DurableObjectState, deviceId: string, folderIds: string[], now: number): ChangeCheck {
	const sql = ctx.storage.sql;
	const out: ChangeCheck = { changed: [], missing: [] };
	const version = mailboxVersion(sql);
	for (const folderId of folderIds) {
		if (isPimFolder(folderId)) {
			const state = checkPim(ctx, deviceId, folderId, now);
			if (state === "missing") out.missing.push(folderId);
			else if (state === "changed") out.changed.push(folderId);
			continue;
		}
		if (!isSyncableFolder(ctx, folderId)) {
			out.missing.push(folderId);
			continue;
		}
		const row = easCollection(sql, deviceId, folderId);
		// Never synced: a Sync is what gets it started.
		if (!row || row.sync_key === 0) {
			out.changed.push(folderId);
			continue;
		}
		const cutoff = filterCutoff(parseOptions(row.options)?.filterType, now);
		const fresh = cutoff === null || (row.checked_at !== null && now - row.checked_at < EAS_FILTER_RECHECK_MS);
		if (row.more === 0 && row.seen_version === version && fresh) continue;
		if (row.more === 1 || folderHasChanges(ctx, deviceId, folderId, cutoff)) {
			out.changed.push(folderId);
		} else {
			// Something changed in the mailbox, but not here. Remember that, so
			// the next check is the cheap one again.
			sql.exec(
				`UPDATE eas_collections SET seen_version = ?, checked_at = ? WHERE device_id = ? AND folder_id = ?`,
				version,
				now,
				deviceId,
				folderId,
			);
		}
	}
	return out;
}

/**
 * GetItemEstimate ([MS-ASCMD] 2.2.3.177.6): 1 ok, 2 no such folder, 3 the
 * folder has not been synced yet, 4 the key is not valid.
 */
export function estimateChanges(
	ctx: DurableObjectState,
	deviceId: string,
	folderId: string,
	keyText: string,
	filterType: number | null,
	now: number,
): { status: 1 | 2 | 3 | 4; estimate: number } {
	const sql = ctx.storage.sql;
	if (isPimFolder(folderId)) return estimatePim(ctx, deviceId, folderId, keyText, filterType, now);
	if (!isSyncableFolder(ctx, folderId)) return { status: 2, estimate: 0 };
	const key = parseKey(keyText);
	const row = easCollection(sql, deviceId, folderId);
	if (key === 0 || !row || row.sync_key === 0) return { status: 3, estimate: 0 };
	if (key === null || (key !== row.sync_key && key !== row.prev_key)) return { status: 4, estimate: 0 };
	const type = filterType ?? parseOptions(row.options)?.filterType ?? 0;
	// The current key means the last answer arrived; the one before means it did not.
	const d = diffFolder(ctx, deviceId, folderId, filterCutoff(type, now), EAS_MAX_WINDOW, key === row.sync_key);
	return { status: 1, estimate: d.adds.length + d.changes.length + d.deletes.length + d.softDeletes.length };
}

// ── Moves ──────────────────────────────────────────────────────────

export interface MoveRequest {
	id: string;
	from: string;
	to: string;
}

/**
 * MoveItems status ([MS-ASCMD] 2.2.3.177.10): 1 no such message in the source
 * folder, 2 no such destination, 3 moved, 4 source and destination are the
 * same, 5 the move is not allowed.
 */
export interface MoveResult {
	id: string;
	status: 1 | 2 | 3 | 4 | 5;
	/** The id in the destination. Ids do not change when mail moves. */
	newId?: string;
}

export function moveItems(
	ctx: DurableObjectState,
	deviceId: string,
	moves: MoveRequest[],
	caps: EasCaps,
	deps: SyncDeps,
): MoveResult[] {
	const sql = ctx.storage.sql;
	return ctx.storage.transactionSync(() =>
		moves.map((m): MoveResult => {
			if (!isSyncableFolder(ctx, m.from) || stampOf(sql, m.id, m.from) === null) return { id: m.id, status: 1 };
			if (!isSyncableFolder(ctx, m.to)) return { id: m.id, status: 2 };
			if (m.from === m.to) return { id: m.id, status: 4 };
			const toTrash = m.to === Folders.TRASH;
			if (!canMoveInto(m.to) || (toTrash ? !caps.delete : !caps.organise)) return { id: m.id, status: 5 };

			// Only a move that is allowed and about to happen may teach triage.
			deps.beforeMove?.(m);
			let moved: boolean;
			if (toTrash && !trash.TERMINAL_FOLDERS.includes(m.from)) {
				// Through the bin path, so Restore knows where it came from.
				moved = trash.trashOnly(ctx, [m.id], { now: new Date(deps.now).toISOString() }).trashed.length === 1;
			} else {
				moved = bulk.bulkMove(ctx, [m.id], m.to, deps.mailboxAddress ?? null) === 1;
			}
			if (!moved) return { id: m.id, status: 5 };
			// The device drops it from the source folder itself.
			sql.exec(`DELETE FROM eas_items WHERE device_id = ? AND folder_id = ? AND item_id = ?`, deviceId, m.from, m.id);
			return { id: m.id, status: 3, newId: m.id };
		}),
	);
}

// ── Lookups for ItemOperations, Search and replies ─────────────────

/** One message with its body, if it is in a folder a mail app can see. */
export function fetchItem(ctx: DurableObjectState, id: string, bodyLimit = EAS_MAX_FETCH_BODY_CHARS): EasItem | null {
	const item = loadItems(ctx, [id], Math.min(bodyLimit, EAS_MAX_FETCH_BODY_CHARS)).get(id);
	return item && isSyncableFolder(ctx, item.folder_id) ? item : null;
}

/** Several messages, for search results. Unknown or hidden ones are left out. */
export function fetchItems(ctx: DurableObjectState, ids: string[], bodyLimit: number): EasItem[] {
	const loaded = loadItems(ctx, ids.slice(0, 100), Math.min(bodyLimit, EAS_MAX_SYNC_BODY_CHARS));
	const out: EasItem[] = [];
	let budget = EAS_WINDOW_BODY_CHARS;
	for (const id of ids) {
		const item = loaded.get(id);
		if (!item || !isSyncableFolder(ctx, item.folder_id)) continue;
		if (budget < item.body.length && out.length > 0) break;
		budget -= item.body.length;
		out.push(item);
	}
	return out;
}

export interface AttachmentRef {
	key: string;
	filename: string;
	mimetype: string;
	size: number;
}

/** Where an attachment's bytes are, if the message is one a mail app can see. */
export function attachmentRef(ctx: DurableObjectState, emailId: string, attachmentId: string): AttachmentRef | null {
	const sql = ctx.storage.sql;
	const a = rows<{ id: string; filename: string; mimetype: string; size: number; blocked: number | null; folder_id: string }>(
		sql,
		`SELECT a.id, a.filename, a.mimetype, a.size, a.blocked, e.folder_id
		   FROM attachments a JOIN emails e ON e.id = a.email_id
		  WHERE a.id = ? AND a.email_id = ?`,
		attachmentId,
		emailId,
	)[0];
	if (!a || Number(a.blocked ?? 0) === 1 || !isSyncableFolder(ctx, a.folder_id)) return null;
	return { key: attachmentKey(emailId, a.id, a.filename), filename: a.filename, mimetype: a.mimetype, size: Number(a.size ?? 0) };
}

/** R2 keys of every attachment of a message, for building its MIME form. */
export function attachmentRefs(ctx: DurableObjectState, emailId: string): (AttachmentRef & { id: string; contentId: string | null; inline: boolean })[] {
	const item = fetchItem(ctx, emailId, 0);
	if (!item) return [];
	return item.attachments.map((a) => ({
		id: a.id,
		key: attachmentKey(emailId, a.id, a.filename),
		filename: a.filename,
		mimetype: a.mimetype,
		size: a.size,
		contentId: a.content_id,
		inline: a.disposition === "inline",
	}));
}

/**
 * ItemOperations EmptyFolderContents. Only Trash can be emptied from a device:
 * emptying any other folder would destroy mail that was never binned.
 */
export function emptyFolder(
	ctx: DurableObjectState,
	folderId: string,
	caps: EasCaps,
): { ok: boolean; reason?: "forbidden" | "not_trash" | "not_found"; deleted: number; attachmentKeys: string[] } {
	const none = { deleted: 0, attachmentKeys: [] };
	if (!isSyncableFolder(ctx, folderId)) return { ok: false, reason: "not_found", ...none };
	if (folderId !== Folders.TRASH) return { ok: false, reason: "not_trash", ...none };
	if (!caps.destroy) return { ok: false, reason: "forbidden", ...none };
	const outcome = trash.emptyTrash(ctx);
	return { ok: true, deleted: outcome.deleted, attachmentKeys: outcome.attachmentKeys };
}
