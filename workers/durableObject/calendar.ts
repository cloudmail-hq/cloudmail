/**
 * Calendars and contacts for one mailbox (migration 55).
 *
 * ## Source of truth
 *
 * A stored event is the iCalendar text a client sent, and a stored contact is
 * its vCard text. The other columns (start, end, title, names, addresses) are
 * read out of that text on every write so the app can list and search without
 * parsing. Nothing the app does rewrites a client's object except the edit the
 * person asked for, so properties this app does not understand survive.
 *
 * ## Sync
 *
 * Each collection (a calendar or an address book) has a counter, `modseq`,
 * that goes up on every change in it. Each item records the counter value of
 * its last change. A deleted item stays as a tombstone (`deleted = 1`, no
 * text) so a client can be told it went. A WebDAV sync token is the counter
 * value: "what changed since 41" is every row with `modseq > 41`
 * (RFC 6578). Tombstones older than `TOMBSTONE_DAYS` are removed, and the
 * collection's `token_floor` rises so a token from before that is refused and
 * the client starts over.
 *
 * Every write runs inside one `transactionSync`, so a counter bump and the row
 * it describes are never seen apart.
 *
 * Plain functions over `DurableObjectState`, like ./followups.ts, so the SQL
 * runs under `node:sqlite` in the tests.
 */

import {
	extractCalendarObject,
	SAFE_MAX_MS,
	SAFE_MIN_MS,
	occurrencesBetween,
	stripMethod,
	type CalendarObjectInfo,
	type Occurrence,
} from "../../shared/calendar-events";
import { parseVCard, summarizeVCard, writeVCard } from "../../shared/vcard";
import { resolveZone } from "../../shared/timezones";

export const CALENDAR_MIGRATION_SQL = `
    CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        is_default INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        modseq INTEGER NOT NULL DEFAULT 0,
        token_floor INTEGER NOT NULL DEFAULT 0,
        dead_props TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL,
        name TEXT NOT NULL,
        uid TEXT NOT NULL,
        ics TEXT NOT NULL DEFAULT '',
        etag TEXT NOT NULL,
        dtstart INTEGER,
        dtend INTEGER,
        all_day INTEGER NOT NULL DEFAULT 0,
        rrule TEXT,
        summary TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        status TEXT,
        organizer TEXT,
        attendees TEXT NOT NULL DEFAULT '[]',
        modseq INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_name ON events(calendar_id, name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_uid ON events(calendar_id, uid) WHERE deleted = 0;
    CREATE INDEX IF NOT EXISTS idx_events_modseq ON events(calendar_id, modseq);
    CREATE INDEX IF NOT EXISTS idx_events_range ON events(calendar_id, dtstart) WHERE deleted = 0;
    CREATE INDEX IF NOT EXISTS idx_events_uid_any ON events(uid) WHERE deleted = 0;

    CREATE TABLE IF NOT EXISTS address_books (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_default INTEGER NOT NULL DEFAULT 0,
        modseq INTEGER NOT NULL DEFAULT 0,
        token_floor INTEGER NOT NULL DEFAULT 0,
        dead_props TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL,
        name TEXT NOT NULL,
        uid TEXT NOT NULL,
        vcard TEXT NOT NULL DEFAULT '',
        etag TEXT NOT NULL,
        fn TEXT NOT NULL DEFAULT '',
        org TEXT NOT NULL DEFAULT '',
        emails TEXT NOT NULL DEFAULT '[]',
        phones TEXT NOT NULL DEFAULT '[]',
        is_group INTEGER NOT NULL DEFAULT 0,
        modseq INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_name ON contacts(book_id, name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_uid ON contacts(book_id, uid) WHERE deleted = 0;
    CREATE INDEX IF NOT EXISTS idx_contacts_modseq ON contacts(book_id, modseq);
    CREATE INDEX IF NOT EXISTS idx_contacts_fn ON contacts(fn COLLATE NOCASE) WHERE deleted = 0;
`;

/** Calendars and address books one mailbox may have. */
export const MAX_COLLECTIONS = 50;
/** Items in one calendar or address book. */
export const MAX_ITEMS_PER_COLLECTION = 20000;
/** How long a tombstone is kept for clients that have not synced. */
export const TOMBSTONE_DAYS = 90;
/** Resource names (the last path segment a client chose). */
export const MAX_NAME_CHARS = 200;
export const MAX_VCARD_CHARS = 256 * 1024;

export const DEFAULT_CALENDAR_ID = "default";
export const DEFAULT_BOOK_ID = "contacts";

/** Collection ids are part of DAV paths, so they stay plain. */
export const COLLECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A resource name a client may use: one path segment, no dot-segments. */
export function validItemName(name: string): boolean {
	return name.length > 0 && name.length <= MAX_NAME_CHARS && !/[/\\\x00-\x1f]/.test(name) && name !== "." && name !== "..";
}

type Ctx = DurableObjectState;

function rows<T>(ctx: Ctx, query: string, ...bindings: unknown[]): T[] {
	return [...ctx.storage.sql.exec(query, ...bindings)] as unknown as T[];
}

function one<T>(ctx: Ctx, query: string, ...bindings: unknown[]): T | undefined {
	return rows<T>(ctx, query, ...bindings)[0];
}

// ── Collections ────────────────────────────────────────────────────

