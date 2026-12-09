/**
 * IMAP state for one mailbox: what an IMAP bridge needs that the app's own
 * model does not have. See `docs/imap.md`.
 *
 * IMAP names a message by a UID: a number, unique within one folder, that
 * only ever goes up. A client caches messages by (folder, UIDVALIDITY, UID)
 * forever. The app names a message by a UUID and lets it move between
 * folders. So:
 *
 * - `imap_folders` holds each folder's UIDVALIDITY, its next UID and its
 *   highest MODSEQ.
 * - `imap_uids` maps (folder, uid) to the email that has it there, with the
 *   MODSEQ of its last change and the IMAP flags the app has no column for
 *   (`\Answered`, `\Deleted`, keywords). `\Seen` is `emails.read`, `\Flagged`
 *   is `emails.starred`.
 * - `imap_expunged` remembers the UIDs that left a folder, with the MODSEQ
 *   they left at, so "what changed since" can name them.
 *
 * Triggers on `emails` keep all three current, the way migration 19 keeps the
 * change counter: no code path that writes mail can forget them. A message
 * that arrives gets the next UID in its folder; one that moves gets a new UID
 * in the new folder and its old UID is expunged; a read or starred change
 * bumps its MODSEQ; a delete expunges it. An IMAP message never changes, so
 * one whose content is edited in place (a draft saved again in the web app)
 * gets a new UID in the same folder too, and the old one is expunged.
 *
 * `imap_uids.size` caches the size of a message that has no stored original
 * and is rebuilt for IMAP; it is cleared when the content changes.
 *
 * MODSEQ is one counter per mailbox (`imap_state`), so every change is
 * ordered against every other. A folder's HIGHESTMODSEQ is the largest MODSEQ
 * any change in it had.
 *
 * The bridge is optional and off by default. The tables exist in every
 * mailbox but stay empty, and the triggers don't exist, until the mailbox's
 * first IMAP request (see "On and off" below). While IMAP is off, mail writes
 * touch nothing here. The one exception is `imap_keywords`: a mailbox that
 * used IMAP keeps one row per message a mail app marked \Answered or with a
 * keyword, so they come back if IMAP is turned on again.
 */

import { Folders } from "../../shared/folders";

type Sql = DurableObjectState["storage"]["sql"];

function rows<T>(sql: Sql, query: string, ...bindings: unknown[]): T[] {
	return sql.exec(query, ...(bindings as never[])).toArray() as unknown as T[];
}

/**
 * Folders that are only machinery (a send waiting for its time, a message
 * waiting for its snooze to end, a first-time sender waiting for a Yes) are
 * not shown over IMAP. Their mail still gets UIDs, so it appears with a UID
 * that stays valid when it returns.
 */
export const IMAP_HIDDEN_FOLDERS: readonly string[] = [Folders.SCHEDULED, Folders.SNOOZED, Folders.SCREENER];

/**
 * The migration. `imap_state.modseq` starts at 1, so 0 can mean "never".
 * UIDVALIDITY is the folder's creation time in seconds: different for a folder
 * that is deleted and made again under the same id, which is what it is for.
 *
 * Existing mail is numbered in date order, oldest first, so a client's first
 * sync shows the same order it will see for new mail.
 */
export const IMAP_TABLES_SQL = `
    CREATE TABLE IF NOT EXISTS imap_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        modseq INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO imap_state (id, modseq) VALUES (1, 1);

    CREATE TABLE IF NOT EXISTS imap_folders (
        folder_id TEXT PRIMARY KEY,
        uidvalidity INTEGER NOT NULL,
        uidnext INTEGER NOT NULL DEFAULT 1,
        highestmodseq INTEGER NOT NULL DEFAULT 1,
        -- Expunges at or below this MODSEQ were pruned: a client that last
        -- synced before it lists the folder again.
        expunged_floor INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS imap_uids (
        folder_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        email_id TEXT NOT NULL,
        modseq INTEGER NOT NULL,
        flags TEXT NOT NULL DEFAULT '',
        size INTEGER,
        PRIMARY KEY (folder_id, uid)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_imap_uids_email ON imap_uids(email_id);
    CREATE INDEX IF NOT EXISTS idx_imap_uids_modseq ON imap_uids(folder_id, modseq);

    CREATE TABLE IF NOT EXISTS imap_expunged (
        folder_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        modseq INTEGER NOT NULL,
        PRIMARY KEY (folder_id, uid)
    );
    CREATE INDEX IF NOT EXISTS idx_imap_expunged_modseq ON imap_expunged(folder_id, modseq);

    -- \Answered and keywords a mail app set, kept while IMAP state is off so
    -- turning it on again gives them back. Only messages that have some.
    CREATE TABLE IF NOT EXISTS imap_keywords (
        email_id TEXT PRIMARY KEY,
        flags TEXT NOT NULL
    );
`;

/** The trigger names, for dropping them while IMAP is off. */
export const IMAP_TRIGGERS = [
	"imap_folder_insert",
	"imap_folder_delete",
	"imap_email_insert",
	"imap_email_move",
	"imap_email_edit",
	"imap_email_flags",
	"imap_email_delete",
] as const;

/**
 * The triggers that keep the IMAP state current. They exist only while this
 * mailbox uses IMAP (see {@link activateImap}): with IMAP off, mail writes
 * touch nothing here, so they cost nothing.
 */
