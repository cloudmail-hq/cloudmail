/**
 * An approved message and one an agent sends directly: the copy in Sent is there
 * before the provider is asked, and says what became of the message. Checked on
 * the real schema, with the real ledger.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { applyProviderEvents, countUnconfirmedSends, recordDelivery } from "../workers/durableObject/features";
import { deleteOrTrash } from "../workers/durableObject/trash";
import { markHandedOver } from "../workers/lib/provider-send";
import { sendWithCopy } from "../workers/lib/send-with-copy";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

afterEach(() => vi.restoreAllMocks());

const unclear = () => markHandedOver(new Error("Network connection lost."));
const file = { content: btoa("hello"), filename: "a.txt", type: "text/plain", disposition: "attachment" };

function mailbox() {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const box = mailboxSqlite();
	const blobs = new Map<string, unknown>();
	const env = { BUCKET: { put: async (k: string, v: unknown) => void blobs.set(k, v), delete: async (ks: string | string[]) => [ks].flat().forEach((k) => blobs.delete(k)) } } as never;
	const stub = {
		createEmail: async (folder: string, e: Record<string, unknown>, files: { id: string; filename: string; size: number; mimetype: string }[]) => {
			box.db
				.prepare(`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id, delivery_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
				.run(e.id as string, folder, e.subject as string, e.sender as string, e.recipient as string, new Date().toISOString(), e.body as string, e.message_id as null, e.id as string, e.delivery_status as string);
			for (const f of files) box.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES (?, ?, ?, ?, ?)`).run(f.id, e.id as string, f.filename, f.mimetype, f.size);
		},
		recordDelivery: async (id: string, outcome: Parameters<typeof recordDelivery>[2]) => recordDelivery(box.ctx, id, outcome),
		messageSent: vi.fn(async () => undefined),
		deleteEmail: async (id: string, options: { permanent?: boolean }) => deleteOrTrash(box.ctx, [id], options),
	};
	const row = () => box.db.prepare(`SELECT folder_id, delivery_status, delivery_error, message_id, provider_message_id FROM emails WHERE id = 'm1'`).get() as Record<string, string | null> | undefined;
	const copy = { row: { id: "m1", subject: "Invoice 42", sender: "ada@example.com", recipient: "grace@example.org", body: "<p>x</p>" }, attachments: [file] };
	return { box, blobs, env, stub, row, copy };
}

describe("a message with its copy stored first", () => {
	it("is in Sent while the provider is asked, and accepted with the provider's ids", async () => {
		const m = mailbox();
		let during: unknown;
		await sendWithCopy(m.env, m.stub, m.copy, async () => ((during = m.row()), { messageId: "<p1@example.net>", providerMessageId: "ses-1" }));
		expect(during).toMatchObject({ folder_id: "sent", delivery_status: "queued" });
		expect(m.row()).toMatchObject({ delivery_status: "sent", message_id: "p1@example.net", provider_message_id: "ses-1", delivery_error: null });
		expect(m.box.db.prepare(`SELECT event_type FROM delivery_events`).all()).toEqual([{ event_type: "sent" }]);
		expect(m.blobs.size).toBe(1);
		expect(m.stub.messageSent).toHaveBeenCalledWith("m1");
	});

	it("is sent, whatever fails afterwards", async () => {
		const m = mailbox();
		const broken = { ...m.stub, messageSent: undefined as never, recordDelivery: async () => Promise.reject(new Error("RPC dropped")) };
		await expect(sendWithCopy(m.env, broken, m.copy, async () => ({ messageId: "<p1@example.net>" }))).resolves.toMatchObject({ messageId: "<p1@example.net>" });
	});

	it("is sent, not under way for ever, when the service accepts it without an id", async () => {
		const m = mailbox();
		await sendWithCopy(m.env, m.stub, m.copy, async () => ({ messageId: "" }));
		expect(m.row()).toMatchObject({ delivery_status: "sent" });
	});

	it("no clear answer: the copy stays, and a person is asked, unless it is one of many", async () => {
		for (const ask of [undefined, false]) {
			const m = mailbox();
			await expect(sendWithCopy(m.env, m.stub, { ...m.copy, ask }, async () => Promise.reject(unclear()))).rejects.toThrow("Network connection lost.");
			expect(m.row()).toMatchObject({ folder_id: "sent", delivery_status: "queued", delivery_error: expect.stringMatching(/^It is not known/) });
			expect(countUnconfirmedSends(m.box.ctx)).toBe(ask === false ? 0 : 1);
		}
	});

	it("the provider's report comes first and the answer never: it counts, and nobody is asked", async () => {
		const m = mailbox();
		await expect(
			sendWithCopy(m.env, m.stub, m.copy, async () => {
				expect(applyProviderEvents(m.box.ctx, [{ type: "delivered", source: "ses", providerId: "ses-1", sendTag: "m1", recipient: "grace@example.org", occurredAt: new Date().toISOString(), dedupeKey: "d1" }]).matched).toBe(1);
				throw unclear();
			}),
		).rejects.toThrow();
		expect(m.row()).toMatchObject({ delivery_status: "delivered" });
		expect(countUnconfirmedSends(m.box.ctx)).toBe(0);
	});

	it("a clear refusal takes the copy and its files out again", async () => {
		const m = mailbox();
		const refused = markHandedOver(Object.assign(new Error("Sender address not allowed"), { code: "E_SENDER_NOT_VERIFIED" }));
		await expect(sendWithCopy(m.env, m.stub, m.copy, async () => Promise.reject(refused))).rejects.toBe(refused);
		expect(m.row()).toBeUndefined();
		expect(m.blobs.size).toBe(0);
		// The conversation's reminder is not touched.
		expect(m.stub.messageSent).not.toHaveBeenCalled();
	});

	it("says that it was refused when the copy can't be taken out", async () => {
		const m = mailbox();
		const refused = markHandedOver(Object.assign(new Error("Sender address not allowed"), { code: "E_SENDER_NOT_VERIFIED" }));
		await expect(sendWithCopy(m.env, { ...m.stub, deleteEmail: async () => Promise.reject(new Error("RPC dropped")) }, m.copy, async () => Promise.reject(refused))).rejects.toBe(refused);
		expect(m.row()).toMatchObject({ delivery_status: "failed", delivery_error: expect.stringContaining("E_SENDER_NOT_VERIFIED") });
		expect(countUnconfirmedSends(m.box.ctx)).toBe(0);
	});

	it("is not sent when its copy can't be stored", async () => {
		const m = mailbox();
		const send = vi.fn();
		await expect(sendWithCopy(m.env, { ...m.stub, createEmail: async () => Promise.reject(new Error("SQLITE_FULL")) }, m.copy, send)).rejects.toThrow("SQLITE_FULL");
		expect(send).not.toHaveBeenCalled();
		expect(m.blobs.size).toBe(0);
	});
});
