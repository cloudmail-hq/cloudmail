/**
 * Exchange ActiveSync state for one mailbox: the devices that sync it and what
 * each one knows about the folder list.
 *
 * A phone does not ask "what is in the inbox". It says "I am at sync key 41,
 * what changed", so the server has to remember, per device, what that device
 * already holds. That memory lives here, next to the mail it describes, so a
 * sync is one round trip to this Durable Object and can never see a
 * half-updated mailbox.
 *
 * ## Keys and lost responses
 *
 * Every answer that changes what the device knows carries a new key. The
 * device confirms it received the answer by sending that key next time. If the
 * answer was lost on the way, the device repeats the previous key and must get
 * the same changes again ([MS-ASCMD] 3.1.5.9).
 *
 * So an answer is never applied straight away. It is stored as "pending" and
 * applied only when the device presents the new key. A repeated old key drops
 * the pending answer and works the changes out again from the last confirmed
 * state. Keys are plain integers that start at a random base on every reset,
 * so a key from before a reset cannot be mistaken for a current one.
 *
 * Plain functions over `DurableObjectState`, like ./trash.ts and ./bulk.ts, so
 * the SQL runs under `node:sqlite` in the tests. Per-folder item sync is in
 * ./eas-sync.ts.
 */

import { Folders } from "../../shared/folders";
import { pimFolders } from "./eas-pim";

/** Migration body; registered in ./migrations.ts. */
export const EAS_MIGRATION_SQL = `
    CREATE TABLE IF NOT EXISTS eas_devices (
        device_id TEXT PRIMARY KEY,
        device_type TEXT,
        user_agent TEXT,
        version TEXT,
        app_password_id TEXT,
        info TEXT,
        folder_key INTEGER NOT NULL DEFAULT 0,
        folder_prev INTEGER,
        folder_snapshot TEXT NOT NULL DEFAULT '{}',
        folder_pending TEXT,
        ping TEXT,
        sync_request TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS eas_collections (
        device_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        sync_key INTEGER NOT NULL DEFAULT 0,
        prev_key INTEGER,
        options TEXT,
        seen_version INTEGER,
        checked_at INTEGER,
        more INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, folder_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS eas_items (
        device_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        email_id TEXT NOT NULL,
        stamp TEXT NOT NULL,
        PRIMARY KEY (device_id, folder_id, email_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS eas_pending (
        device_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        email_id TEXT NOT NULL,
        op TEXT NOT NULL,
        stamp TEXT,
        PRIMARY KEY (device_id, folder_id, email_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS eas_sent (
        device_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (device_id, client_id)
    ) WITHOUT ROWID;
`;

/** Devices one mailbox keeps state for. The least recently seen is dropped. */
export const EAS_MAX_DEVICES = 30;
/** A device not seen for this long is forgotten; it starts over if it returns. */
export const EAS_DEVICE_IDLE_MS = 180 * 24 * 60 * 60 * 1000;
/** `last_seen_at` is rewritten at most this often. */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;
/** The client stores ids as strings of at most 64 characters ([MS-ASCMD] 2.2.3.166). */
export const EAS_ID_MAX = 64;

/**
 * Folders a mail app is not shown. Each is filled by a mechanism (snooze, the
 * send queue, the screener), not by filing, and a message in one of them is
 * not yet, or not currently, mail the person should act on from a phone.
 */
const HIDDEN_FOLDERS: readonly string[] = [Folders.SNOOZED, Folders.SCHEDULED, Folders.SCREENER];

/** [MS-ASCMD] 2.2.3.186.3 folder types. */
const FOLDER_TYPES: Record<string, number> = {
	[Folders.INBOX]: 2,
	[Folders.DRAFT]: 3,
	[Folders.TRASH]: 4,
	[Folders.SENT]: 5,
};
const USER_MAIL_FOLDER = 12;

export interface EasFolder {
	id: string;
	name: string;
	type: number;
	/** Always "0" (the root): this mailbox has no nested folders. */
	parent: string;
}

export interface EasDeviceMeta {
	deviceId: string;
	deviceType?: string | null;
	userAgent?: string | null;
	version?: string | null;
	appPasswordId?: string | null;
	now: number;
}