export const IMAP_TRIGGERS_SQL = `
    CREATE TRIGGER IF NOT EXISTS imap_folder_insert AFTER INSERT ON folders BEGIN
        -- A folder made again under an old id gets a new UIDVALIDITY. Any UIDs
        -- still held under that id (mail that pointed at a folder row that was
        -- missing) keep theirs, so the next UID starts above them.
        INSERT OR REPLACE INTO imap_folders (folder_id, uidvalidity, uidnext, highestmodseq)
            VALUES (NEW.id, MAX(CAST(strftime('%s', 'now') AS INTEGER),
                COALESCE((SELECT uidvalidity + 1 FROM imap_folders WHERE folder_id = NEW.id), 0)),
                COALESCE((SELECT MAX(uid) FROM imap_uids WHERE folder_id = NEW.id), 0) + 1,
                (SELECT modseq FROM imap_state WHERE id = 1));
    END;

    CREATE TRIGGER IF NOT EXISTS imap_folder_delete AFTER DELETE ON folders BEGIN
        DELETE FROM imap_uids WHERE folder_id = OLD.id;
        DELETE FROM imap_expunged WHERE folder_id = OLD.id;
    END;

    CREATE TRIGGER IF NOT EXISTS imap_email_insert AFTER INSERT ON emails BEGIN
        UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1;
        INSERT OR IGNORE INTO imap_folders (folder_id, uidvalidity)
            VALUES (NEW.folder_id, CAST(strftime('%s', 'now') AS INTEGER));
        INSERT INTO imap_uids (folder_id, uid, email_id, modseq)
            VALUES (NEW.folder_id,
                (SELECT uidnext FROM imap_folders WHERE folder_id = NEW.folder_id),
                NEW.id,
                (SELECT modseq FROM imap_state WHERE id = 1));
        UPDATE imap_folders
           SET uidnext = uidnext + 1, highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = NEW.folder_id;
    END;

    CREATE TRIGGER IF NOT EXISTS imap_email_move AFTER UPDATE OF folder_id ON emails
    WHEN NEW.folder_id IS NOT OLD.folder_id BEGIN
        UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1;
        INSERT OR REPLACE INTO imap_expunged (folder_id, uid, modseq)
            SELECT folder_id, uid, (SELECT modseq FROM imap_state WHERE id = 1)
              FROM imap_uids WHERE email_id = OLD.id;
        UPDATE imap_folders SET highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = OLD.folder_id;
        INSERT OR IGNORE INTO imap_folders (folder_id, uidvalidity)
            VALUES (NEW.folder_id, CAST(strftime('%s', 'now') AS INTEGER));
        -- The row moves with the message, so \Answered and keywords go with it.
        -- \Deleted does not: it was a mark for expunging from the old folder.
        UPDATE imap_uids
           SET folder_id = NEW.folder_id,
               uid = (SELECT uidnext FROM imap_folders WHERE folder_id = NEW.folder_id),
               modseq = (SELECT modseq FROM imap_state WHERE id = 1),
               flags = TRIM(REPLACE(' ' || flags || ' ', ' \\Deleted ', ' '))
         WHERE email_id = OLD.id;
        -- Only for a message with no UID yet: the UPDATE above matched nothing,
        -- so it gets one here. Otherwise the unique email index ignores it.
        INSERT OR IGNORE INTO imap_uids (folder_id, uid, email_id, modseq)
            VALUES (NEW.folder_id,
                (SELECT uidnext FROM imap_folders WHERE folder_id = NEW.folder_id),
                NEW.id,
                (SELECT modseq FROM imap_state WHERE id = 1));
        UPDATE imap_folders
           SET uidnext = uidnext + 1, highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = NEW.folder_id;
    END;

    CREATE TRIGGER IF NOT EXISTS imap_email_edit
    AFTER UPDATE OF subject, body, recipient, cc, bcc, sender, sender_name, date, message_id, in_reply_to, email_references, raw_headers, raw_size ON emails
    WHEN NEW.folder_id IS OLD.folder_id
     AND (NEW.subject IS NOT OLD.subject OR NEW.body IS NOT OLD.body OR NEW.recipient IS NOT OLD.recipient
          OR NEW.cc IS NOT OLD.cc OR NEW.bcc IS NOT OLD.bcc OR NEW.sender IS NOT OLD.sender
          OR NEW.sender_name IS NOT OLD.sender_name OR NEW.date IS NOT OLD.date OR NEW.message_id IS NOT OLD.message_id
          OR NEW.in_reply_to IS NOT OLD.in_reply_to OR NEW.email_references IS NOT OLD.email_references
          OR NEW.raw_headers IS NOT OLD.raw_headers OR NEW.raw_size IS NOT OLD.raw_size) BEGIN
        UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1;
        INSERT OR REPLACE INTO imap_expunged (folder_id, uid, modseq)
            SELECT folder_id, uid, (SELECT modseq FROM imap_state WHERE id = 1)
              FROM imap_uids WHERE email_id = OLD.id;
        UPDATE imap_uids
           SET uid = (SELECT uidnext FROM imap_folders WHERE folder_id = NEW.folder_id),
               modseq = (SELECT modseq FROM imap_state WHERE id = 1),
               size = NULL
         WHERE email_id = OLD.id;
        UPDATE imap_folders
           SET uidnext = uidnext + 1, highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = NEW.folder_id;
    END;

    CREATE TRIGGER IF NOT EXISTS imap_email_flags AFTER UPDATE OF read, starred ON emails
    WHEN NEW.folder_id IS OLD.folder_id
     AND (NEW.read IS NOT OLD.read OR NEW.starred IS NOT OLD.starred) BEGIN
        UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1;
        UPDATE imap_uids SET modseq = (SELECT modseq FROM imap_state WHERE id = 1) WHERE email_id = NEW.id;
        UPDATE imap_folders SET highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = NEW.folder_id;
    END;

    CREATE TRIGGER IF NOT EXISTS imap_email_delete AFTER DELETE ON emails BEGIN
        UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1;
        INSERT OR REPLACE INTO imap_expunged (folder_id, uid, modseq)
            SELECT folder_id, uid, (SELECT modseq FROM imap_state WHERE id = 1)
              FROM imap_uids WHERE email_id = OLD.id;
        UPDATE imap_folders SET highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1)
         WHERE folder_id = OLD.folder_id;
        DELETE FROM imap_uids WHERE email_id = OLD.id;
    END;
`;

/**
 * Number the mail that existed before the migration, oldest first. Runs in the
 * same migration, after the tables and triggers exist. Kept apart from
 * {@link IMAP_TRIGGERS_SQL} so the trigger text reads on its own.
 */
