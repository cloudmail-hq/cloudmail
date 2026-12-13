/**
 * A plain move must not carry a stale bin clock.
 *
 * `trashed_at` is only set and cleared by the trash/restore paths. A message
 * moved out of Trash with an ordinary move (drag, Move to…, IMAP MOVE, the
 * API) kept the old `trashed_at`. Moving it back into Trash the same way then
 * left that old stamp in place, so the retention sweep treated it as binned
 * weeks ago and could destroy it on the very next alarm.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { bulkMove } from "../workers/durableObject/bulk";
import { purgeExpiredTrash } from "../workers/durableObject/trash";

function sqlStorage(db: DatabaseSync): DurableObjectState {
	return {
		storage: {
			sql: {
				exec(query: string, ...bindings: unknown[]) {
					const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
					return { toArray: () => rows, rowsWritten: rows.length, [Symbol.iterator]: () => rows[Symbol.iterator]() };
				},
			},
			transactionSync: <T>(fn: () => T) => fn(),
		},
	} as unknown as DurableObjectState;
}

let db: DatabaseSync;
let ctx: DurableObjectState;
const now = new Date("2026-06-30T12:00:00.000Z");

beforeEach(() => {
	db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT);
		INSERT INTO folders VALUES ('inbox','Inbox'),('trash','Trash'),('archive','Archive');
		CREATE TABLE emails (id TEXT PRIMARY KEY, folder_id TEXT, sender TEXT, trashed_from TEXT, trashed_at TEXT,
			snoozed_until TEXT, snooze_return_folder TEXT, raw_size INTEGER);
		CREATE TABLE attachments (id TEXT, email_id TEXT, filename TEXT);
		-- Binned 29 days ago.
		INSERT INTO emails (id, folder_id, trashed_from, trashed_at) VALUES ('m1','trash','inbox','2026-06-01T12:00:00.000Z');
	`);
	ctx = sqlStorage(db);
});

describe("move out of and back into Trash", () => {
	it("does not let the retention sweep destroy a message just moved into Trash", () => {
		expect(bulkMove(ctx, ["m1"], "inbox")).toBe(1);
		expect(bulkMove(ctx, ["m1"], "trash")).toBe(1);
		// A day later the old stamp would be past the 30-day window.
		const result = purgeExpiredTrash(ctx, { now: new Date(now.getTime() + 2 * 86400_000) });
		expect(result.deleted).toBe(0);
		expect(db.prepare(`SELECT folder_id FROM emails WHERE id='m1'`).get()).toEqual({ folder_id: "trash" });
	});

	it("clears the bin clock on a message moved out of Trash", () => {
		bulkMove(ctx, ["m1"], "archive");
		expect(db.prepare(`SELECT trashed_at FROM emails WHERE id='m1'`).get()).toEqual({ trashed_at: null });
	});

	it("keeps the clock when a binned message is moved onto Trash again", () => {
		bulkMove(ctx, ["m1"], "trash");
		expect(db.prepare(`SELECT trashed_at FROM emails WHERE id='m1'`).get()).toEqual({ trashed_at: "2026-06-01T12:00:00.000Z" });
	});

	it("restores a message binned from Snoozed to where the snooze would have returned it", () => {
		db.exec(`INSERT INTO folders VALUES ('snoozed','Snoozed');
			INSERT INTO emails (id, folder_id, snoozed_until, snooze_return_folder)
			VALUES ('s1','snoozed','2026-07-05T09:00:00.000Z','archive'),('s2','snoozed','2026-07-05T09:00:00.000Z',NULL),
				('s3','snoozed','2026-07-05T09:00:00.000Z','trash')`);
		bulkMove(ctx, ["s1", "s2", "s3"], "trash");
		const rows = db.prepare(`SELECT id, trashed_from, snoozed_until FROM emails WHERE id LIKE 's%' ORDER BY id`).all();
		expect(rows).toEqual([
			{ id: "s1", trashed_from: "archive", snoozed_until: null },
			{ id: "s2", trashed_from: "inbox", snoozed_until: null },
			// A snooze that would have returned it to Trash: Restore must take it out.
			{ id: "s3", trashed_from: "inbox", snoozed_until: null },
		]);
	});

	it("does not record Scheduled as the place to restore a queued send to", () => {
		db.exec(`INSERT INTO folders VALUES ('scheduled','Scheduled');
			INSERT INTO emails (id, folder_id) VALUES ('q1','scheduled')`);
		bulkMove(ctx, ["q1"], "trash");
		expect(db.prepare(`SELECT trashed_from FROM emails WHERE id='q1'`).get()).toEqual({ trashed_from: null });
	});
});