export interface CalendarRow {
	id: string;
	name: string;
	description: string;
	color: string | null;
	timezone: string;
	is_default: number;
	sort_order: number;
	modseq: number;
	token_floor: number;
	dead_props: string;
	created_at: number;
	updated_at: number;
}

export interface CalendarView {
	id: string;
	name: string;
	description: string;
	color: string | null;
	timezone: string;
	isDefault: boolean;
	syncToken: number;
	count: number;
	sortOrder: number;
	/** WebDAV properties a client set that this server does not interpret, by `{ns}name`. */
	deadProps: Record<string, unknown>;
}

export interface AddressBookRow {
	id: string;
	name: string;
	description: string;
	is_default: number;
	modseq: number;
	token_floor: number;
	dead_props: string;
	created_at: number;
	updated_at: number;
}

export interface AddressBookView {
	id: string;
	name: string;
	description: string;
	isDefault: boolean;
	syncToken: number;
	count: number;
	readOnly: false;
	deadProps: Record<string, unknown>;
}

/** Make the default calendar and address book on first use. */
export function ensureDefaults(ctx: Ctx, now: number, timezone = "UTC"): void {
	if (!one(ctx, `SELECT 1 FROM calendars LIMIT 1`)) {
		ctx.storage.sql.exec(
			`INSERT OR IGNORE INTO calendars (id, name, timezone, is_default, created_at, updated_at) VALUES (?, 'Calendar', ?, 1, ?, ?)`,
			DEFAULT_CALENDAR_ID,
			timezone,
			now,
			now,
		);
	}
	if (!one(ctx, `SELECT 1 FROM address_books LIMIT 1`)) {
		ctx.storage.sql.exec(
			`INSERT OR IGNORE INTO address_books (id, name, is_default, created_at, updated_at) VALUES (?, 'Contacts', 1, ?, ?)`,
			DEFAULT_BOOK_ID,
			now,
			now,
		);
	}
}

function calendarView(ctx: Ctx, row: CalendarRow): CalendarView {
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM events WHERE calendar_id = ? AND deleted = 0`, row.id)?.n ?? 0;
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		color: row.color,
		timezone: row.timezone,
		isDefault: row.is_default === 1,
		syncToken: row.modseq,
		count,
		sortOrder: row.sort_order,
		deadProps: parseDeadProps(row.dead_props),
	};
}

function parseDeadProps(raw: string): Record<string, unknown> {
	try {
		const v = JSON.parse(raw) as unknown;
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** Dead properties one collection may hold, and the size of each as JSON. */
export const MAX_DEAD_PROPS = 40;
export const MAX_DEAD_PROP_CHARS = 4096;

/**
 * Set or remove WebDAV properties this server does not interpret (RFC 4918
 * §4.3), all or nothing. `value: null` removes. Returns false when the result
 * would exceed the limits.
 */
export function patchDeadProps(ctx: Ctx, kind: "calendar" | "book", id: string, changes: { name: string; value: unknown }[], now: number): boolean {
	const table = kind === "calendar" ? "calendars" : "address_books";
	const row = one<{ dead_props: string }>(ctx, `SELECT dead_props FROM ${table} WHERE id = ?`, id);
	if (!row) return false;
	const props = parseDeadProps(row.dead_props);
	for (const c of changes) {
		if (c.value === null) delete props[c.name];
		else {
			if (c.name.length > 300 || JSON.stringify(c.value).length > MAX_DEAD_PROP_CHARS) return false;
			props[c.name] = c.value;
		}
	}
	if (Object.keys(props).length > MAX_DEAD_PROPS) return false;
	ctx.storage.sql.exec(`UPDATE ${table} SET dead_props = ?, updated_at = ? WHERE id = ?`, JSON.stringify(props), now, id);
	return true;
}

export function listCalendars(ctx: Ctx, now: number): CalendarView[] {
	ensureDefaults(ctx, now);
	return rows<CalendarRow>(ctx, `SELECT * FROM calendars ORDER BY is_default DESC, sort_order, name COLLATE NOCASE`).map((r) =>
		calendarView(ctx, r),
	);
}

export function getCalendar(ctx: Ctx, id: string, now: number): CalendarView | null {
	ensureDefaults(ctx, now);
	const row = one<CalendarRow>(ctx, `SELECT * FROM calendars WHERE id = ?`, id);
	return row ? calendarView(ctx, row) : null;
}

export function calendarRow(ctx: Ctx, id: string): CalendarRow | undefined {
	if (id === DEFAULT_CALENDAR_ID) ensureDefaults(ctx, Date.now());
	return one<CalendarRow>(ctx, `SELECT * FROM calendars WHERE id = ?`, id);
}

export interface CalendarInput {
	name?: string;
	description?: string;
	color?: string | null;
	timezone?: string;
	sortOrder?: number;
}

const COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

function cleanCalendarInput(input: CalendarInput): CalendarInput {
	const out: CalendarInput = {};
	if (input.name !== undefined) out.name = input.name.replace(/[\x00-\x1f]/g, " ").trim().slice(0, 120) || "Calendar";
	if (input.description !== undefined) out.description = input.description.slice(0, 2000);
	if (input.color !== undefined) out.color = input.color && COLOR.test(input.color) ? input.color.slice(0, 7).toUpperCase() : null;
	// A zone the runtime does not know would make every new event fail; it
	// is read as its IANA name (a Windows name maps to one), else left unset.
	if (input.timezone !== undefined) {
		const zone = resolveZone(input.timezone.slice(0, 64));
		if (zone) out.timezone = zone;
	}
	if (input.sortOrder !== undefined && Number.isFinite(input.sortOrder)) out.sortOrder = Math.max(0, Math.min(1_000_000, Math.trunc(input.sortOrder)));
	return out;
}

export type CreateResult<T> = { ok: true; value: T } | { ok: false; reason: "exists" | "limit" | "invalid" };

export function createCalendar(ctx: Ctx, id: string, input: CalendarInput, now: number): CreateResult<CalendarView> {
	ensureDefaults(ctx, now);
	if (!COLLECTION_ID.test(id)) return { ok: false, reason: "invalid" };
	if (calendarRow(ctx, id) || one(ctx, `SELECT 1 FROM address_books WHERE id = ?`, id)) return { ok: false, reason: "exists" };
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM calendars`)?.n ?? 0;
	if (count >= MAX_COLLECTIONS) return { ok: false, reason: "limit" };
	const c = cleanCalendarInput(input);
	// The counter starts at the current time in ms, so a calendar made again
	// under a deleted one's id never reissues a token an old client holds:
	// every token from before is below the new floor and is refused.
	ctx.storage.sql.exec(
		`INSERT INTO calendars (id, name, description, color, timezone, is_default, sort_order, modseq, token_floor, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
		id,
		c.name ?? "Calendar",
		c.description ?? "",
		c.color ?? null,
		c.timezone ?? "UTC",
		count,
		now,
		now,
		now,
		now,
	);
	return { ok: true, value: calendarView(ctx, calendarRow(ctx, id)!) };
}

export function updateCalendar(ctx: Ctx, id: string, input: CalendarInput, now: number): CalendarView | null {
	ensureDefaults(ctx, now);
	const row = calendarRow(ctx, id);
	if (!row) return null;
	const c = cleanCalendarInput(input);
	ctx.storage.sql.exec(
		`UPDATE calendars SET name = ?, description = ?, color = ?, timezone = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
		c.name ?? row.name,
		c.description ?? row.description,
		c.color === undefined ? row.color : c.color,
		c.timezone ?? row.timezone,
		c.sortOrder ?? row.sort_order,
		now,
		id,
	);
	return calendarView(ctx, calendarRow(ctx, id)!);
}

