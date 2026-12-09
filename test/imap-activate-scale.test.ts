import { describe, expect, it } from "vitest";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";
import { activateImap, imapUidOf } from "../workers/durableObject/imap";

describe("turning IMAP state on in a big mailbox", () => {
	it("numbers 100,000 messages in one pass", () => {
		const box = mailboxSqlite();
		const insert = box.db.prepare(`INSERT INTO emails (id, folder_id, date) VALUES (?, ?, ?)`);
		box.db.exec("BEGIN");
		for (let i = 0; i < 100_000; i++) insert.run(`m${i}`, i % 10 === 0 ? "archive" : "inbox", new Date(1_700_000_000_000 + i * 1000).toISOString());
		box.db.exec("COMMIT");
		const t0 = performance.now();
		activateImap(box.ctx);
		const ms = performance.now() - t0;
		console.log(`activateImap on 100,000 messages: ${ms.toFixed(0)} ms`);
		expect(imapUidOf(box.ctx, "m99999")).toEqual({ folderId: "inbox", uid: 90_000 });
		// A Durable Object request has 30 s of CPU by default; this is far below.
		expect(ms).toBeLessThan(10_000);
	});
});