export const IMAP_BACKFILL_SQL = `
    INSERT INTO imap_folders (folder_id, uidvalidity)
        SELECT DISTINCT folder_id, CAST(strftime('%s', 'now') AS INTEGER) FROM emails
         WHERE folder_id NOT IN (SELECT folder_id FROM imap_folders);

    INSERT INTO imap_uids (folder_id, uid, email_id, modseq)
        SELECT folder_id,
               ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY COALESCE(date, ''), id),
               id,
               1
          FROM emails
         WHERE id NOT IN (SELECT email_id FROM imap_uids);

    UPDATE imap_folders
       SET uidnext = COALESCE((SELECT MAX(uid) FROM imap_uids u WHERE u.folder_id = imap_folders.folder_id), 0) + 1;
`;

// ── On and off ─────────────────────────────────────────────────────
//
// IMAP is optional, and a mailbox that doesn't use it must cost nothing for
// it. So the tables are empty and the triggers don't exist until the first
// IMAP request for this mailbox (`activateImap`). The daily retention pass
// takes them away again (`deactivateImap`) when an administrator has turned
// IMAP off, or when nothing has used IMAP here for {@link IMAP_IDLE_DAYS}.
// A client that comes back after that gets a new UIDVALIDITY and syncs the
// folder again, which is what IMAP clients do when UIDVALIDITY changes.

/**
 * Keep the flags only IMAP stores (\Answered and keywords; \Deleted is a mark
 * for the next expunge and is not kept) before the UID rows go.
 */
export const IMAP_KEEP_KEYWORDS_SQL = `
    INSERT OR REPLACE INTO imap_keywords (email_id, flags)
        SELECT email_id, TRIM(REPLACE(' ' || flags || ' ', ' \\Deleted ', ' ')) FROM imap_uids
         WHERE TRIM(REPLACE(' ' || flags || ' ', ' \\Deleted ', ' ')) <> '';
`;

/** Days without an IMAP request after which a mailbox stops keeping IMAP state. */
export const IMAP_IDLE_DAYS = 30;

/** Durable Object storage keys. */
export const IMAP_LAST_USED_KEY = "imap:lastUsed";
export const IMAP_UIDVALIDITY_FLOOR_KEY = "imap:uidvalidityFloor";

/** Whether this mailbox keeps IMAP state now (its triggers exist). */
export function isImapActive(ctx: DurableObjectState): boolean {
	return rows(ctx.storage.sql, `SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'imap_email_insert'`).length > 0;
}

/**
 * Start keeping IMAP state: number every message (oldest first), then create
 * the triggers that keep it current. One transaction, so a message written at
 * the same time is either numbered by the backfill or by its trigger.
 * `uidvalidityFloor` is the highest UIDVALIDITY this mailbox handed out
 * before; new folders start above it, so a client that synced before a
 * deactivation sees the change and syncs again.
 */
export function activateImap(ctx: DurableObjectState, uidvalidityFloor = 0): boolean {
	if (isImapActive(ctx)) return false;
	const sql = ctx.storage.sql;
	ctx.storage.transactionSync(() => {
		for (const table of ["imap_uids", "imap_expunged", "imap_folders"]) sql.exec(`DELETE FROM ${table}`);
		sql.exec(`INSERT OR REPLACE INTO imap_state (id, modseq) VALUES (1, 1)`);
		const now = Math.floor(Date.now() / 1000);
		const validity = Math.max(now, uidvalidityFloor + 1);
		sql.exec(`INSERT INTO imap_folders (folder_id, uidvalidity) SELECT id, ? FROM folders`, validity);
		sql.exec(
			`INSERT INTO imap_folders (folder_id, uidvalidity)
			   SELECT DISTINCT folder_id, ? FROM emails WHERE folder_id NOT IN (SELECT folder_id FROM imap_folders)`,
			validity,
		);
		sql.exec(
			`INSERT INTO imap_uids (folder_id, uid, email_id, modseq)
			   SELECT folder_id, ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY COALESCE(date, ''), id), id, 1 FROM emails`,
		);
		sql.exec(
			`UPDATE imap_folders
			    SET uidnext = COALESCE((SELECT MAX(uid) FROM imap_uids u WHERE u.folder_id = imap_folders.folder_id), 0) + 1`,
		);
		// The flags a mail app set before IMAP state was last turned off.
		sql.exec(
			`UPDATE imap_uids SET flags = (SELECT k.flags FROM imap_keywords k WHERE k.email_id = imap_uids.email_id)
			  WHERE email_id IN (SELECT email_id FROM imap_keywords)`,
		);
		sql.exec(`DELETE FROM imap_keywords`);
		sql.exec(IMAP_TRIGGERS_SQL);
	});
	return true;
}

/**
 * Stop keeping IMAP state: drop the triggers and empty the tables, so mail
 * writes touch nothing IMAP. The flags only IMAP stores are kept in
 * `imap_keywords` (one short row per message that has some). Returns the
 * highest UIDVALIDITY that was in use, for the next {@link activateImap}.
 */
export function deactivateImap(ctx: DurableObjectState): { wasActive: boolean; uidvalidity: number } {
	const sql = ctx.storage.sql;
	const wasActive = isImapActive(ctx);
	const top = Number(rows<{ v: number | null }>(sql, `SELECT MAX(uidvalidity) AS v FROM imap_folders`)[0]?.v ?? 0);
	ctx.storage.transactionSync(() => {
		for (const name of IMAP_TRIGGERS) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
		sql.exec(IMAP_KEEP_KEYWORDS_SQL);
		for (const table of ["imap_uids", "imap_expunged", "imap_folders"]) sql.exec(`DELETE FROM ${table}`);
	});
	return { wasActive, uidvalidity: top };
}

// ── Reading ────────────────────────────────────────────────────────