/**
 * Delete a calendar and everything in it. The last calendar cannot go: the
 * app and RSVPs always need one to put events in. Deleting the default makes
 * the oldest remaining one the default.
 */
/**
 * What mail apps held of a deleted calendar or address book (`./eas-pim.ts`).
 * A collection made again under the same id starts clean, and the next
 * FolderSync tells the device the folder went.
 */
function forgetEasFolder(ctx: Ctx, folderId: string): void {
	for (const table of ["eas_items", "eas_pending", "eas_collections", "eas_client_ids"]) {
		try {
			ctx.storage.sql.exec(`DELETE FROM ${table} WHERE folder_id = ?`, folderId);
		} catch {
			/* before migration 56 there is no eas_client_ids */
		}
	}
}

export function deleteCalendar(ctx: Ctx, id: string, now: number): "deleted" | "not_found" | "last" {
	ensureDefaults(ctx, now);
	const row = calendarRow(ctx, id);
	if (!row) return "not_found";
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM calendars`)?.n ?? 0;
	if (count <= 1) return "last";
	ctx.storage.transactionSync(() => {
		ctx.storage.sql.exec(`DELETE FROM events WHERE calendar_id = ?`, id);
		ctx.storage.sql.exec(`DELETE FROM calendars WHERE id = ?`, id);
		forgetEasFolder(ctx, `cal.${id}`);
		if (row.is_default === 1) {
			ctx.storage.sql.exec(
				`UPDATE calendars SET is_default = 1 WHERE id = (SELECT id FROM calendars ORDER BY created_at, id LIMIT 1)`,
			);
		}
	});
	return "deleted";
}

export function defaultCalendarId(ctx: Ctx, now: number): string {
	ensureDefaults(ctx, now);
	return (
		one<{ id: string }>(ctx, `SELECT id FROM calendars ORDER BY is_default DESC, created_at, id LIMIT 1`)?.id ?? DEFAULT_CALENDAR_ID
	);
}

function bookView(ctx: Ctx, row: AddressBookRow): AddressBookView {
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM contacts WHERE book_id = ? AND deleted = 0`, row.id)?.n ?? 0;
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		isDefault: row.is_default === 1,
		syncToken: row.modseq,
		count,
		readOnly: false,
		deadProps: parseDeadProps(row.dead_props),
	};
}

export function listAddressBooks(ctx: Ctx, now: number): AddressBookView[] {
	ensureDefaults(ctx, now);
	return rows<AddressBookRow>(ctx, `SELECT * FROM address_books ORDER BY is_default DESC, name COLLATE NOCASE`).map((r) =>
		bookView(ctx, r),
	);
}

export function bookRow(ctx: Ctx, id: string): AddressBookRow | undefined {
	if (id === DEFAULT_BOOK_ID) ensureDefaults(ctx, Date.now());
	return one<AddressBookRow>(ctx, `SELECT * FROM address_books WHERE id = ?`, id);
}

export function getAddressBook(ctx: Ctx, id: string, now: number): AddressBookView | null {
	ensureDefaults(ctx, now);
	const row = bookRow(ctx, id);
	return row ? bookView(ctx, row) : null;
}

