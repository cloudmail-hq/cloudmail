import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mailboxSqlite as plainMailbox } from "./helpers/mailbox-sqlite";
import { activateImap } from "../workers/durableObject/imap";

/** A mailbox that uses IMAP: its state is on, as after its first IMAP request. */
function mailboxSqlite() {
	const box = plainMailbox();
	activateImap(box.ctx);
	return box;
}
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations";
import {
	deletedImapUids,
	folderForImapName,
	imapChangesSince,
	imapMessagesByUid,
	imapUidOf,
	listImapFolders,
	listImapMessages,
	storeImapFlags,
} from "../workers/durableObject/imap";

function folder(box: ReturnType<typeof mailboxSqlite>, id: string) {
	return listImapFolders(box.ctx).find((f) => f.id === id)!;
}

describe("IMAP state", () => {
	it("gives new mail ascending UIDs per folder", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		box.insert({ id: "b" });
		box.insert({ id: "c", folder: "archive" });
		expect(listImapMessages(box.ctx, "inbox").messages.map((m) => [m.uid, m.emailId])).toEqual([
			[1, "a"],
			[2, "b"],
		]);
		expect(listImapMessages(box.ctx, "archive").messages.map((m) => m.uid)).toEqual([1]);
		expect(folder(box, "inbox").uidnext).toBe(3);
	});

	it("names folders the way mail apps expect and hides the mechanism ones", () => {
		const box = mailboxSqlite();
		const names = listImapFolders(box.ctx).map((f) => [f.name, f.specialUse]);
		expect(names).toContainEqual(["INBOX", null]);
		expect(names).toContainEqual(["Sent", "\\Sent"]);
		expect(names).toContainEqual(["Drafts", "\\Drafts"]);
		expect(names).toContainEqual(["Trash", "\\Trash"]);
		expect(names).toContainEqual(["Junk", "\\Junk"]);
		expect(names).toContainEqual(["Archive", "\\Archive"]);
		const ids = listImapFolders(box.ctx).map((f) => f.id);
		expect(ids).not.toContain("scheduled");
		expect(ids).not.toContain("snoozed");
		expect(ids[0]).toBe("inbox");
		expect(folderForImapName(box.ctx, "inbox")?.id).toBe("inbox");
	});

	it("gives a moved message a new UID and expunges the old one", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		box.insert({ id: "b" });
		const before = folder(box, "inbox").highestmodseq;
		box.db.prepare(`UPDATE emails SET folder_id = 'archive' WHERE id = 'a'`).run();
		expect(listImapMessages(box.ctx, "inbox").messages.map((m) => m.emailId)).toEqual(["b"]);
		expect(imapUidOf(box.ctx, "a")).toEqual({ folderId: "archive", uid: 1 });
		const changes = imapChangesSince(box.ctx, "inbox", before)!;
		expect(changes.expunged).toEqual([1]);
		expect(changes.changed).toEqual([]);
		// Moving back gets a fresh UID: the old one is never reused.
		box.db.prepare(`UPDATE emails SET folder_id = 'inbox' WHERE id = 'a'`).run();
		expect(imapUidOf(box.ctx, "a")).toEqual({ folderId: "inbox", uid: 3 });
	});

	it("bumps MODSEQ on a read or starred change and reports it", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		box.insert({ id: "b" });
		const before = folder(box, "inbox").highestmodseq;
		box.db.prepare(`UPDATE emails SET read = 1 WHERE id = 'b'`).run();
		const changes = imapChangesSince(box.ctx, "inbox", before)!;
		expect(changes.changed.map((m) => [m.uid, m.flags])).toEqual([[2, ["\\Seen"]]]);
		expect(changes.highestmodseq).toBeGreaterThan(before);
		// An update that changes nothing IMAP sees does not count.
		const after = folder(box, "inbox").highestmodseq;
		box.db.prepare(`UPDATE emails SET snippet = 'x' WHERE id = 'a'`).run();
		expect(folder(box, "inbox").highestmodseq).toBe(after);
	});

	it("expunges a deleted message", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a", folder: "trash" });
		const before = folder(box, "trash").highestmodseq;
		box.db.prepare(`DELETE FROM emails WHERE id = 'a'`).run();
		expect(imapChangesSince(box.ctx, "trash", before)!.expunged).toEqual([1]);
		expect(imapUidOf(box.ctx, "a")).toBeNull();
	});

	it("stores \\Seen and \\Flagged on the message and the rest beside it", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		const [m] = storeImapFlags(box.ctx, "inbox", [{ uid: 1, add: ["\\Seen", "\\Flagged", "\\Answered", "$Work", "\\Recent", "bad flag"] }]);
		expect(m!.flags.sort()).toEqual(["$Work", "\\Answered", "\\Flagged", "\\Seen"]);
		const row = box.db.prepare(`SELECT read, starred FROM emails WHERE id = 'a'`).get() as { read: number; starred: number };
		expect(row).toEqual({ read: 1, starred: 1 });
		const [n] = storeImapFlags(box.ctx, "inbox", [{ uid: 1, set: ["\\Deleted"] }]);
		expect(n!.flags).toEqual(["\\Deleted"]);
		expect(deletedImapUids(box.ctx, "inbox")).toEqual([{ uid: 1, emailId: "a" }]);
		expect(deletedImapUids(box.ctx, "inbox", [2])).toEqual([]);
	});

	it("keeps keywords on a move but drops \\Deleted", () => {
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		storeImapFlags(box.ctx, "inbox", [{ uid: 1, add: ["\\Answered", "\\Deleted"] }]);
		box.db.prepare(`UPDATE emails SET folder_id = 'trash' WHERE id = 'a'`).run();
		const [m] = imapMessagesByUid(box.ctx, "trash", [1]);
		expect(m!.flags).toEqual(["\\Answered"]);
	});

	it("marks drafts \\Draft", () => {
		const box = mailboxSqlite();
		box.insert({ id: "d", folder: "draft" });
		expect(listImapMessages(box.ctx, "draft").messages[0]!.flags).toContain("\\Draft");
	});

	it("gives a new custom folder its own UIDVALIDITY and a recreated one a different one", () => {
		const box = mailboxSqlite();
		box.db.prepare(`INSERT INTO folders (id, name, is_deletable) VALUES ('f1', 'Projects', 1)`).run();
		const first = folder(box, "f1");
		expect(first.uidnext).toBe(1);
		expect(first.name).toBe("Projects");
		box.db.prepare(`DELETE FROM folders WHERE id = 'f1'`).run();
		box.db.prepare(`INSERT INTO folders (id, name, is_deletable) VALUES ('f1', 'Projects', 1)`).run();
		expect(folder(box, "f1").uidvalidity).toBeGreaterThan(first.uidvalidity);
	});

	it("pages a long folder", () => {
		const box = mailboxSqlite();
		for (let i = 0; i < 5; i++) box.insert({});
		const page = listImapMessages(box.ctx, "inbox", 1, 2);
		expect(page.messages.map((m) => m.uid)).toEqual([1, 2]);
		expect(page.hasMore).toBe(true);
		expect(listImapMessages(box.ctx, "inbox", 5, 2).hasMore).toBe(false);
	});

	it("numbers existing mail oldest first when IMAP is turned on", () => {
		const box = plainMailbox();
		box.db.prepare(`INSERT INTO emails (id, folder_id, date) VALUES ('new', 'inbox', '2026-10-02T00:00:00Z')`).run();
		box.db.prepare(`INSERT INTO emails (id, folder_id, date) VALUES ('old', 'inbox', '2026-10-01T00:00:00Z')`).run();
		box.db.prepare(`INSERT INTO emails (id, folder_id, date) VALUES ('arch', 'archive', '2026-10-03T00:00:00Z')`).run();
		activateImap(box.ctx);
		const uids = box.db.prepare(`SELECT email_id, folder_id, uid FROM imap_uids ORDER BY folder_id, uid`).all();
		expect(uids).toEqual([
			{ email_id: "arch", folder_id: "archive", uid: 1 },
			{ email_id: "old", folder_id: "inbox", uid: 1 },
			{ email_id: "new", folder_id: "inbox", uid: 2 },
		]);
		box.db.prepare(`INSERT INTO emails (id, folder_id) VALUES ('later', 'inbox')`).run();
		expect((box.db.prepare(`SELECT uid FROM imap_uids WHERE email_id = 'later'`).get() as { uid: number }).uid).toBe(3);
	});

});