export interface ImapFolderInfo {
	id: string;
	name: string;
	/** `\Inbox` is implied by the name; the others are RFC 6154 special-use attributes. */
	specialUse: "\\Sent" | "\\Drafts" | "\\Trash" | "\\Junk" | "\\Archive" | null;
	uidvalidity: number;
	uidnext: number;
	highestmodseq: number;
	messages: number;
	unseen: number;
	deletable: boolean;
}

const SPECIAL_USE: Record<string, ImapFolderInfo["specialUse"]> = {
	[Folders.SENT]: "\\Sent",
	[Folders.DRAFT]: "\\Drafts",
	[Folders.TRASH]: "\\Trash",
	[Folders.SPAM]: "\\Junk",
	[Folders.ARCHIVE]: "\\Archive",
};

/**
 * IMAP names for the built-in folders. `INBOX` is the one name IMAP fixes;
 * the others are what Apple Mail, Outlook and Thunderbird expect to find, so
 * they match them to their own folders without asking.
 */
const BUILT_IN_NAMES: Record<string, string> = {
	[Folders.INBOX]: "INBOX",
	[Folders.SENT]: "Sent",
	[Folders.DRAFT]: "Drafts",
	[Folders.TRASH]: "Trash",
	[Folders.SPAM]: "Junk",
	[Folders.ARCHIVE]: "Archive",
};