export function createAddressBook(ctx: Ctx, id: string, input: { name?: string; description?: string }, now: number): CreateResult<AddressBookView> {
	ensureDefaults(ctx, now);
	if (!COLLECTION_ID.test(id) || id === "directory") return { ok: false, reason: "invalid" };
	if (bookRow(ctx, id) || calendarRow(ctx, id)) return { ok: false, reason: "exists" };
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM address_books`)?.n ?? 0;
	if (count >= MAX_COLLECTIONS) return { ok: false, reason: "limit" };
	ctx.storage.sql.exec(
		`INSERT INTO address_books (id, name, description, modseq, token_floor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id,
		(input.name ?? "").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 120) || "Contacts",
		(input.description ?? "").slice(0, 2000),
		now,
		now,
		now,
		now,
	);
	return { ok: true, value: bookView(ctx, bookRow(ctx, id)!) };
}

export function updateAddressBook(ctx: Ctx, id: string, input: { name?: string; description?: string }, now: number): AddressBookView | null {
	ensureDefaults(ctx, now);
	const row = bookRow(ctx, id);
	if (!row) return null;
	ctx.storage.sql.exec(
		`UPDATE address_books SET name = ?, description = ?, updated_at = ? WHERE id = ?`,
		input.name !== undefined ? input.name.replace(/[\x00-\x1f]/g, " ").trim().slice(0, 120) || row.name : row.name,
		input.description !== undefined ? input.description.slice(0, 2000) : row.description,
		now,
		id,
	);
	return bookView(ctx, bookRow(ctx, id)!);
}