describe("IMAP state for edited and sized messages", () => {
	it("gives a draft edited in place a new UID", () => {
		const box = mailboxSqlite();
		box.insert({ id: "d", folder: "draft" });
		const before = listImapFolders(box.ctx).find((f) => f.id === "draft")!.highestmodseq;
		box.db.prepare(`UPDATE emails SET body = '<p>new</p>' WHERE id = 'd'`).run();
		expect(imapUidOf(box.ctx, "d")).toEqual({ folderId: "draft", uid: 2 });
		const changes = imapChangesSince(box.ctx, "draft", before)!;
		expect(changes.expunged).toEqual([1]);
		expect(changes.changed.map((m) => m.uid)).toEqual([2]);
	});

	it("caches a rebuilt message's size until it changes", async () => {
		const { noteImapSize } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		expect(listImapMessages(box.ctx, "inbox").messages[0]!.size).toBeNull();
		noteImapSize(box.ctx, "a", 1, 1234);
		expect(listImapMessages(box.ctx, "inbox").messages[0]!.size).toBe(1234);
		noteImapSize(box.ctx, "a", 9, 1);
		expect(listImapMessages(box.ctx, "inbox").messages[0]!.size).toBe(1234);
		box.db.prepare(`UPDATE emails SET raw_size = 99 WHERE id = 'a'`).run();
		expect(listImapMessages(box.ctx, "inbox").messages[0]!.size).toBe(99);
	});
});