/** The IMAP name of a folder row. Custom folders keep their own name, with `/` (the hierarchy separator) replaced. */
export function imapFolderName(row: { id: string; name: string }): string {
	return BUILT_IN_NAMES[row.id] ?? row.name.replace(/\//g, "-");
}

export function listImapFolders(ctx: DurableObjectState): ImapFolderInfo[] {
	const sql = ctx.storage.sql;
	const hidden = IMAP_HIDDEN_FOLDERS.map(() => "?").join(", ");
	const list = rows<{
		id: string;
		name: string;
		is_deletable: number;
		uidvalidity: number | null;
		uidnext: number | null;
		highestmodseq: number | null;
		messages: number;
		unseen: number;
	}>(
		sql,
		`SELECT f.id, f.name, f.is_deletable, s.uidvalidity, s.uidnext, s.highestmodseq,
		        (SELECT COUNT(*) FROM emails e WHERE e.folder_id = f.id) AS messages,
		        (SELECT COUNT(*) FROM emails e WHERE e.folder_id = f.id AND e.read = 0) AS unseen
		   FROM folders f LEFT JOIN imap_folders s ON s.folder_id = f.id
		  WHERE f.id NOT IN (${hidden})
		  ORDER BY CASE f.id WHEN 'inbox' THEN 0 ELSE 1 END, f.name`,
		...IMAP_HIDDEN_FOLDERS,
	);
	return list.map((f) => ({
		id: f.id,
		name: imapFolderName(f),
		specialUse: SPECIAL_USE[f.id] ?? null,
		uidvalidity: Number(f.uidvalidity ?? 1),
		uidnext: Number(f.uidnext ?? 1),
		highestmodseq: Number(f.highestmodseq ?? 1),
		messages: Number(f.messages),
		unseen: Number(f.unseen),
		deletable: f.is_deletable === 1,
	}));
}

/** The folder an IMAP name means, case-insensitive for INBOX as RFC 3501 says. Null when there is none. */
export function folderForImapName(ctx: DurableObjectState, name: string): ImapFolderInfo | null {
	const folders = listImapFolders(ctx);
	if (name.toUpperCase() === "INBOX") return folders.find((f) => f.id === Folders.INBOX) ?? null;
	return folders.find((f) => f.name === name) ?? null;
}

export interface ImapMessage {
	uid: number;
	emailId: string;
	modseq: number;
	flags: string[];
	/** ISO date the message is filed under (INTERNALDATE). */
	date: string | null;
	/** Bytes of the stored original, or null when there is none and the message is rebuilt. */
	rawSize: number | null;
	/** The message's size as served over IMAP, when known: the original's, or the cached rebuild's. */
	size: number | null;
}

/** Flags kept in `imap_uids.flags`. Anything else a client stores is dropped, so the column stays small. */
const STORED_FLAG = /^(\\Answered|\\Deleted|\$?[A-Za-z0-9_.-]{1,40})$/;
const MAX_STORED_FLAGS = 16;

function storedFlags(text: string): string[] {
	return text ? text.split(" ").filter(Boolean) : [];
}

function flagsOf(row: { read: number; starred: number; folder_id: string; flags: string }): string[] {
	const out: string[] = [];
	if (row.read) out.push("\\Seen");
	if (row.starred) out.push("\\Flagged");
	if (row.folder_id === Folders.DRAFT) out.push("\\Draft");
	return out.concat(storedFlags(row.flags));
}

interface MessageRow {
	uid: number;
	email_id: string;
	modseq: number;
	flags: string;
	read: number;
	starred: number;
	folder_id: string;
	date: string | null;
	raw_size: number | null;
	size: number | null;
}

function toMessage(r: MessageRow): ImapMessage {
	return {
		uid: Number(r.uid),
		emailId: r.email_id,
		modseq: Number(r.modseq),
		flags: flagsOf(r),
		date: r.date,
		rawSize: r.raw_size === null ? null : Number(r.raw_size),
		size: r.raw_size !== null ? Number(r.raw_size) : r.size === null ? null : Number(r.size),
	};
}

/**
 * A message with a blocked attachment is served rebuilt without that part
 * (the original carries the executable), so for IMAP it has no original:
 * `raw_size` reads NULL and the size is the rebuild's.
 */
const MESSAGE_SELECT = `SELECT u.uid, u.email_id, u.modseq, u.flags, u.size, e.read, e.starred, e.folder_id, e.date,
		CASE WHEN EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = e.id AND a.blocked = 1) THEN NULL ELSE e.raw_size END AS raw_size
	FROM imap_uids u JOIN emails e ON e.id = u.email_id`;

/** Most messages one listing returns. A client pages by UID. */
export const IMAP_LIST_MAX = 5000;

/**
 * Every message in a folder with a UID of at least `fromUid`, in UID order.
 * `hasMore` says there are more after the last one returned.
 */
export function listImapMessages(
	ctx: DurableObjectState,
	folderId: string,
	fromUid = 1,
	limit = IMAP_LIST_MAX,
): { messages: ImapMessage[]; hasMore: boolean } {
	if (!isImapFolder(ctx, folderId)) return { messages: [], hasMore: false };
	const cap = Math.max(1, Math.min(limit, IMAP_LIST_MAX));
	const list = rows<MessageRow>(
		ctx.storage.sql,
		`${MESSAGE_SELECT} WHERE u.folder_id = ? AND u.uid >= ? ORDER BY u.uid LIMIT ?`,
		folderId,
		fromUid,
		cap + 1,
	);
	return { messages: list.slice(0, cap).map(toMessage), hasMore: list.length > cap };
}

export interface ImapChanges {
	uidvalidity: number;
	highestmodseq: number;
	uidnext: number;
	/** Messages added or changed after `sinceModseq`, in UID order. */
	changed: ImapMessage[];
	/** UIDs that left the folder after `sinceModseq`. */
	expunged: number[];
	/** False when more changes exist than fit; the client lists the folder again. */
	complete: boolean;
}

/** What changed in a folder since `sinceModseq`. Null when the folder does not exist. */
export function imapChangesSince(ctx: DurableObjectState, folderId: string, sinceModseq: number): ImapChanges | null {
	if (!isImapFolder(ctx, folderId)) return null;
	const sql = ctx.storage.sql;
	const state = rows<{ uidvalidity: number; highestmodseq: number; uidnext: number }>(
		sql,
		`SELECT uidvalidity, highestmodseq, uidnext FROM imap_folders WHERE folder_id = ?`,
		folderId,
	)[0];
	if (!state) return null;
	const changed = rows<MessageRow>(
		sql,
		`${MESSAGE_SELECT} WHERE u.folder_id = ? AND u.modseq > ? ORDER BY u.uid LIMIT ?`,
		folderId,
		sinceModseq,
		IMAP_LIST_MAX + 1,
	);
	const expunged = rows<{ uid: number }>(
		sql,
		`SELECT uid FROM imap_expunged WHERE folder_id = ? AND modseq > ? ORDER BY uid LIMIT ?`,
		folderId,
		sinceModseq,
		IMAP_LIST_MAX + 1,
	);
	return {
		uidvalidity: Number(state.uidvalidity),
		highestmodseq: Number(state.highestmodseq),
		uidnext: Number(state.uidnext),
		changed: changed.slice(0, IMAP_LIST_MAX).map(toMessage),
		expunged: expunged.slice(0, IMAP_LIST_MAX).map((r) => Number(r.uid)),
		complete: changed.length <= IMAP_LIST_MAX && expunged.length <= IMAP_LIST_MAX,
	};
}

/** The messages with these UIDs in a folder (unknown ones are left out). */
export function imapMessagesByUid(ctx: DurableObjectState, folderId: string, uids: number[]): ImapMessage[] {
	if (!isImapFolder(ctx, folderId)) return [];
	const wanted = [...new Set(uids.filter((u) => Number.isSafeInteger(u) && u > 0))].slice(0, IMAP_LIST_MAX);
	const out: ImapMessage[] = [];
	for (let i = 0; i < wanted.length; i += 90) {
		const chunk = wanted.slice(i, i + 90);
		out.push(
			...rows<MessageRow>(
				ctx.storage.sql,
				`${MESSAGE_SELECT} WHERE u.folder_id = ? AND u.uid IN (${chunk.map(() => "?").join(", ")})`,
				folderId,
				...chunk,
			).map(toMessage),
		);
	}
	return out.sort((a, b) => a.uid - b.uid);
}

// ── Writing ────────────────────────────────────────────────────────

export interface ImapFlagChange {
	uid: number;
	add?: string[];
	remove?: string[];
	/** Replace every flag (STORE FLAGS). */
	set?: string[];
}

/**
 * Apply flag changes. `\Seen` and `\Flagged` go to `read` and `starred`, so the
 * web app and phones see them; `\Answered`, `\Deleted` and keywords are kept
 * here; `\Draft` and `\Recent` are ignored (a folder decides `\Draft`).
 * Returns the messages as they are afterwards.
 */
export function storeImapFlags(ctx: DurableObjectState, folderId: string, changes: ImapFlagChange[]): ImapMessage[] {
	if (!isImapFolder(ctx, folderId)) return [];
	const sql = ctx.storage.sql;
	const touched: number[] = [];
	ctx.storage.transactionSync(() => {
		for (const change of changes.slice(0, IMAP_LIST_MAX)) {
			const row = rows<MessageRow>(sql, `${MESSAGE_SELECT} WHERE u.folder_id = ? AND u.uid = ?`, folderId, change.uid)[0];
			if (!row) continue;
			const current = new Set(flagsOf(row));
			let next: Set<string>;
			if (change.set) next = new Set(change.set);
			else {
				next = new Set(current);
				for (const f of change.add ?? []) next.add(f);
				for (const f of change.remove ?? []) next.delete(f);
			}
			const read = next.has("\\Seen") ? 1 : 0;
			const starred = next.has("\\Flagged") ? 1 : 0;
			const kept = [...next].filter((f) => f !== "\\Seen" && f !== "\\Flagged" && f !== "\\Draft" && f !== "\\Recent" && STORED_FLAG.test(f));
			const flags = kept.slice(0, MAX_STORED_FLAGS).sort().join(" ");
			if (read !== Number(row.read) || starred !== Number(row.starred)) {
				// The trigger bumps MODSEQ for these.
				sql.exec(`UPDATE emails SET read = ?, starred = ? WHERE id = ?`, read, starred, row.email_id);
			}
			if (flags !== row.flags) {
				sql.exec(`UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1`);
				sql.exec(
					`UPDATE imap_uids SET flags = ?, modseq = (SELECT modseq FROM imap_state WHERE id = 1) WHERE email_id = ?`,
					flags,
					row.email_id,
				);
				sql.exec(
					`UPDATE imap_folders SET highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1) WHERE folder_id = ?`,
					folderId,
				);
			}
			touched.push(change.uid);
		}
	});
	return imapMessagesByUid(ctx, folderId, touched);
}

/** UIDs in a folder marked `\Deleted`, optionally limited to some UIDs (UID EXPUNGE). */
export function deletedImapUids(ctx: DurableObjectState, folderId: string, only?: number[]): { uid: number; emailId: string }[] {
	const list = rows<{ uid: number; email_id: string; flags: string }>(
		ctx.storage.sql,
		`SELECT uid, email_id, flags FROM imap_uids WHERE folder_id = ? AND (' ' || flags || ' ') LIKE '% \\Deleted %' ORDER BY uid`,
		folderId,
	);
	const filter = only ? new Set(only) : null;
	return list.filter((r) => !filter || filter.has(Number(r.uid))).map((r) => ({ uid: Number(r.uid), emailId: r.email_id }));
}

/** The UID a message has now, and its folder. Null when it has none. */
export function imapUidOf(ctx: DurableObjectState, emailId: string): { folderId: string; uid: number } | null {
	const row = rows<{ folder_id: string; uid: number }>(
		ctx.storage.sql,
		`SELECT folder_id, uid FROM imap_uids WHERE email_id = ?`,
		emailId,
	)[0];
	return row ? { folderId: row.folder_id, uid: Number(row.uid) } : null;
}

/** Expunged UIDs kept per folder; see {@link pruneImapExpunged}. */
export const IMAP_EXPUNGED_KEEP = 5000;

/**
 * Keep `imap_expunged` bounded: per folder, only the newest
 * {@link IMAP_EXPUNGED_KEEP} rows. The folder's `expunged_floor` records the
 * newest MODSEQ pruned, and a client that last synced at or before it lists
 * the folder again. Run daily with the retention pass, whether or not IMAP is
 * on, because draft autosaves add a row each.
 */
export function pruneImapExpunged(ctx: DurableObjectState): number {
	const sql = ctx.storage.sql;
	if (!isImapActive(ctx)) return 0;
	let removed = 0;
	const folders = rows<{ folder_id: string }>(
		sql,
		`SELECT folder_id FROM imap_expunged GROUP BY folder_id HAVING COUNT(*) > ?`,
		IMAP_EXPUNGED_KEEP,
	);
	for (const { folder_id } of folders) {
		const cutoff = rows<{ modseq: number }>(
			sql,
			`SELECT modseq FROM imap_expunged WHERE folder_id = ? ORDER BY modseq DESC LIMIT 1 OFFSET ?`,
			folder_id,
			IMAP_EXPUNGED_KEEP,
		)[0];
		if (!cutoff) continue;
		ctx.storage.transactionSync(() => {
			removed += rows(sql, `DELETE FROM imap_expunged WHERE folder_id = ? AND modseq <= ? RETURNING uid`, folder_id, cutoff.modseq).length;
			sql.exec(
				`UPDATE imap_folders SET expunged_floor = MAX(expunged_floor, ?) WHERE folder_id = ?`,
				cutoff.modseq,
				folder_id,
			);
		});
	}
	return removed;
}

/** The newest pruned MODSEQ for a folder: "changes since" anything at or below it is incomplete. */
export function imapExpungedFloor(ctx: DurableObjectState, folderId: string): number {
	return Number(
		rows<{ f: number }>(ctx.storage.sql, `SELECT expunged_floor AS f FROM imap_folders WHERE folder_id = ?`, folderId)[0]?.f ?? 0,
	);
}

// ── Commands ───────────────────────────────────────────────────────

/** What the credential may do, worked out once by the Worker (same rule as ActiveSync). */
export interface ImapCaps {
	/** Change read and flag state, move mail, make and rename folders. */
	organise: boolean;
	/** Move mail to Trash. */
	delete: boolean;
	/** Destroy mail. */
	destroy: boolean;
	/** Save drafts (APPEND into Drafts). */
	draft?: boolean;
	/**
	 * Store mail the app uploads anywhere but Drafts (APPEND, COPY). That is an
	 * import, so it needs what an import needs: the account's own right to
	 * manage the mailbox, not only to file its mail.
	 */
	append?: boolean;
}

export interface ImapMoveDeps {
	mailboxAddress: string | null;
	now: number;
	/** Runs once per message, after every check passed and right before it moves. */
	beforeMove?: (emailId: string, to: string) => void;
}

export interface ImapMoveResult {
	/** Source UID → the UID it has in the destination now. */
	moved: { from: number; to: number }[];
	/** Source UIDs that stayed where they were (not found, not allowed). */
	refused: number[];
	uidvalidity: number;
}

/**
 * MOVE (RFC 6851). Into Trash goes through the bin path, so the web app's
 * Restore knows where it came from, and needs `delete`; anything else needs
 * `organise`. The folder rules every other move follows apply here too: no
 * filing into Drafts, Scheduled or Snoozed, and only the mailbox's own mail
 * into Sent. UIDs that are not in the folder are left out of both lists, as
 * IMAP ignores them.
 */
export function moveImapMessages(
	ctx: DurableObjectState,
	from: string,
	uids: number[],
	to: string,
	caps: ImapCaps,
	deps: ImapMoveDeps,
	trash: { trashOnly: (ctx: DurableObjectState, ids: string[], o: { now: string }) => { trashed: string[] }; TERMINAL: readonly string[] },
	bulkMove: (ctx: DurableObjectState, ids: string[], folderId: string, address: string | null) => number | null,
	canMoveInto: (folderId: string) => boolean,
): ImapMoveResult | null {
	if (!isImapFolder(ctx, from)) return null;
	const target = rows<{ uidvalidity: number }>(ctx.storage.sql, `SELECT uidvalidity FROM imap_folders WHERE folder_id = ?`, to)[0];
	if (!target || IMAP_HIDDEN_FOLDERS.includes(to)) return null;
	const toTrash = to === Folders.TRASH;
	const allowed = (toTrash ? caps.delete : caps.organise) && canMoveInto(to) && from !== to;
	const result: ImapMoveResult = { moved: [], refused: [], uidvalidity: Number(target.uidvalidity) };
	ctx.storage.transactionSync(() => {
		for (const msg of imapMessagesByUid(ctx, from, uids)) {
			if (!allowed) {
				result.refused.push(msg.uid);
				continue;
			}
			deps.beforeMove?.(msg.emailId, to);
			// Success is read from where the message is afterwards, not from a
			// row count: on Durable Objects `rowsWritten` includes the rows the
			// triggers wrote.
			if (toTrash && !trash.TERMINAL.includes(from)) trash.trashOnly(ctx, [msg.emailId], { now: new Date(deps.now).toISOString() });
			else bulkMove(ctx, [msg.emailId], to, deps.mailboxAddress);
			const now = imapUidOf(ctx, msg.emailId);
			if (now && now.folderId === to) result.moved.push({ from: msg.uid, to: now.uid });
			else result.refused.push(msg.uid);
		}
	});
	return result;
}

/**
 * EXPUNGE of the `\Deleted` messages in a folder (all, or only `only` for
 * UID EXPUNGE). The web app's delete rule decides what that means: outside
 * Trash and Spam a message goes to Trash, which needs `delete`; in them it is
 * destroyed, which needs `destroy`. Returns the UIDs that left the folder,
 * the R2 keys of what was destroyed, and how many were refused.
 */
export function expungeImapMessages(
	ctx: DurableObjectState,
	folderId: string,
	only: number[] | undefined,
	caps: ImapCaps,
	deps: { now: number },
	trash: {
		trashOnly: (ctx: DurableObjectState, ids: string[], o: { now: string }) => { trashed: string[] };
		deleteOrTrash: (ctx: DurableObjectState, ids: string[], o: { permanent?: boolean }) => { attachmentKeys: string[] };
		TERMINAL: readonly string[];
	},
): { expunged: number[]; attachmentKeys: string[]; refused: number } {
	if (!isImapFolder(ctx, folderId)) return { expunged: [], attachmentKeys: [], refused: 0 };
	const marked = deletedImapUids(ctx, folderId, only);
	if (marked.length === 0) return { expunged: [], attachmentKeys: [], refused: 0 };
	const terminal = trash.TERMINAL.includes(folderId);
	if (terminal ? !caps.destroy : !caps.delete) return { expunged: [], attachmentKeys: [], refused: marked.length };
	const ids = marked.map((m) => m.emailId);
	const attachmentKeys: string[] = [];
	// The trash helpers take at most 500 ids per call; a plain EXPUNGE has no
	// limit, so it is split, all in one transaction.
	ctx.storage.transactionSync(() => {
		for (let i = 0; i < ids.length; i += 500) {
			const chunk = ids.slice(i, i + 500);
			if (terminal) attachmentKeys.push(...trash.deleteOrTrash(ctx, chunk, { permanent: true }).attachmentKeys);
			else trash.trashOnly(ctx, chunk, { now: new Date(deps.now).toISOString() });
		}
	});
	const gone = new Set(imapMessagesByUid(ctx, folderId, marked.map((m) => m.uid)).map((m) => m.uid));
	const expunged = marked.map((m) => m.uid).filter((u) => !gone.has(u));
	return { expunged, attachmentKeys, refused: marked.length - expunged.length };
}

/** A new folder's id from its name: the same rule the web app's folder route uses (`slugify` in workers/index.ts). */
export function imapFolderSlug(name: string): string {
	return name
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^\w-]+/g, "")
		.replace(/--+/g, "-")
		.replace(/^-+/, "")
		.replace(/-+$/, "");
}