export function deleteAddressBook(ctx: Ctx, id: string, now: number): "deleted" | "not_found" | "last" {
	ensureDefaults(ctx, now);
	const row = bookRow(ctx, id);
	if (!row) return "not_found";
	const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM address_books`)?.n ?? 0;
	if (count <= 1) return "last";
	ctx.storage.transactionSync(() => {
		ctx.storage.sql.exec(`DELETE FROM contacts WHERE book_id = ?`, id);
		ctx.storage.sql.exec(`DELETE FROM address_books WHERE id = ?`, id);
		forgetEasFolder(ctx, `book.${id}`);
		if (row.is_default === 1) {
			ctx.storage.sql.exec(
				`UPDATE address_books SET is_default = 1 WHERE id = (SELECT id FROM address_books ORDER BY created_at, id LIMIT 1)`,
			);
		}
	});
	return "deleted";
}

export function defaultBookId(ctx: Ctx, now: number): string {
	ensureDefaults(ctx, now);
	return one<{ id: string }>(ctx, `SELECT id FROM address_books ORDER BY is_default DESC, created_at, id LIMIT 1`)?.id ?? DEFAULT_BOOK_ID;
}

// ── Items, shared between events and contacts ─────────────────────

type Kind = "event" | "contact";

const TABLE: Record<Kind, { items: string; parent: string; key: string; text: string; collections: string }> = {
	event: { items: "events", parent: "calendar_id", key: "calendar_id", text: "ics", collections: "calendars" },
	contact: { items: "contacts", parent: "book_id", key: "book_id", text: "vcard", collections: "address_books" },
};

/** Take the next counter value of a collection. Call inside a transaction. */
function bumpModseq(ctx: Ctx, kind: Kind, collectionId: string, now: number): number {
	const t = TABLE[kind];
	ctx.storage.sql.exec(`UPDATE ${t.collections} SET modseq = modseq + 1, updated_at = ? WHERE id = ?`, now, collectionId);
	return one<{ modseq: number }>(ctx, `SELECT modseq FROM ${t.collections} WHERE id = ?`, collectionId)!.modseq;
}

function etagFor(id: string, modseq: number): string {
	return `"${id.slice(0, 8)}-${modseq}"`;
}

export interface ItemMeta {
	id: string;
	name: string;
	uid: string;
	etag: string;
	modseq: number;
	deleted: boolean;
}

export interface StoredItem extends ItemMeta {
	text: string;
}

function itemMeta(row: { id: string; name: string; uid: string; etag: string; modseq: number; deleted: number }): ItemMeta {
	return { id: row.id, name: row.name, uid: row.uid, etag: row.etag, modseq: row.modseq, deleted: row.deleted === 1 };
}

export function listItems(ctx: Ctx, kind: Kind, collectionId: string): ItemMeta[] {
	const t = TABLE[kind];
	return rows<{ id: string; name: string; uid: string; etag: string; modseq: number; deleted: number }>(
		ctx,
		`SELECT id, name, uid, etag, modseq, deleted FROM ${t.items} WHERE ${t.key} = ? AND deleted = 0 ORDER BY name`,
		collectionId,
	).map(itemMeta);
}

export function getItems(ctx: Ctx, kind: Kind, collectionId: string, names: string[]): StoredItem[] {
	const t = TABLE[kind];
	const out: StoredItem[] = [];
	for (const chunk of chunks([...new Set(names)], 50)) {
		const found = rows<{ id: string; name: string; uid: string; etag: string; modseq: number; deleted: number; text: string }>(
			ctx,
			`SELECT id, name, uid, etag, modseq, deleted, ${t.text} AS text FROM ${t.items}
			  WHERE ${t.key} = ? AND deleted = 0 AND name IN (${chunk.map(() => "?").join(",")})`,
			collectionId,
			...chunk,
		);
		for (const r of found) out.push({ ...itemMeta(r), text: r.text });
	}
	return out;
}

export function getItem(ctx: Ctx, kind: Kind, collectionId: string, name: string): StoredItem | null {
	return getItems(ctx, kind, collectionId, [name])[0] ?? null;
}

/** Transactions here nest (a move is a put and a delete), so only the outer call opens one. */
const openTx = new WeakSet<object>();
function tx<T>(ctx: Ctx, fn: () => T): T {
	if (openTx.has(ctx)) return fn();
	openTx.add(ctx);
	try {
		return ctx.storage.transactionSync(fn);
	} finally {
		openTx.delete(ctx);
	}
}

function chunks<T>(list: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}

export interface Preconditions {
	/** `If-Match`: the stored etag must be one of these, or `*` for "exists". */
	ifMatch?: string[] | null;
	/** `If-None-Match: *`: the resource must not exist. */
	ifNoneMatchAny?: boolean;
}

export type PutResult =
	| { status: "created" | "updated"; etag: string; id: string; modseq: number }
	| { status: "precondition_failed" }
	| { status: "not_found" }
	| { status: "uid_conflict"; existingName: string }
	| { status: "invalid"; reason: string }
	| { status: "limit" };

function checkPreconditions(existing: { etag: string } | undefined, pre: Preconditions): boolean {
	if (pre.ifNoneMatchAny && existing) return false;
	if (pre.ifMatch && pre.ifMatch.length > 0) {
		if (!existing) return false;
		if (!pre.ifMatch.includes("*") && !pre.ifMatch.includes(existing.etag)) return false;
	}
	return true;
}

interface ExistingRow {
	id: string;
	etag: string;
	deleted: number;
	uid: string;
}

/**
 * Store an event under `name` in a calendar, replacing what was there.
 *
 * The UID must be unique in the calendar (RFC 4791 §5.3.2.1
 * `no-uid-conflict`), and a resource keeps its UID for life: a PUT that
 * changes it is refused rather than silently turning one event into another.
 */
export function putEvent(
	ctx: Ctx,
	calendarId: string,
	name: string,
	ics: string,
	pre: Preconditions,
	now: number,
	newId: string,
): PutResult {
	const calendar = calendarRow(ctx, calendarId);
	if (!calendar) return { status: "not_found" };
	if (!validItemName(name)) return { status: "invalid", reason: "name" };
	const extracted = extractCalendarObject(ics, calendar.timezone);
	if (!extracted.ok) return { status: "invalid", reason: extracted.reason };
	const stored = stripMethod(ics);
	return writeItem(ctx, "event", calendarId, name, extracted.info.uid, pre, now, newId, (id, modseq, etag, insert) => {
		const info = extracted.info;
		const values = [
			stored,
			etag,
			// The earliest occurrence, so a window before the series' start still finds a moved one.
			info.rangeStartMs,
			info.rangeEndMs,
			info.start.allDay ? 1 : 0,
			info.rrule,
			info.summary.slice(0, 1000),
			info.location.slice(0, 1000),
			info.status,
			info.organizer ? JSON.stringify(info.organizer) : null,
			JSON.stringify(info.attendees.slice(0, 200)),
			modseq,
			now,
		];
		if (insert) {
			ctx.storage.sql.exec(
				`INSERT INTO events (ics, etag, dtstart, dtend, all_day, rrule, summary, location, status, organizer, attendees, modseq, updated_at, id, calendar_id, name, uid, deleted)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
				...values,
				id,
				calendarId,
				name,
				info.uid,
			);
		} else {
			ctx.storage.sql.exec(
				`UPDATE events SET ics = ?, etag = ?, dtstart = ?, dtend = ?, all_day = ?, rrule = ?, summary = ?, location = ?, status = ?,
				        organizer = ?, attendees = ?, modseq = ?, updated_at = ?, uid = ?, deleted = 0
				  WHERE id = ?`,
				...values,
				info.uid,
				id,
			);
		}
	});
}