describe("IMAP text search", () => {
	it("finds words in the folder and nowhere else", async () => {
		const { searchImapText } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "a", subject: "Invoice for March", body: "<p>Please pay</p>" });
		box.insert({ id: "b", subject: "Lunch", body: "<p>Pizza on Friday</p>", sender: "bob@example.com" });
		box.insert({ id: "c", folder: "archive", subject: "Invoice old" });
		expect(searchImapText(box.ctx, "inbox", [{ field: "subject", value: "invoice" }])).toEqual([1]);
		expect(searchImapText(box.ctx, "inbox", [{ field: "text", value: "pizza" }])).toEqual([2]);
		expect(searchImapText(box.ctx, "inbox", [{ field: "from", value: "bob" }])).toEqual([2]);
		expect(searchImapText(box.ctx, "inbox", [{ field: "text", value: 'odd " AND NOT ( syntax' }])).toEqual([]);
	});
});

describe("IMAP state, review fixes", () => {
	it("keeps UIDs unique when a folder is made under an id mail already used", () => {
		const box = mailboxSqlite();
		// Mail whose folder row is missing, numbered like the backfill would.
		box.db.exec("PRAGMA foreign_keys = OFF");
		box.db.prepare(`INSERT INTO emails (id, folder_id, date) VALUES ('o1', 'ghost', '2026-01-01')`).run();
		box.db.prepare(`INSERT INTO folders (id, name, is_deletable) VALUES ('ghost', 'Ghost', 1)`).run();
		box.db.prepare(`INSERT INTO emails (id, folder_id) VALUES ('n1', 'ghost')`).run();
		const uids = box.db.prepare(`SELECT email_id, uid FROM imap_uids WHERE folder_id = 'ghost' ORDER BY uid`).all();
		expect(uids).toEqual([
			{ email_id: "o1", uid: 1 },
			{ email_id: "n1", uid: 2 },
		]);
	});

	it("gives a message a new UID when its Message-ID changes or it is renumbered for new attachments", async () => {
		const { renumberImapMessage } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "s", folder: "sent" });
		box.db.prepare(`UPDATE emails SET message_id = 'provider@x' WHERE id = 's'`).run();
		expect(imapUidOf(box.ctx, "s")).toEqual({ folderId: "sent", uid: 2 });
		const before = listImapFolders(box.ctx).find((f) => f.id === "sent")!.highestmodseq;
		renumberImapMessage(box.ctx, "s");
		expect(imapUidOf(box.ctx, "s")).toEqual({ folderId: "sent", uid: 3 });
		expect(imapChangesSince(box.ctx, "sent", before)!.expunged).toEqual([2]);
	});

	it("does not renumber a message for the attachments it arrives with", () => {
		const box = mailboxSqlite();
		box.db.prepare(`INSERT INTO emails (id, folder_id) VALUES ('n', 'inbox')`).run();
		box.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a', 'n', 'x', 'text/plain', 1)`).run();
		expect(imapUidOf(box.ctx, "n")).toEqual({ folderId: "inbox", uid: 1 });
	});

	it("prunes old expunges and marks the folder so old clients resync", async () => {
		const { pruneImapExpunged, imapExpungedFloor, IMAP_EXPUNGED_KEEP } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "d", folder: "draft" });
		for (let i = 0; i < IMAP_EXPUNGED_KEEP + 10; i++) box.db.prepare(`UPDATE emails SET body = ? WHERE id = 'd'`).run(`v${i}`);
		expect(pruneImapExpunged(box.ctx)).toBe(10);
		const count = (box.db.prepare(`SELECT COUNT(*) AS n FROM imap_expunged WHERE folder_id = 'draft'`).get() as { n: number }).n;
		expect(count).toBe(IMAP_EXPUNGED_KEEP);
		expect(imapExpungedFloor(box.ctx, "draft")).toBeGreaterThan(0);
		expect(pruneImapExpunged(box.ctx)).toBe(0);
	});

	it("reads the From address of a raw message", async () => {
		const { headerFromAddress } = await import("../workers/durableObject/imap");
		const enc = (t: string) => new TextEncoder().encode(t);
		expect(headerFromAddress(enc('From: "Sup, Port" <Support@Example.com>\r\nTo: x@y\r\n\r\nFrom: evil@x\r\n'))).toBe("support@example.com");
		expect(headerFromAddress(enc("Subject: x\r\nFrom:\r\n a@b.example\r\n\r\n"))).toBe("a@b.example");
		expect(headerFromAddress(enc("Subject: none\r\n\r\nFrom: a@b\r\n"))).toBeNull();
	});
});

