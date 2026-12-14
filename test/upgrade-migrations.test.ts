import { describe, expect, it } from "vitest";
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

describe("upgrading populated mailboxes", () => {
	const first = mailboxMigrations.findIndex((m) => m.name === "50_activesync");
	it.each(mailboxMigrations.slice(first).map(({ name }) => name))("resumes from %s and survives a second open", (name) => {
		const previous = mailboxMigrations.slice(0, mailboxMigrations.findIndex((m) => m.name === name) + 1);
		const { db, ctx, insert } = mailboxSqlite(previous);
		insert({ id: "old", body: "Original message", starred: true });
		insert({ id: "draft", folder: "draft", body: "Unsent draft" });
		db.exec("INSERT INTO attachments(id,email_id,filename,mimetype,size) VALUES ('a','old','note.txt','text/plain',17)");
		const before = db.prepare("SELECT id, body, folder_id, starred FROM emails ORDER BY id").all();
		const storage = {
			transactionSync<T>(fn: () => T) {
				db.exec("BEGIN");
				try {
					const result = fn();
					db.exec("COMMIT");
					return result;
				} catch (err) {
					db.exec("ROLLBACK");
					throw err;
				}
			},
		};
		const run = () => applyMigrations(ctx.storage.sql, mailboxMigrations, storage);
		// Fail after a schema edit. Neither the edit nor its receipt may survive.
		expect(() => applyMigrations(ctx.storage.sql, [...previous, {
			name: "test_failure", sql: "ALTER TABLE emails ADD COLUMN partial INTEGER; INSERT INTO missing_table VALUES (1);",
		}], storage)).toThrow(/missing_table/);
		expect(db.prepare("SELECT name FROM pragma_table_info('emails') WHERE name='partial'").get()).toBeUndefined();
		run();
		run();
		expect(db.prepare("SELECT name FROM d1_migrations ORDER BY id").all()).toEqual(mailboxMigrations.map(({ name }) => ({ name })));
		expect(db.prepare("SELECT id, body, folder_id, starred FROM emails ORDER BY id").all()).toEqual(before);
		expect(db.prepare("SELECT id, email_id FROM attachments").all()).toEqual([{ id: "a", email_id: "old" }]);
		expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		db.close();
	});
});