/** Folder names a client may not take: the built-in IMAP names and the hidden folders. */
export function isReservedImapName(name: string): boolean {
	const upper = name.trim().toUpperCase();
	if (upper === "INBOX") return true;
	if (Object.values(BUILT_IN_NAMES).some((n) => n.toUpperCase() === upper)) return true;
	return IMAP_HIDDEN_FOLDERS.some((id) => id.toUpperCase() === upper);
}

/** Remember the size of a rebuilt message, so listings can give it. Only while its UID is unchanged. */
export function noteImapSize(ctx: DurableObjectState, emailId: string, uid: number, size: number): void {
	if (!Number.isSafeInteger(size) || size < 0) return;
	ctx.storage.sql.exec(`UPDATE imap_uids SET size = ? WHERE email_id = ? AND uid = ?`, size, emailId, uid);
}

export interface ImapTextQuery {
	/** Words that must all appear: in the field named, or anywhere when `field` is "text". */
	field: "text" | "body" | "subject" | "from" | "to";
	value: string;
}

/** FTS5 phrase for a value: quoted, inner quotes doubled, so nothing in it is FTS syntax. */
function ftsPhrase(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

const FTS_COLUMN: Record<ImapTextQuery["field"], string | null> = {
	text: null,
	body: "body",
	subject: "subject",
	from: "sender",
	to: "recipient",
};

/** Most hits one text search returns: the newest, as a mail app shows them first. */
export const IMAP_SEARCH_MAX = 20_000;

/**
 * UIDs in a folder whose text matches every query (IMAP SEARCH TEXT, BODY,
 * SUBJECT, FROM, TO). FTS matches whole tokens, which is looser than IMAP's
 * substring rule in one way and stricter in another; every mail app uses
 * search to find words, which this does.
 */
export function searchImapText(ctx: DurableObjectState, folderId: string, queries: ImapTextQuery[]): number[] {
	if (!isImapFolder(ctx, folderId)) return [];
	const terms = queries
		.map((q) => ({ ...q, value: q.value.trim().slice(0, 200) }))
		.filter((q) => q.value.length > 0)
		.slice(0, 8);
	if (terms.length === 0) return listImapMessages(ctx, folderId).messages.map((m) => m.uid);
	const match = terms
		.map((q) => {
			const column = FTS_COLUMN[q.field];
			return column ? `${column} : ${ftsPhrase(q.value)}` : ftsPhrase(q.value);
		})
		.join(" AND ");
	try {
		return rows<{ uid: number }>(
			ctx.storage.sql,
			`SELECT u.uid FROM emails_fts f JOIN emails e ON e.rowid = f.rowid JOIN imap_uids u ON u.email_id = e.id
			  WHERE emails_fts MATCH ? AND u.folder_id = ? ORDER BY u.uid DESC LIMIT ?`,
			match,
			folderId,
			IMAP_SEARCH_MAX,
		)
			.map((r) => Number(r.uid))
			.reverse();
	} catch {
		// A value FTS cannot read: nothing matches, rather than an error.
		return [];
	}
}

/**
 * The address in a raw message's `From:` header, lower-case, or null. Reads
 * only the header block; enough to keep APPEND into Sent to the mailbox's own
 * mail. Folded header lines are joined first.
 */
export function headerFromAddress(raw: Uint8Array): string | null {
	const head = new TextDecoder("utf-8", { fatal: false }).decode(raw.subarray(0, 64 * 1024));
	const end = head.search(/\r?\n\r?\n/);
	const block = (end >= 0 ? head.slice(0, end) : head).replace(/\r?\n[ \t]+/g, " ");
	const line = block.split(/\r?\n/).find((l) => /^from\s*:/i.test(l));
	if (!line) return null;
	const value = line.slice(line.indexOf(":") + 1);
	const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
	const bare = /([^\s<>,;"]+@[^\s<>,;"]+)/.exec(value);
	return (angled?.[1] ?? bare?.[1] ?? "").toLowerCase() || null;
}

/** Whether a folder is one IMAP may read or change: it exists and is not machinery. */
export function isImapFolder(ctx: DurableObjectState, folderId: string): boolean {
	if (IMAP_HIDDEN_FOLDERS.includes(folderId)) return false;
	return rows(ctx.storage.sql, `SELECT 1 FROM folders WHERE id = ?`, folderId).length > 0;
}

/**
 * Give a stored message a new UID in its folder and expunge the old one: what
 * IMAP needs when a message's content changes. The triggers do this for the
 * columns of `emails`; `replaceAttachments` calls this for a draft whose
 * attachments changed, because attachments are rows of their own.
 */
export function renumberImapMessage(ctx: DurableObjectState, emailId: string): void {
	const sql = ctx.storage.sql;
	if (!isImapActive(ctx)) return;
	const current = imapUidOf(ctx, emailId);
	if (!current) return;
	ctx.storage.transactionSync(() => {
		sql.exec(`UPDATE imap_state SET modseq = modseq + 1 WHERE id = 1`);
		sql.exec(
			`INSERT OR REPLACE INTO imap_expunged (folder_id, uid, modseq) VALUES (?, ?, (SELECT modseq FROM imap_state WHERE id = 1))`,
			current.folderId,
			current.uid,
		);
		sql.exec(
			`UPDATE imap_uids
			    SET uid = (SELECT uidnext FROM imap_folders WHERE folder_id = ?1),
			        modseq = (SELECT modseq FROM imap_state WHERE id = 1),
			        size = NULL
			  WHERE email_id = ?2`,
			current.folderId,
			emailId,
		);
		sql.exec(
			`UPDATE imap_folders SET uidnext = uidnext + 1, highestmodseq = (SELECT modseq FROM imap_state WHERE id = 1) WHERE folder_id = ?`,
			current.folderId,
		);
	});
}

/**
 * Whether an APPEND may store this message in this folder. Drafts needs
 * `draft`; anywhere else is an import and needs `append`. Into Sent only the
 * mailbox's own mail goes, read from the message's From header. `mailbox` is
 * the address the Worker signed in to, never read from the Durable Object's
 * id, which some runtimes don't give.
 */
export function appendAllowed(folderId: string, caps: ImapCaps, raw: Uint8Array, mailbox: string): boolean {
	if (folderId === Folders.DRAFT) return caps.draft === true;
	if (!(caps.organise && caps.append === true)) return false;
	if (folderId === Folders.SENT) return headerFromAddress(raw) === mailbox.trim().toLowerCase();
	return true;
}

/** The Message-ID in a raw message's header, without angle brackets, or null. */
export function headerMessageId(raw: Uint8Array): string | null {
	const head = new TextDecoder("utf-8", { fatal: false }).decode(raw.subarray(0, 64 * 1024));
	const end = head.search(/\r?\n\r?\n/);
	const block = (end >= 0 ? head.slice(0, end) : head).replace(/\r?\n[ \t]+/g, " ");
	const line = block.split(/\r?\n/).find((l) => /^message-id\s*:/i.test(l));
	const m = line ? /<([^<>\s]+)>/.exec(line) : null;
	return m ? m[1]!.toLowerCase() : null;
}

/** The UID of a message with this Message-ID already in this folder, for a COPY retried after a partial failure. */
export function copyAlreadyIn(ctx: DurableObjectState, folderId: string, messageId: string): number | null {
	const row = rows<{ uid: number }>(
		ctx.storage.sql,
		`SELECT u.uid FROM emails e JOIN imap_uids u ON u.email_id = e.id WHERE lower(e.message_id) = ? AND e.folder_id = ? LIMIT 1`,
		messageId,
		folderId,
	)[0];
	return row ? Number(row.uid) : null;
}

/**
 * While IMAP state is off nothing removes a deleted message's kept flags, so
 * the daily pass does. Cheap when there are none, which is every mailbox that
 * never used IMAP.
 */
export function pruneImapKeywords(ctx: DurableObjectState): number {
	const sql = ctx.storage.sql;
	if (rows(sql, `SELECT 1 FROM imap_keywords LIMIT 1`).length === 0) return 0;
	return rows(sql, `DELETE FROM imap_keywords WHERE email_id NOT IN (SELECT id FROM emails) RETURNING email_id`).length;
}