describe("IMAP state, second review", () => {
	it("gives a moved message a UID even if it had none", () => {
		const box = mailboxSqlite();
		box.insert({ id: "x" });
		box.db.prepare(`DELETE FROM imap_uids WHERE email_id = 'x'`).run();
		box.db.prepare(`UPDATE emails SET folder_id = 'archive' WHERE id = 'x'`).run();
		expect(imapUidOf(box.ctx, "x")).toEqual({ folderId: "archive", uid: 1 });
	});

	it("serves a message with a blocked attachment without its original size", () => {
		const box = mailboxSqlite();
		box.insert({ id: "b" });
		box.db.prepare(`UPDATE emails SET raw_size = 500 WHERE id = 'b'`).run();
		box.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size, blocked) VALUES ('a', 'b', 'x.exe', 'application/octet-stream', 1, 1)`).run();
		const [m] = listImapMessages(box.ctx, "inbox").messages;
		expect(m!.rawSize).toBeNull();
		expect(m!.size).toBeNull();
	});

	it("allows APPEND by the rule the Durable Object uses", async () => {
		const { appendAllowed } = await import("../workers/durableObject/imap");
		const enc = (from: string) => new TextEncoder().encode(`From: ${from}\r\n\r\nx`);
		const full = { organise: true, delete: true, destroy: true, draft: true, append: true };
		expect(appendAllowed("sent", full, enc("Support@Example.com"), "support@example.com")).toBe(true);
		expect(appendAllowed("sent", full, enc("ceo@other.example"), "support@example.com")).toBe(false);
		expect(appendAllowed("archive", { ...full, append: false }, enc("a@b.example"), "support@example.com")).toBe(false);
		expect(appendAllowed("draft", { ...full, append: false }, enc("a@b.example"), "support@example.com")).toBe(true);
		expect(appendAllowed("draft", { ...full, draft: false }, enc("a@b.example"), "support@example.com")).toBe(false);
	});
});


describe("IMAP state costs nothing while off", () => {
	it("has no triggers and writes no IMAP rows until IMAP is turned on", async () => {
		const { isImapActive } = await import("../workers/durableObject/imap");
		const box = plainMailbox();
		expect(isImapActive(box.ctx)).toBe(false);
		const triggers = box.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'imap_%'`).all();
		expect(triggers).toEqual([]);
		box.insert({ id: "a" });
		box.db.prepare(`UPDATE emails SET read = 1, folder_id = 'archive' WHERE id = 'a'`).run();
		box.db.prepare(`DELETE FROM emails WHERE id = 'a'`).run();
		for (const table of ["imap_uids", "imap_expunged", "imap_folders"]) {
			expect((box.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
		}
		// A mail write costs what it did before IMAP existed: the row and the
		// mailbox change counter (migration 19), nothing for IMAP.
		box.insert({ id: "b" });
		expect(box.ctx.storage.sql.exec(`UPDATE emails SET read = ? WHERE id = 'b'`, 1).rowsWritten).toBe(2);
		box.db.exec("DROP TRIGGER mailbox_state_update");
		expect(box.ctx.storage.sql.exec(`UPDATE emails SET read = ? WHERE id = 'b'`, 0).rowsWritten).toBe(1);
	});

	it("turns off again, and comes back with a new UIDVALIDITY so clients resync", async () => {
		const { deactivateImap, isImapActive } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		const before = listImapFolders(box.ctx).find((f) => f.id === "inbox")!.uidvalidity;
		const off = deactivateImap(box.ctx);
		expect(off).toEqual({ wasActive: true, uidvalidity: before });
		expect(isImapActive(box.ctx)).toBe(false);
		expect((box.db.prepare(`SELECT COUNT(*) AS n FROM imap_uids`).get() as { n: number }).n).toBe(0);
		activateImap(box.ctx, off.uidvalidity);
		expect(listImapFolders(box.ctx).find((f) => f.id === "inbox")!.uidvalidity).toBeGreaterThan(before);
		expect(imapUidOf(box.ctx, "a")).toEqual({ folderId: "inbox", uid: 1 });
	});
});