export function putContact(
	ctx: Ctx,
	bookId: string,
	name: string,
	vcardText: string,
	pre: Preconditions,
	now: number,
	newId: string,
): PutResult {
	if (!bookRow(ctx, bookId)) return { status: "not_found" };
	if (!validItemName(name)) return { status: "invalid", reason: "name" };
	if (vcardText.length > MAX_VCARD_CHARS) return { status: "invalid", reason: "too_large" };
	const card = parseVCard(vcardText);
	if (!card) return { status: "invalid", reason: "not_vcard" };
	const summary = summarizeVCard(card);
	if (!summary.uid || summary.uid.length > 512) return { status: "invalid", reason: "uid" };
	const uid = summary.uid;
	// Stored as the client sent it: a rewrite would reorder or re-escape what
	// the client wrote, and the next sync would see a change nobody made.
	const stored = vcardText.length > 0 ? vcardText : writeVCard(card);
	return writeItem(ctx, "contact", bookId, name, uid, pre, now, newId, (id, modseq, etag, insert) => {
		const values = [
			stored,
			etag,
			summary.fn.slice(0, 500),
			summary.org.slice(0, 500),
			JSON.stringify(summary.emails.slice(0, 50)),
			JSON.stringify(summary.phones.slice(0, 50)),
			summary.isGroup ? 1 : 0,
			modseq,
			now,
		];
		if (insert) {
			ctx.storage.sql.exec(
				`INSERT INTO contacts (vcard, etag, fn, org, emails, phones, is_group, modseq, updated_at, id, book_id, name, uid, deleted)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
				...values,
				id,
				bookId,
				name,
				uid,
			);
		} else {
			ctx.storage.sql.exec(
				`UPDATE contacts SET vcard = ?, etag = ?, fn = ?, org = ?, emails = ?, phones = ?, is_group = ?, modseq = ?, updated_at = ?, uid = ?, deleted = 0
				  WHERE id = ?`,
				...values,
				uid,
				id,
			);
		}
	});
}

function writeItem(
	ctx: Ctx,
	kind: Kind,
	collectionId: string,
	name: string,
	uid: string,
	pre: Preconditions,
	now: number,
	newId: string,
	write: (id: string, modseq: number, etag: string, insert: boolean) => void,
): PutResult {
	const t = TABLE[kind];
	return tx(ctx, (): PutResult => {
		const row = one<ExistingRow>(ctx, `SELECT id, etag, deleted, uid FROM ${t.items} WHERE ${t.key} = ? AND name = ?`, collectionId, name);
		const live = row && row.deleted === 0 ? row : undefined;
		if (!checkPreconditions(live, pre)) return { status: "precondition_failed" };
		if (live && live.uid !== uid) return { status: "uid_conflict", existingName: name };
		const clash = one<{ name: string }>(
			ctx,
			`SELECT name FROM ${t.items} WHERE ${t.key} = ? AND uid = ? AND deleted = 0 AND name <> ?`,
			collectionId,
			uid,
			name,
		);
		if (clash) return { status: "uid_conflict", existingName: clash.name };
		if (!live) {
			const count = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM ${t.items} WHERE ${t.key} = ? AND deleted = 0`, collectionId)?.n ?? 0;
			if (count >= MAX_ITEMS_PER_COLLECTION) return { status: "limit" };
		}
		const modseq = bumpModseq(ctx, kind, collectionId, now);
		// A tombstone under the same name is brought back to life under its own
		// id, so the name keeps one row.
		const id = row?.id ?? newId;
		const etag = etagFor(id, modseq);
		write(id, modseq, etag, !row);
		return { status: live ? "updated" : "created", etag, id, modseq };
	});
}

export type DeleteResult = { status: "deleted"; modseq: number } | { status: "not_found" } | { status: "precondition_failed" };

export function deleteItem(ctx: Ctx, kind: Kind, collectionId: string, name: string, pre: Preconditions, now: number): DeleteResult {
	const t = TABLE[kind];
	return tx(ctx, (): DeleteResult => {
		const row = one<ExistingRow>(ctx, `SELECT id, etag, deleted, uid FROM ${t.items} WHERE ${t.key} = ? AND name = ? AND deleted = 0`, collectionId, name);
		if (!row) return { status: "not_found" };
		if (!checkPreconditions(row, { ifMatch: pre.ifMatch })) return { status: "precondition_failed" };
		const modseq = bumpModseq(ctx, kind, collectionId, now);
		ctx.storage.sql.exec(
			`UPDATE ${t.items} SET deleted = 1, ${t.text} = '', etag = ?, modseq = ?, updated_at = ? WHERE id = ?`,
			etagFor(row.id, modseq),
			modseq,
			now,
			row.id,
		);
		return { status: "deleted", modseq };
	});
}

/** Move an item to another collection of the same kind (WebDAV MOVE). */
export function moveItem(
	ctx: Ctx,
	kind: Kind,
	fromId: string,
	name: string,
	toId: string,
	toName: string,
	overwrite: boolean,
	now: number,
	newId: string,
): PutResult | { status: "exists" } {
	const source = getItem(ctx, kind, fromId, name);
	if (!source) return { status: "not_found" };
	if (fromId === toId && name === toName) return { status: "updated", etag: source.etag, id: source.id, modseq: source.modseq };
	const target = getItem(ctx, kind, toId, toName);
	if (target && !overwrite) return { status: "exists" };
	return tx(ctx, (): PutResult | { status: "exists" } => {
		if (target) deleteItem(ctx, kind, toId, toName, {}, now);
		if (fromId === toId) {
			// A rename within the collection: the source is deleted first, so its
			// UID is free for the new name, and the transaction rolls back both
			// if the write is refused.
			deleteItem(ctx, kind, fromId, name, {}, now);
			const renamed =
				kind === "event"
					? putEvent(ctx, toId, toName, source.text, {}, now, newId)
					: putContact(ctx, toId, toName, source.text, {}, now, newId);
			if (renamed.status !== "created" && renamed.status !== "updated") throw new MoveAbort(renamed);
			return renamed;
		}
		const put =
			kind === "event"
				? putEvent(ctx, toId, toName, source.text, {}, now, newId)
				: putContact(ctx, toId, toName, source.text, {}, now, newId);
		if (put.status !== "created" && put.status !== "updated") throw new MoveAbort(put);
		deleteItem(ctx, kind, fromId, name, {}, now);
		return put;
	});
}

class MoveAbort extends Error {
	constructor(readonly result: PutResult) {
		super("move aborted");
	}
}

