/**
 * Read-path cost guards: the sidebar folder counts, the threaded list's
 * cross-folder CTE and the migration runner's per-wake-up probe.
 *
 * Runs the real SQL against node:sqlite with the real migrations, and checks
 * both the answer and the plan, so a later edit that brings back a full scan
 * of `emails` fails here rather than in a slow mailbox.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations";
import { FOLDER_COUNTS_SQL } from "../workers/durableObject/folders";
import { threadedListSql, unifiedListSql } from "../workers/durableObject/threading";

function storage(db: DatabaseSync, log?: string[]) {
	const done = () => ({ toArray: () => [], rowsWritten: 0, one: () => undefined, [Symbol.iterator]: () => [][Symbol.iterator]() });
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		log?.push(trimmed);
		if (/^(select|with)/i.test(trimmed)) {
			const rows = db.prepare(trimmed).all(...(bindings as never[])) as Record<string, unknown>[];
			return { toArray: () => rows, rowsWritten: 0, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
		}
		if (bindings.length === 0) db.exec(trimmed);
		else db.prepare(trimmed).run(...(bindings as never[]));
		return done();
	};
	return { sql: { exec }, transactionSync: <T,>(fn: () => T) => fn() };
}

function migrated() {
	const db = new DatabaseSync(":memory:");
	const s = storage(db);
	applyMigrations(s.sql as unknown as SqlStorage, mailboxMigrations, s as never);
	return db;
}

function plan(db: DatabaseSync, sql: string, params: unknown[]): string[] {
	return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[]).map((r) => r.detail);
}

function seed(db: DatabaseSync) {
	const insert = db.prepare(
		`INSERT INTO emails (id, folder_id, subject, sender, sender_name, recipient, date, read, starred, body, snippet, thread_id, open_count)
		 VALUES (?, ?, ?, ?, ?, 'me@example.com', ?, ?, 0, ?, ?, ?, ?)`,
	);
	// t1: inbox + sent reply + a trashed copy.
	insert.run("a1", "inbox", "Plan", "ann@example.com", "Ann", "2026-10-01T10:00:00Z", 1, "<p>first</p>", "first", "t1", 0);
	insert.run("a2", "sent", "Re: Plan", "me@example.com", null, "2026-10-02T10:00:00Z", 1, "reply", "reply", "t1", 3);
	insert.run("a3", "trash", "Re: Plan", "ann@example.com", "Ann", "2026-10-03T10:00:00Z", 0, "gone", "gone", "t1", 0);
	// t2: inbox only, unread, newest.
	insert.run("b1", "inbox", "Lunch", "bob@example.com", "Bob", "2026-10-05T10:00:00Z", 0, "lunch?", null, "t2", 0);
	// Legacy rows without thread ids, grouped by subject.
	insert.run("c1", "inbox", "Old", "cy@example.com", null, "2026-09-01T10:00:00Z", 1, "old body", "old", null, 0);
	insert.run("c2", "archive", "Re: Old", "cy@example.com", null, "2026-09-02T10:00:00Z", 0, "old 2", "old 2", null, 0);
	// A thread with nothing in the inbox; must not appear or be read.
	insert.run("d1", "archive", "Elsewhere", "dee@example.com", null, "2026-10-04T10:00:00Z", 0, "x", "x", "t9", 0);
}

describe("folder counts", () => {
	it("counts unread and total per folder, matching a join over emails", () => {
		const db = migrated();
		seed(db);
		const rows = db.prepare(FOLDER_COUNTS_SQL).all() as { id: string; unreadCount: number; totalCount: number }[];
		const reference = db
			.prepare(
				`SELECT f.id, COALESCE(SUM(CASE WHEN e.read = 0 THEN 1 ELSE 0 END), 0) AS unreadCount, COUNT(e.id) AS totalCount
				   FROM folders f LEFT JOIN emails e ON e.folder_id = f.id GROUP BY f.id`,
			)
			.all() as typeof rows;
		const byId = (r: typeof rows) => Object.fromEntries(r.map((x) => [x.id, [x.unreadCount, x.totalCount]]));
		expect(byId(rows)).toEqual(byId(reference));
		expect(byId(rows).inbox).toEqual([1, 3]);
		expect(byId(rows).draft).toEqual([0, 0]);
	});

	it("answers from the (folder_id, read) index without touching email rows", () => {
		const db = migrated();
		const p = plan(db, FOLDER_COUNTS_SQL, []);
		expect(p.filter((d) => /emails|\be\b/.test(d)).every((d) => d.includes("COVERING INDEX idx_emails_folder_read"))).toBe(true);
	});
});

describe("threaded list", () => {
	it("keeps cross-folder stats and reads display columns for the listed row", () => {
		const db = migrated();
		seed(db);
		const rows = db.prepare(threadedListSql({}, undefined, undefined)).all("inbox", 25, 0) as Record<string, unknown>[];
		expect(rows.map((r) => r.id)).toEqual(["b1", "a1", "c1"]);
		const t1 = rows.find((r) => r.id === "a1")!;
		// Inbox + Sent count; Trash does not.
		expect(t1.thread_count).toBe(2);
		expect(t1.thread_unread_count).toBe(0);
		expect(t1.participants).toContain("me@example.com");
		expect(JSON.parse(t1.participant_names as string)).toEqual({ "ann@example.com": "Ann" });
		// Unchanged from before: `latest_message_per_conversation` ranks Trash
		// too, so the trashed a3 counts as the latest message and the row reads
		// as needing a reply. Pinned so the optimisation cannot shift it silently.
		expect(t1.needs_reply).toBe(1);
		expect(t1.snippet).toBe("first");
		// A header-less row is grouped by subject within the folder only, so the
		// Archive copy (its own raw thread) is not counted. Same as before.
		const c1 = rows.find((r) => r.id === "c1")!;
		expect(c1.thread_count).toBe(1);
		expect(c1.thread_unread_count).toBe(0);
		// Snippet falls back to the body for a row the backfill has not reached.
		expect(rows.find((r) => r.id === "b1")!.snippet).toBe("lunch?");
	});

	it("does not scan the whole mailbox for conversation stats", () => {
		const db = migrated();
		for (const sql of [threadedListSql({}, undefined, undefined), unifiedListSql({})]) {
			const p = plan(db, sql, ["inbox", 25, null, ""].slice(0, sql.includes("?4") ? 4 : 3));
			// Every read of `emails` is an index search, never a scan.
			expect(p.filter((d) => /^SCAN (e|emails|le)\b/.test(d))).toEqual([]);
		}
	});
});

describe("applyMigrations", () => {
	it("reads the applied list once on an up-to-date database", () => {
		const db = migrated();
		const log: string[] = [];
		const s = storage(db, log);
		applyMigrations(s.sql as unknown as SqlStorage, mailboxMigrations, s as never);
		expect(log.filter((q) => /d1_migrations/.test(q) && /^select/i.test(q))).toHaveLength(1);
		expect(log.some((q) => /^insert/i.test(q))).toBe(false);
	});

	it("still applies only the migrations that are missing", () => {
		const db = migrated();
		const s = storage(db);
		const extra = { name: "999_test_only", sql: "CREATE TABLE perf_probe (x INTEGER);" };
		applyMigrations(s.sql as unknown as SqlStorage, [...mailboxMigrations, extra], s as never);
		applyMigrations(s.sql as unknown as SqlStorage, [...mailboxMigrations, extra], s as never);
		expect(db.prepare("SELECT COUNT(*) AS n FROM d1_migrations WHERE name = '999_test_only'").get()).toEqual({ n: 1 });
		expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'perf_probe'").get()).toBeTruthy();
	});
});