describe("IMAP state off and on keeps the flags only IMAP stores", () => {
	it("gives \\Answered and keywords back after IMAP state was off", async () => {
		const { deactivateImap } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		box.insert({ id: "b" });
		storeImapFlags(box.ctx, "inbox", [{ uid: 1, add: ["\\Answered", "$Work", "\\Deleted"] }]);
		const off = deactivateImap(box.ctx);
		expect((box.db.prepare(`SELECT flags FROM imap_keywords WHERE email_id = 'a'`).get() as { flags: string }).flags).toBe("$Work \\Answered");
		activateImap(box.ctx, off.uidvalidity);
		const [a] = imapMessagesByUid(box.ctx, "inbox", [1]);
		expect(a!.flags.sort()).toEqual(["$Work", "\\Answered"]);
		expect((box.db.prepare(`SELECT COUNT(*) AS n FROM imap_keywords`).get() as { n: number }).n).toBe(0);
	});

	it("keeps the flags through migration 58 for a mailbox upgraded from 1.12.0", async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const { applyMigrations, mailboxMigrations } = await import("../workers/durableObject/migrations");
		const db = new DatabaseSync(":memory:");
		const exec = (query: string, ...bindings: unknown[]) => {
			const q = query.trim();
			if (/^(select|with)/i.test(q)) {
				const r = db.prepare(q).all(...(bindings as never[]));
				return { toArray: () => r, [Symbol.iterator]: () => r[Symbol.iterator]() };
			}
			if (bindings.length === 0) db.exec(q);
			else db.prepare(q).run(...(bindings as never[]));
			return { toArray: () => [], [Symbol.iterator]: () => [][Symbol.iterator]() };
		};
		const sql = { exec } as unknown as SqlStorage;
		const at = mailboxMigrations.findIndex((m) => m.name === "58_imap_on_demand");
		applyMigrations(sql, mailboxMigrations.slice(0, at));
		db.prepare(`INSERT INTO emails (id, folder_id) VALUES ('m', 'inbox')`).run();
		db.prepare(`UPDATE imap_uids SET flags = '\\Answered' WHERE email_id = 'm'`).run();
		applyMigrations(sql, mailboxMigrations);
		expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'imap_%'`).all()).toEqual([]);
		expect(db.prepare(`SELECT email_id, flags FROM imap_keywords`).all()).toEqual([{ email_id: "m", flags: "\\Answered" }]);
	});
});

describe("kept IMAP flags while off", () => {
	it("are removed for messages deleted while IMAP state was off", async () => {
		const { deactivateImap, pruneImapKeywords } = await import("../workers/durableObject/imap");
		const box = mailboxSqlite();
		box.insert({ id: "a" });
		box.insert({ id: "b" });
		storeImapFlags(box.ctx, "inbox", [{ uid: 1, add: ["$Work"] }, { uid: 2, add: ["\\Answered"] }]);
		deactivateImap(box.ctx);
		box.db.prepare(`DELETE FROM emails WHERE id = 'a'`).run();
		expect(pruneImapKeywords(box.ctx)).toBe(1);
		expect(box.db.prepare(`SELECT email_id FROM imap_keywords`).all()).toEqual([{ email_id: "b" }]);
		expect(pruneImapKeywords(plainMailbox().ctx)).toBe(0);
	});
});