/** Run a move, turning a refused write into its result instead of a throw. */
export function moveItemSafe(...args: Parameters<typeof moveItem>): ReturnType<typeof moveItem> {
	try {
		return moveItem(...args);
	} catch (e) {
		if (e instanceof MoveAbort) return e.result;
		throw e;
	}
}

export type ChangesResult =
	| {
			ok: true;
			token: number;
			changed: ItemMeta[];
			truncated: boolean;
			initial: boolean;
			/** For a page of an initial sync: the counter when that sync began, for the next page's token. */
			started?: number;
	  }
	| { ok: false; reason: "invalid_token" | "not_found" };

/**
 * What changed in a collection since `since` (0 = everything there is), at
 * most `limit` items. When truncated, `token` is the modseq of the last item
 * returned, so the next call carries on from there.
 */
export function changesSince(
	ctx: Ctx,
	kind: Kind,
	collectionId: string,
	since: number,
	limit: number,
	now = Date.now(),
	/**
	 * `since` continues an initial sync's pages; the number is the counter
	 * when that sync began (`true` means `since`, the cautious reading).
	 * Tombstones after `since` are reported, so an item sent on an earlier page
	 * and deleted before the next one is not kept by the client.
	 */
	initial: boolean | number = false,
): ChangesResult {
	const t = TABLE[kind];
	ensureDefaults(ctx, now);
	const collection = one<{ modseq: number; token_floor: number }>(ctx, `SELECT modseq, token_floor FROM ${t.collections} WHERE id = ?`, collectionId);
	if (!collection) return { ok: false, reason: "not_found" };
	const continuing = since > 0 && initial !== false;
	const started = since === 0 ? collection.modseq : continuing ? (typeof initial === "number" ? initial : since) : null;
	const fresh = started !== null;
	/**
	 * A token below the floor may have missed a deletion whose tombstone is
	 * gone, so it is refused. For an initial sync the question is when it
	 * began: a deletion from before then concerns an item the client never
	 * received, so only a tombstone purged after the start (floor above it)
	 * makes the client start over.
	 */
	if (since > collection.modseq || (started !== null && started > collection.modseq)) return { ok: false, reason: "invalid_token" };
	if (since > 0 && (continuing ? started! : since) < collection.token_floor) return { ok: false, reason: "invalid_token" };
	const found = rows<{ id: string; name: string; uid: string; etag: string; modseq: number; deleted: number }>(
		ctx,
		`SELECT id, name, uid, etag, modseq, deleted FROM ${t.items}
		  WHERE ${t.key} = ? AND modseq > ? ${since === 0 ? "AND deleted = 0" : ""}
		  ORDER BY modseq LIMIT ?`,
		collectionId,
		since,
		limit + 1,
	);
	const truncated = found.length > limit;
	const page = found.slice(0, limit).map(itemMeta);
	return {
		ok: true,
		token: truncated ? page[page.length - 1]!.modseq : collection.modseq,
		changed: page,
		truncated,
		initial: fresh && truncated,
		...(fresh && truncated ? { started: started! } : {}),
	};
}

/** Remove tombstones older than `TOMBSTONE_DAYS`, raising each collection's token floor. */
export function purgeTombstones(ctx: Ctx, now: number): number {
	const cutoff = now - TOMBSTONE_DAYS * 24 * 60 * 60 * 1000;
	let removed = 0;
	for (const kind of ["event", "contact"] as const) {
		const t = TABLE[kind];
		const affected = rows<{ cid: string; top: number }>(
			ctx,
			`SELECT ${t.key} AS cid, MAX(modseq) AS top FROM ${t.items} WHERE deleted = 1 AND updated_at < ? GROUP BY ${t.key}`,
			cutoff,
		);
		for (const a of affected) {
			ctx.storage.transactionSync(() => {
				ctx.storage.sql.exec(`UPDATE ${t.collections} SET token_floor = MAX(token_floor, ?) WHERE id = ?`, a.top, a.cid);
				const result = ctx.storage.sql.exec(`DELETE FROM ${t.items} WHERE ${t.key} = ? AND deleted = 1 AND modseq <= ?`, a.cid, a.top);
				removed += result.rowsWritten;
			});
		}
	}
	return removed;
}

// ── Events, as the app and the API see them ───────────────────────

export interface EventRow {
	id: string;
	calendar_id: string;
	name: string;
	uid: string;
	ics: string;
	etag: string;
	dtstart: number | null;
	dtend: number | null;
	all_day: number;
	rrule: string | null;
	summary: string;
	location: string;
	status: string | null;
	organizer: string | null;
	attendees: string;
	modseq: number;
	updated_at: number;
}

export interface EventOccurrence extends Occurrence {
	eventId: string;
	calendarId: string;
	recurring: boolean;
}

/** Occurrences of every event in the given calendars (all when empty) overlapping `[from, to)`. */
export function eventsBetween(ctx: Ctx, from: number, to: number, calendarIds: string[], limit: number, now: number): EventOccurrence[] {
	ensureDefaults(ctx, now);
	const calendars = rows<{ id: string; timezone: string }>(ctx, `SELECT id, timezone FROM calendars`);
	const wanted = calendarIds.length ? calendars.filter((c) => calendarIds.includes(c.id)) : calendars;
	const slack = 24 * 60 * 60 * 1000;
	const out: EventOccurrence[] = [];
	for (const cal of wanted) {
		const candidates = rows<EventRow>(
			ctx,
			`SELECT * FROM events WHERE calendar_id = ? AND deleted = 0 AND dtstart < ? AND (dtend IS NULL OR dtend > ?) ORDER BY dtstart LIMIT 5000`,
			cal.id,
			to + slack,
			from - slack,
		);
		for (const e of candidates) {
			for (const occ of occurrencesBetween(e.ics, from, to, cal.timezone, limit)) {
				out.push({ ...occ, eventId: e.id, calendarId: cal.id, recurring: !!e.rrule });
			}
		}
	}
	return out.sort((a, b) => a.start - b.start).slice(0, limit);
}