export interface EasDeviceRow {
	device_id: string;
	device_type: string | null;
	user_agent: string | null;
	version: string | null;
	app_password_id: string | null;
	info: string | null;
	folder_key: number;
	folder_prev: number | null;
	folder_snapshot: string;
	folder_pending: string | null;
	ping: string | null;
	sync_request: string | null;
	created_at: number;
	last_seen_at: number;
}

type Sql = DurableObjectState["storage"]["sql"];

function rows<T>(sql: Sql, query: string, ...bindings: unknown[]): T[] {
	return sql.exec(query, ...(bindings as never[])).toArray() as unknown as T[];
}

/** A fresh starting key: random, so keys from before a reset never match. */
export function newKeyBase(random: () => number = Math.random): number {
	return 1_000_000 + Math.floor(random() * 1_000_000_000);
}

/** A sync key as the client sent it, or null if it is not one of ours. */
export function parseKey(key: string | null | undefined): number | null {
	if (typeof key !== "string" || !/^\d{1,15}$/.test(key)) return null;
	return Number(key);
}

// ── Devices ────────────────────────────────────────────────────────

export function getDevice(ctx: DurableObjectState, deviceId: string): EasDeviceRow | null {
	return rows<EasDeviceRow>(ctx.storage.sql, `SELECT * FROM eas_devices WHERE device_id = ?`, deviceId)[0] ?? null;
}

export function forgetDevice(ctx: DurableObjectState, deviceId: string): void {
	const sql = ctx.storage.sql;
	ctx.storage.transactionSync(() => {
		for (const table of ["eas_items", "eas_pending", "eas_collections", "eas_client_ids", "eas_sent", "eas_devices"]) {
			sql.exec(`DELETE FROM ${table} WHERE device_id = ?`, deviceId);
		}
	});
}

/**
 * Record that a device made a request, creating its row on first contact.
 * Old devices are pruned only when a new one arrives, so the common path is
 * one read.
 */
