/**
 * Stored originals (migration 52): imports keep the bytes they were given, a
 * duplicate leaves nothing behind, and every way a row is destroyed reports
 * its original alongside its attachments, so the blob goes with it.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("../workers/durableObject/triage", async (orig) => ({
	...(await orig<typeof import("../workers/durableObject/triage")>()),
	enqueueTriage: () => {},
}));

import { rawMessageKey } from "../workers/lib/attachments";
import { ingestRawMessage } from "../workers/lib/mail-import";
import { deleteOrTrash, emptyTrash, purgeExpiredTrash } from "../workers/durableObject/trash";
import { mailboxMigrations } from "../workers/durableObject/migrations";
import { mailboxStorageLevel } from "../shared/mailbox-storage";
import { bytes, memoryBucket, message } from "./helpers/import-fixtures";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MAILBOX = "me@example.com";

function setup() {
	return { ...mailboxSqlite(), bucket: memoryBucket() };
}

describe("migration 52", () => {
	it("is appended after 51 and adds a nullable raw_size", () => {
		const names = mailboxMigrations.map((m) => m.name);
		expect(names.indexOf("52_raw_message")).toBe(names.indexOf("51_webhook_outbox") + 1);
		const env = setup();
		const col = (env.db.prepare(`SELECT * FROM pragma_table_info('emails') WHERE name = 'raw_size'`).all() as { notnull: number }[])[0];
		expect(col).toBeDefined();
		expect(col.notnull).toBe(0);
	});
});

describe("rawMessageKey", () => {
	it("is derived from the row id alone", () => {
		expect(rawMessageKey("abc")).toBe("raw/abc.eml");
	});
});

describe("imports keep the original", () => {
	it("stores the exact bytes and records their size", async () => {
		const env = setup();
		const raw = bytes(message({ messageId: "keep@x" }));
		const r = await ingestRawMessage(raw, { ctx: env.ctx, bucket: env.bucket, mailbox: MAILBOX, defaultFolder: "inbox" });
		expect(r.outcome).toBe("imported");
		const row = env.db.prepare(`SELECT id, raw_size FROM emails`).get() as { id: string; raw_size: number };
		expect(row.raw_size).toBe(raw.byteLength);
		expect(env.bucket.objects.get(rawMessageKey(row.id))).toEqual(raw);
	});

	it("leaves no original behind for a duplicate", async () => {
		const env = setup();
		const raw = bytes(message({ messageId: "dup@x" }));
		const input = { ctx: env.ctx, bucket: env.bucket, mailbox: MAILBOX, defaultFolder: "inbox" as const };
		await ingestRawMessage(raw, input);
		const second = await ingestRawMessage(raw, input);
		expect(second.outcome).toBe("duplicate");
		const raws = [...env.bucket.objects.keys()].filter((k) => k.startsWith("raw/"));
		expect(raws).toHaveLength(1);
	});
});

describe("destroying a row reports its original", () => {
	function seed() {
		const env = setup();
		const withRaw = env.insert({ id: "with-raw", folder: "trash" });
		const without = env.insert({ id: "no-raw", folder: "trash" });
		env.db.prepare(`UPDATE emails SET raw_size = 123 WHERE id = ?`).run(withRaw);
		env.db
			.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a1', ?, 'x.pdf', 'application/pdf', 5)`)
			.run(without);
		return env;
	}

	it("on delete from the bin", () => {
		const env = seed();
		const out = deleteOrTrash(env.ctx, ["with-raw", "no-raw"]);
		expect(out.deleted).toBe(2);
		expect(out.attachmentKeys.sort()).toEqual(["attachments/no-raw/a1/x.pdf", "raw/with-raw.eml"]);
	});

	it("on Empty Trash", () => {
		const env = seed();
		const out = emptyTrash(env.ctx);
		expect(out.attachmentKeys.sort()).toEqual(["attachments/no-raw/a1/x.pdf", "raw/with-raw.eml"]);
	});

	it("on the bin's retention sweep", () => {
		const env = seed();
		env.db.prepare(`UPDATE emails SET trashed_at = '2000-01-01T00:00:00.000Z'`).run();
		const out = purgeExpiredTrash(env.ctx, { now: new Date("2026-12-07T00:00:00Z") });
		expect(out.deleted).toBe(2);
		expect(out.attachmentKeys.sort()).toEqual(["attachments/no-raw/a1/x.pdf", "raw/with-raw.eml"]);
	});

	it("not for a message moved to the bin, which keeps its original", () => {
		const env = setup();
		const id = env.insert({ id: "inbox-raw", folder: "inbox" });
		env.db.prepare(`UPDATE emails SET raw_size = 9 WHERE id = ?`).run(id);
		const out = deleteOrTrash(env.ctx, [id]);
		expect(out.trashed).toBe(1);
		expect(out.attachmentKeys).toEqual([]);
	});
});

describe("mailboxStorageLevel", () => {
	it("warns at 80% and is urgent at 95% of 10 GB", () => {
		expect(mailboxStorageLevel(7_999_999_999)).toBe("ok");
		expect(mailboxStorageLevel(8_000_000_000)).toBe("warn");
		expect(mailboxStorageLevel(9_500_000_000)).toBe("urgent");
	});
});

describe("each statement binds its own parameters", () => {
	// Durable Object SQLite refuses a statement that names one numbered
	// parameter in two places it binds separately, which node:sqlite allows,
	// so the queries that collect keys are checked to name each one once.
	it("collects originals in a separate statement from attachments", () => {
		const env = setup();
		const seen: string[] = [];
		const exec = env.ctx.storage.sql.exec.bind(env.ctx.storage.sql);
		(env.ctx.storage.sql as { exec: typeof exec }).exec = ((q: string, ...b: unknown[]) => {
			seen.push(q);
			return exec(q, ...b);
		}) as typeof exec;
		env.insert({ id: "x", folder: "trash" });
		deleteOrTrash(env.ctx, ["x"]);
		emptyTrash(env.ctx);
		purgeExpiredTrash(env.ctx, { now: new Date() });
		expect(seen.filter((q) => /UNION/i.test(q))).toEqual([]);
	});
});

describe("a failed import leaves nothing in R2", () => {
	it("removes the original and attachments it wrote", async () => {
		const env = setup();
		const raw = bytes(message({ messageId: "fail@x" }));
		const bucket = env.bucket;
		// The insert fails, as it would with the database full.
		const ctx = {
			...env.ctx,
			storage: {
				...env.ctx.storage,
				transactionSync: () => {
					throw new Error("SQLITE_FULL");
				},
			},
		} as unknown as DurableObjectState;
		const r = await ingestRawMessage(raw, { ctx, bucket, mailbox: MAILBOX, defaultFolder: "inbox" });
		expect(r.outcome).toBe("failed");
		expect([...bucket.objects.keys()].filter((k) => k.startsWith("raw/") || k.startsWith("attachments/"))).toEqual([]);
	});
});