/**
 * Events in a calendar whose occurrences overlap `[from, to)` (either bound
 * may be null), for CalDAV calendar-query. All-day dates have no zone, so they
 * match with a day's slack, which errs towards sending one event too many.
 */
export function queryEvents(ctx: Ctx, calendarId: string, from: number | null, to: number | null, uid: string | null): ItemMeta[] {
	const calendar = calendarRow(ctx, calendarId);
	if (!calendar) return [];
	const where = ["calendar_id = ?", "deleted = 0"];
	const bind: unknown[] = [calendarId];
	const slack = 24 * 60 * 60 * 1000;
	if (to !== null) {
		where.push("dtstart < ?");
		bind.push(to + slack);
	}
	if (from !== null) {
		where.push("(dtend IS NULL OR dtend > ?)");
		bind.push(from - slack);
	}
	if (uid !== null) {
		where.push("uid = ?");
		bind.push(uid);
	}
	const found = rows<EventRow & { deleted: number }>(ctx, `SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY dtstart`, ...bind);
	const out: ItemMeta[] = [];
	for (const r of found) {
		// The SQL window is a day wide for all-day dates; each object is then
		// checked exactly (occurrencesBetween keeps the slack for all-day only).
		if (from !== null || to !== null) {
			const hit = occurrencesBetween(r.ics, from ?? SAFE_MIN_MS, to ?? SAFE_MAX_MS, calendar.timezone, 1);
			if (hit.length === 0) continue;
		}
		out.push(itemMeta(r));
	}
	return out;
}

export function eventById(ctx: Ctx, id: string): EventRow | null {
	return one<EventRow>(ctx, `SELECT * FROM events WHERE id = ? AND deleted = 0`, id) ?? null;
}

/** Live events with this UID, in any calendar. Used to match RSVPs to invitations. */
export function eventsByUid(ctx: Ctx, uid: string): EventRow[] {
	return rows<EventRow>(ctx, `SELECT * FROM events WHERE uid = ? AND deleted = 0 LIMIT 10`, uid);
}

export interface ContactRow {
	id: string;
	book_id: string;
	name: string;
	uid: string;
	vcard: string;
	etag: string;
	fn: string;
	org: string;
	emails: string;
	phones: string;
	is_group: number;
	modseq: number;
	updated_at: number;
}

export function contactById(ctx: Ctx, id: string): ContactRow | null {
	return one<ContactRow>(ctx, `SELECT * FROM contacts WHERE id = ? AND deleted = 0`, id) ?? null;
}

/** Escape `%`, `_` and `\` for a LIKE pattern with `ESCAPE '\'`. */
function likePattern(text: string): string {
	return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Contacts whose name, organisation or an address contains `query`. */
export function searchContacts(ctx: Ctx, query: string, bookIds: string[], limit: number, offset: number, now: number): { contacts: ContactRow[]; total: number } {
	ensureDefaults(ctx, now);
	const q = query.trim().toLowerCase().slice(0, 200);
	const where: string[] = ["deleted = 0"];
	const bind: unknown[] = [];
	if (bookIds.length) {
		where.push(`book_id IN (${bookIds.map(() => "?").join(",")})`);
		bind.push(...bookIds);
	}
	if (q) {
		// Addresses and phones are JSON lists; match their values, not the keys.
		where.push(`(lower(fn) LIKE ? ESCAPE '\\' OR lower(org) LIKE ? ESCAPE '\\'
			OR EXISTS (SELECT 1 FROM json_each(contacts.emails) e WHERE lower(json_extract(e.value, '$.value')) LIKE ? ESCAPE '\\')
			OR EXISTS (SELECT 1 FROM json_each(contacts.phones) p WHERE lower(json_extract(p.value, '$.value')) LIKE ? ESCAPE '\\'))`);
		const p = likePattern(q);
		bind.push(p, p, p, p);
	}
	const total = one<{ n: number }>(ctx, `SELECT COUNT(*) AS n FROM contacts WHERE ${where.join(" AND ")}`, ...bind)?.n ?? 0;
	const contacts = rows<ContactRow>(
		ctx,
		`SELECT * FROM contacts WHERE ${where.join(" AND ")} ORDER BY fn COLLATE NOCASE, id LIMIT ? OFFSET ?`,
		...bind,
		limit,
		offset,
	);
	return { contacts, total };
}

/** Live contacts with any of these addresses, for "is this sender a contact". */
export function contactsWithEmail(ctx: Ctx, email: string): ContactRow[] {
	const e = email.trim().toLowerCase();
	if (!e.includes("@")) return [];
	return rows<ContactRow>(ctx, `SELECT * FROM contacts WHERE deleted = 0 AND emails LIKE ? ESCAPE '\\' LIMIT 20`, likePattern(`"${e}"`));
}

export type { CalendarObjectInfo };