export function touchDevice(ctx: DurableObjectState, meta: EasDeviceMeta): EasDeviceRow {
	const sql = ctx.storage.sql;
	const existing = getDevice(ctx, meta.deviceId);
	if (existing) {
		const changed =
			(meta.appPasswordId ?? null) !== existing.app_password_id ||
			(meta.version ?? null) !== existing.version ||
			meta.now - existing.last_seen_at >= TOUCH_INTERVAL_MS;
		if (changed) {
			sql.exec(
				`UPDATE eas_devices SET last_seen_at = ?, device_type = ?, user_agent = ?, version = ?, app_password_id = ? WHERE device_id = ?`,
				meta.now,
				meta.deviceType ?? existing.device_type,
				meta.userAgent ?? existing.user_agent,
				meta.version ?? existing.version,
				meta.appPasswordId ?? existing.app_password_id,
				meta.deviceId,
			);
		}
		return getDevice(ctx, meta.deviceId)!;
	}

	const stale = rows<{ device_id: string }>(
		sql,
		`SELECT device_id FROM eas_devices WHERE last_seen_at < ?`,
		meta.now - EAS_DEVICE_IDLE_MS,
	);
	for (const row of stale) forgetDevice(ctx, row.device_id);
	const kept = rows<{ device_id: string }>(sql, `SELECT device_id FROM eas_devices ORDER BY last_seen_at DESC`);
	for (const row of kept.slice(EAS_MAX_DEVICES - 1)) forgetDevice(ctx, row.device_id);

	sql.exec(
		`INSERT INTO eas_devices (device_id, device_type, user_agent, version, app_password_id, created_at, last_seen_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		meta.deviceId,
		meta.deviceType ?? null,
		meta.userAgent ?? null,
		meta.version ?? null,
		meta.appPasswordId ?? null,
		meta.now,
		meta.now,
	);
	return getDevice(ctx, meta.deviceId)!;
}

/** Devices for the settings screen: no sync state, only who and when. */
export function listDevices(ctx: DurableObjectState) {
	return rows<EasDeviceRow>(ctx.storage.sql, `SELECT * FROM eas_devices ORDER BY last_seen_at DESC`).map((d) => ({
		deviceId: d.device_id,
		deviceType: d.device_type,
		userAgent: d.user_agent,
		version: d.version,
		appPasswordId: d.app_password_id,
		info: safeJson<Record<string, string>>(d.info) ?? {},
		createdAt: d.created_at,
		lastSeenAt: d.last_seen_at,
	}));
}

/** Forget every device that signed in with one app password (it was revoked). */
export function forgetDevicesOf(ctx: DurableObjectState, appPasswordId: string): number {
	const found = rows<{ device_id: string }>(
		ctx.storage.sql,
		`SELECT device_id FROM eas_devices WHERE app_password_id = ?`,
		appPasswordId,
	);
	for (const row of found) forgetDevice(ctx, row.device_id);
	return found.length;
}

/** What the device said about itself (Settings DeviceInformation, Provision). Bounded. */
export function setDeviceInfo(ctx: DurableObjectState, deviceId: string, info: Record<string, string>): void {
	const clean: Record<string, string> = {};
	for (const [key, value] of Object.entries(info).slice(0, 12)) {
		if (typeof value === "string" && value) clean[key.slice(0, 40)] = value.slice(0, 200);
	}
	ctx.storage.sql.exec(`UPDATE eas_devices SET info = ? WHERE device_id = ?`, JSON.stringify(clean), deviceId);
}

/** Small per-device JSON slots: the last Ping and the last Sync request shape. */
export function setDeviceSlot(ctx: DurableObjectState, deviceId: string, slot: "ping" | "sync_request", value: unknown): void {
	const text = value === null || value === undefined ? null : JSON.stringify(value);
	// Bounded: these come from the client.
	if (text !== null && text.length > 64_000) return;
	ctx.storage.sql.exec(`UPDATE eas_devices SET ${slot} = ? WHERE device_id = ?`, text, deviceId);
}

export function safeJson<T>(text: string | null | undefined): T | null {
	if (!text) return null;
	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

// ── Sent-message dedupe ────────────────────────────────────────────

/**
 * Claim a SendMail `ClientId`. False when this device already sent a message
 * with it: the client is retrying a send whose answer it lost, and sending
 * again would deliver the message twice.
 */
export function claimSend(ctx: DurableObjectState, deviceId: string, clientId: string, now: number): boolean {
	const sql = ctx.storage.sql;
	sql.exec(`DELETE FROM eas_sent WHERE at < ?`, now - 7 * 24 * 60 * 60 * 1000);
	const id = clientId.slice(0, 200);
	if (rows(sql, `SELECT 1 FROM eas_sent WHERE device_id = ? AND client_id = ?`, deviceId, id).length) return false;
	sql.exec(`INSERT INTO eas_sent (device_id, client_id, at) VALUES (?, ?, ?)`, deviceId, id, now);
	return true;
}

/** Give a claim back: the send was refused before the provider took it. */
export function releaseSend(ctx: DurableObjectState, deviceId: string, clientId: string): void {
	ctx.storage.sql.exec(`DELETE FROM eas_sent WHERE device_id = ? AND client_id = ?`, deviceId, clientId.slice(0, 200));
}

// ── Folder list ────────────────────────────────────────────────────

/**
 * The folders a mail app sees, in a stable order: the mail folders, then each
 * calendar and address book (`./eas-pim.ts`, ids `cal.…` and `book.…`).
 */
export function folderList(ctx: DurableObjectState, now = Date.now()): EasFolder[] {
	const found = rows<{ id: string; name: string }>(ctx.storage.sql, `SELECT id, name FROM folders ORDER BY id`);
	const mail = found
		.filter((f) => !HIDDEN_FOLDERS.includes(f.id) && f.id.length <= EAS_ID_MAX && f.id !== "0" && !/^(cal|book)\./.test(f.id))
		.map((f) => ({ id: f.id, name: f.name, type: FOLDER_TYPES[f.id] ?? USER_MAIL_FOLDER, parent: "0" }));
	return [...mail, ...pimFolders(ctx, now).filter((f) => f.id.length <= EAS_ID_MAX)];
}

export function isSyncableFolder(ctx: DurableObjectState, folderId: string): boolean {
	if (HIDDEN_FOLDERS.includes(folderId) || folderId.length > EAS_ID_MAX || folderId === "0") return false;
	return rows(ctx.storage.sql, `SELECT 1 FROM folders WHERE id = ?`, folderId).length > 0;
}

/** What the device believes about a folder: its name and parent. */
/** What a device was told about each folder. `t` (type) is absent in snapshots older than 1.11.0. */
type FolderSnapshot = Record<string, { n: string; p: string; t?: number }>;

function snapshotOf(folders: EasFolder[]): FolderSnapshot {
	const out: FolderSnapshot = {};
	for (const f of folders) out[f.id] = { n: f.name, p: f.parent, t: f.type };
	return out;
}

export interface FolderSyncResult {
	/** 1 success, 9 the key is not one this device holds ([MS-ASCMD] 2.2.3.177.5). */
	status: 1 | 9;
	key: string;
	adds: EasFolder[];
	updates: EasFolder[];
	deletes: string[];
}

/**
 * Bring the device's folder state up to the key it presented. Null when the
 * key is neither the current one nor the one before it.
 */
function settleFolderKey(ctx: DurableObjectState, device: EasDeviceRow, key: number): FolderSnapshot | null {
	const sql = ctx.storage.sql;
	if (key === device.folder_key && device.folder_key !== 0) {
		if (device.folder_pending === null) return safeJson<FolderSnapshot>(device.folder_snapshot) ?? {};
		// The device has the last answer: what was pending is now what it knows.
		sql.exec(
			`UPDATE eas_devices SET folder_snapshot = folder_pending, folder_pending = NULL, folder_prev = NULL WHERE device_id = ?`,
			device.device_id,
		);
		return safeJson<FolderSnapshot>(device.folder_pending) ?? {};
	}
	if (device.folder_prev !== null && key === device.folder_prev && device.folder_pending !== null) {
		// The last answer was lost. Forget it and answer again from what the device has.
		sql.exec(
			`UPDATE eas_devices SET folder_key = folder_prev, folder_pending = NULL, folder_prev = NULL WHERE device_id = ?`,
			device.device_id,
		);
		return safeJson<FolderSnapshot>(device.folder_snapshot) ?? {};
	}
	return null;
}

/** FolderSync: the folder changes since `keyText`, or everything for "0". */
export function folderSync(
	ctx: DurableObjectState,
	deviceId: string,
	keyText: string,
	random: () => number = Math.random,
): FolderSyncResult {
	const sql = ctx.storage.sql;
	const none = { adds: [], updates: [], deletes: [] };
	return ctx.storage.transactionSync(() => {
		const device = getDevice(ctx, deviceId);
		const key = parseKey(keyText);
		if (!device || key === null) return { status: 9 as const, key: keyText, ...none };
		const current = folderList(ctx);

		if (key === 0) {
			const base = newKeyBase(random);
			sql.exec(
				`UPDATE eas_devices SET folder_key = ?, folder_prev = NULL, folder_snapshot = '{}', folder_pending = ? WHERE device_id = ?`,
				base,
				JSON.stringify(snapshotOf(current)),
				deviceId,
			);
			return { status: 1 as const, key: String(base), adds: current, updates: [], deletes: [] };
		}

		const known = settleFolderKey(ctx, device, key);
		if (!known) return { status: 9 as const, key: keyText, ...none };

		const adds: EasFolder[] = [];
		const updates: EasFolder[] = [];
		// A folder whose type changed (another calendar became the default) is
		// removed and added again: an Update cannot change a folder's type.
		const retyped: string[] = [];
		for (const f of current) {
			const had = known[f.id];
			if (!had) adds.push(f);
			else if (had.t !== undefined && had.t !== f.type) {
				retyped.push(f.id);
				adds.push(f);
			} else if (had.n !== f.name || had.p !== f.parent) updates.push(f);
		}
		const live = new Set(current.map((f) => f.id));
		const deletes = [...Object.keys(known).filter((id) => !live.has(id)), ...retyped];
		if (!adds.length && !updates.length && !deletes.length) {
			return { status: 1 as const, key: String(key), ...none };
		}
		sql.exec(
			`UPDATE eas_devices SET folder_key = ?, folder_prev = ?, folder_pending = ? WHERE device_id = ?`,
			key + 1,
			key,
			JSON.stringify(snapshotOf(current)),
			deviceId,
		);
		return { status: 1 as const, key: String(key + 1), adds, updates, deletes };
	});
}

export type FolderChange =
	| { kind: "create"; name: string; parent: string }
	| { kind: "update"; id: string; name: string; parent: string }
	| { kind: "delete"; id: string };

export interface FolderChangeResult {
	/**
	 * FolderCreate / FolderUpdate / FolderDelete status ([MS-ASCMD] 2.2.3.177.3
	 * to .6): 1 done, 2 the name is taken, 3 a built-in folder, 4 no such
	 * folder, 9 key mismatch, 10 a malformed request.
	 */
	status: 1 | 2 | 3 | 4 | 9 | 10;
	key: string;
	serverId?: string;
	/** Messages moved to the inbox by a delete. */
	moved?: number;
}

/** Same rule as the REST route's `slugify`: the id a folder name becomes. */
export function folderSlug(name: string): string {
	return name
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^\w-]+/g, "")
		.replace(/--+/g, "-")
		.replace(/^-+/, "")
		.replace(/-+$/, "");
}

/**
 * Create, rename or delete a folder for a device.
 *
 * The device applies the change to its own list as soon as it gets the new
 * key, so the snapshot is updated to match here and no pending answer is
 * kept. A parent other than the root is recorded as what the device believes:
 * folders are flat here, so its next FolderSync moves the folder to the root.
 */
export function folderChange(ctx: DurableObjectState, deviceId: string, keyText: string, change: FolderChange): FolderChangeResult {
	const sql = ctx.storage.sql;
	return ctx.storage.transactionSync(() => {
		const device = getDevice(ctx, deviceId);
		const key = parseKey(keyText);
		const fail = (status: FolderChangeResult["status"]): FolderChangeResult => ({ status, key: keyText });
		if (!device || key === null || key === 0) return fail(9);
		const known = settleFolderKey(ctx, device, key);
		if (!known) return fail(9);

		let serverId: string;
		let moved: number | undefined;
		if (change.kind === "create") {
			const name = change.name.trim();
			serverId = folderSlug(name);
			if (!name || name.length > 120 || !serverId || serverId.length > EAS_ID_MAX || serverId === "0") return fail(10);
			if (rows(sql, `SELECT 1 FROM folders WHERE id = ?1 OR name = ?2`, serverId, name).length) return fail(2);
			sql.exec(`INSERT INTO folders (id, name, is_deletable) VALUES (?, ?, 1)`, serverId, name);
			known[serverId] = { n: name, p: change.parent || "0" };
		} else {
			serverId = change.id;
			const folder = rows<{ id: string; is_deletable: number }>(
				sql,
				`SELECT id, is_deletable FROM folders WHERE id = ?`,
				serverId,
			)[0];
			if (!folder || !isSyncableFolder(ctx, serverId)) return fail(4);
			if (folder.is_deletable === 0) return fail(3);
			if (change.kind === "update") {
				const name = change.name.trim();
				if (!name || name.length > 120) return fail(10);
				if (rows(sql, `SELECT 1 FROM folders WHERE name = ?1 AND id != ?2`, name, serverId).length) return fail(2);
				sql.exec(`UPDATE folders SET name = ? WHERE id = ?`, name, serverId);
				known[serverId] = { n: name, p: change.parent || "0" };
			} else {
				// Its mail goes to the inbox, as in ./folders.ts: `emails.folder_id`
				// cascades on delete, and deleting a folder must not destroy mail.
				moved = sql.exec(`UPDATE emails SET folder_id = ? WHERE folder_id = ? RETURNING id`, Folders.INBOX, serverId).toArray().length;
				sql.exec(`DELETE FROM folders WHERE id = ?`, serverId);
				for (const table of ["eas_items", "eas_pending", "eas_collections", "eas_client_ids"]) {
					sql.exec(`DELETE FROM ${table} WHERE folder_id = ?`, serverId);
				}
				delete known[serverId];
			}
		}
		sql.exec(
			`UPDATE eas_devices SET folder_key = ?, folder_prev = NULL, folder_pending = NULL, folder_snapshot = ? WHERE device_id = ?`,
			key + 1,
			JSON.stringify(known),
			deviceId,
		);
		return { status: 1, key: String(key + 1), serverId, ...(moved !== undefined ? { moved } : {}) };
	});
}
