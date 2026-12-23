/**
 * A scheduled send whose delivery was interrupted must not be stranded.
 *
 * `attemptScheduledSend` claims a row by moving it to `sending` before the
 * provider call. If the isolate dies during that await (deploy, eviction, CPU
 * limit) nothing moves it back: the alarm only reads `pending` rows and
 * `nextDeadline` never arms for a `sending` one, so the message sat in
 * Scheduled forever.
 *
 * The fix settles a stale claim as `unconfirmed` (moved to Sent, no resend),
 * because the provider may have accepted the message before the crash.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { nextDeadline, processDueScheduledSends } from "../workers/durableObject/features";
import type { Env } from "../workers/types";

function sqlStorage(db: DatabaseSync): DurableObjectState {
	return {
		storage: {
			sql: {
				exec(query: string, ...bindings: unknown[]) {
					const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
					const changes = Number((db.prepare("SELECT changes() AS n").get() as { n: number })?.n ?? 0);
					return { toArray: () => rows, rowsWritten: changes, [Symbol.iterator]: () => rows[Symbol.iterator]() };
				},
			},
			transactionSync: <T>(fn: () => T) => fn(),
			getAlarm: async () => null,
			setAlarm: async () => {},
		},
	} as unknown as DurableObjectState;
}

let db: DatabaseSync;
let ctx: DurableObjectState;
const sent: unknown[] = [];
const env = {
	EMAIL: { send: async (m: unknown) => { sent.push(m); return { messageId: "<p-1@example.com>" }; } },
	BUCKET: { get: async () => null },
} as unknown as Env;

beforeEach(() => {
	sent.length = 0;
	db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
		INSERT INTO folders VALUES ('inbox','Inbox'),('sent','Sent'),('draft','Drafts'),('scheduled','Scheduled'),('snoozed','Snoozed');
		CREATE TABLE emails (
			id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, subject TEXT, sender TEXT, recipient TEXT, cc TEXT, bcc TEXT,
			date TEXT, read INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, body TEXT, in_reply_to TEXT,
			email_references TEXT, thread_id TEXT, message_id TEXT, raw_headers TEXT, snoozed_until TEXT,
			delivery_status TEXT, delivery_error TEXT, provider_message_id TEXT
		);
		CREATE TABLE attachments (id TEXT PRIMARY KEY, email_id TEXT, filename TEXT, mimetype TEXT, size INTEGER, content_id TEXT, disposition TEXT);
		CREATE TABLE scheduled_sends (
			email_id TEXT PRIMARY KEY, send_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT,
			tracking_base_url TEXT, tracking_mailbox_id TEXT, track INTEGER
		);
		CREATE TABLE followups (email_id TEXT, status TEXT, followup_at TEXT);
		INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id)
		VALUES ('m1','scheduled','Hi','ada@example.com','grace@example.org','2026-08-18T09:00:00.000Z','Body','m1@example.com');
		-- Claimed at 09:00 by an isolate that then died mid-send.
		INSERT INTO scheduled_sends (email_id, send_at, status, attempts) VALUES ('m1','2026-08-18T09:00:00.000Z','sending',0);
	`);
	ctx = sqlStorage(db);
});

const row = () => db.prepare(`SELECT status, attempts FROM scheduled_sends WHERE email_id='m1'`).get() as { status: string; attempts: number };

describe("interrupted scheduled send", () => {
	it("is settled as unconfirmed by a later alarm, without a second send", async () => {
		await processDueScheduledSends(ctx, env, { now: new Date("2026-08-18T10:00:00.000Z"), licenceLocked: async () => false });
		expect(sent).toHaveLength(0);
		expect(row()).toEqual({ status: "unconfirmed", attempts: 1 });
		const email = db.prepare(`SELECT folder_id, delivery_status, delivery_error FROM emails WHERE id='m1'`).get() as Record<string, unknown>;
		expect(email.folder_id).toBe("sent");
		expect(email.delivery_status).toBe("queued");
		expect(String(email.delivery_error)).toMatch(/interrupted/);
	});

	it("stamps the claim time so staleness can be measured", async () => {
		db.exec(`UPDATE scheduled_sends SET status='pending' WHERE email_id='m1'`);
		// Hold the claim open: delivery never returns, as if the isolate died.
		const hung = { ...env, EMAIL: { send: () => new Promise(() => {}) } } as unknown as Env;
		void processDueScheduledSends(ctx, hung, { now: new Date("2026-08-18T09:30:00.000Z"), licenceLocked: async () => false });
		await new Promise((r) => setTimeout(r, 20));
		const claim = db.prepare(`SELECT status, send_at FROM scheduled_sends WHERE email_id='m1'`).get() as { status: string; send_at: string };
		expect(claim.status).toBe("sending");
		// The claim time replaces the original send time, so staleness counts from the claim.
		expect(claim.send_at >= "2026-08-18T09:30:00.000Z").toBe(true);
	});

	it("is left alone while the claim is fresh (another caller may be mid-delivery)", async () => {
		await processDueScheduledSends(ctx, env, { now: new Date("2026-08-18T09:01:00.000Z"), licenceLocked: async () => false });
		expect(sent).toHaveLength(0);
		expect(row().status).toBe("sending");
	});

	it("keeps an alarm armed for the stale claim", () => {
		expect(nextDeadline(ctx)).not.toBeNull();
	});

	it("settles the claim but keeps a folder the user has filed the message into since", async () => {
		db.exec(`INSERT INTO folders VALUES ('trash','Trash'); UPDATE emails SET folder_id='trash' WHERE id='m1'`);
		await processDueScheduledSends(ctx, env, { now: new Date("2026-08-18T10:00:00.000Z"), licenceLocked: async () => false });
		expect(sent).toHaveLength(0);
		expect(row().status).toBe("unconfirmed");
		expect(db.prepare(`SELECT folder_id FROM emails WHERE id='m1'`).get()).toEqual({ folder_id: "trash" });
	});

	it("keeps a provider acceptance recorded after the claim", async () => {
		db.exec(`UPDATE emails SET delivery_status='sent' WHERE id='m1'`);
		await processDueScheduledSends(ctx, env, { now: new Date("2026-08-18T10:00:00.000Z"), licenceLocked: async () => false });
		// The message already has its answer, so the schedule entry follows it:
		// "unconfirmed" there would put up a notice asking a person to decide
		// about a message that is known to have been accepted.
		expect(row().status).toBe("sent");
		const email = db.prepare(`SELECT delivery_status, delivery_error FROM emails WHERE id='m1'`).get();
		expect(email).toEqual({ delivery_status: "sent", delivery_error: null });
	});
});
