/**
 * A scheduled send through Cloudflare's own sending binding, when the binding
 * throws and it is not clear whether the message went out.
 *
 * The binding's documentation lists error codes but does not say which of
 * them can follow an accepted message. A refusal that names a reason the
 * message could not be taken (a bad header, an unverified sender, a limit) is
 * a refusal. Anything else (no code at all: a dropped connection, a timeout;
 * "internal service error"; "could not deliver") may have been a send.
 *
 * The rule: when it is not clear whether a mail went out, it is not sent
 * again by itself. It is settled as unconfirmed, in Sent with the reason, as
 * an unclear answer from SES or Resend already is, and a person decides.
 */

import { describe, expect, it, vi } from "vitest";
import { processDueScheduledSends, sendScheduledSendNow } from "../workers/durableObject/features";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MIN = 60_000;
// The real time: retries are scheduled by the clock, and a fixed day would be in the past tomorrow.
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

/** An error as the binding throws it: a plain Error, with a `code` when it has one. */
function bindingError(message: string, code?: string): Error {
	const e = new Error(message);
	if (code) (e as Error & { code?: string }).code = code;
	return e;
}

function setup(fail: (attempt: number) => Error | null) {
	const box = mailboxSqlite();
	Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
	/** Every time the message was handed to the binding. */
	const handedOver: unknown[] = [];
	const env = {
		EMAIL: {
			send: async (m: unknown) => {
				handedOver.push(m);
				const error = fail(handedOver.length);
				if (error) throw error;
				return { messageId: `<p-${handedOver.length}@example.com>` };
			},
		},
		BUCKET: { get: async () => null },
	} as unknown as Env;
	box.db
		.prepare(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
			 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>Attached.</p>', 'm1@example.com', 'm1')`,
		)
		.run(iso(NOW));
	box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(NOW - MIN));
	const row = () =>
		box.db
			.prepare(
				`SELECT s.status, s.attempts, e.folder_id, e.delivery_status, e.delivery_error
				   FROM emails e LEFT JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = 'm1'`,
			)
			.get() as { status: string; attempts: number; folder_id: string; delivery_status: string | null; delivery_error: string | null };
	/** The alarm, every minute for an hour: long enough for every retry the app would make. */
	const anHourOfAlarms = async () => {
		for (let t = NOW; t <= NOW + 60 * MIN; t += MIN) {
			await processDueScheduledSends(box.ctx, env, { now: new Date(t), licenceLocked: async () => false });
		}
	};
	return { ...box, env, handedOver, row, anHourOfAlarms };
}

describe("the binding throws and the outcome is not clear", () => {
	const unclear: [string, () => Error][] = [
		["a dropped connection (no code)", () => bindingError("Network connection lost.")],
		["a timeout (no code)", () => bindingError("The operation timed out")],
		["an internal service error", () => bindingError("Internal service error", "E_INTERNAL_SERVER_ERROR")],
		["could not deliver the email", () => bindingError("Could not deliver the email", "E_DELIVERY_FAILED")],
		["a code this app has never seen", () => bindingError("Something new", "E_SOMETHING_NEW")],
	];

	for (const [name, error] of unclear) {
		it(`${name}: handed over once, never again by itself`, async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			// The binding took the message and then threw, every time it is asked.
			const s = setup(() => error());
			await s.anHourOfAlarms();

			expect(s.handedOver).toHaveLength(1);
			const row = s.row();
			expect(row.status).toBe("unconfirmed");
			// In Sent, not presented as delivered, with the reason for a person to act on.
			expect(row.folder_id).toBe("sent");
			expect(row.delivery_status).toBe("queued");
			// The reason says what is known, and quotes the provider. It does not
			// tell anyone to try again, or claim the message was refused.
			expect(row.delivery_error).toMatch(/^It is not known whether this message was sent, so it was not tried again\. The sending service answered: /);
			expect(row.delivery_error).not.toMatch(/try (sending )?again|refused the message/i);
		});
	}

	it("thrown once and fine afterwards: still not sent a second time", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		// The worst case: the first call was accepted and then failed on the way
		// back. A retry would be accepted too, and the recipient gets two.
		const s = setup((attempt) => (attempt === 1 ? bindingError("Network connection lost.") : null));
		await s.anHourOfAlarms();
		expect(s.handedOver).toHaveLength(1);
		expect(s.row().status).toBe("unconfirmed");
	});
});

describe("Send now, when the answer is not clear", () => {
	it("says so, and does not claim the send failed or that the message is in Drafts", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup(() => bindingError("Network connection lost."));
		const result = await sendScheduledSendNow(s.ctx, s.env, "m1");
		expect(result).toMatchObject({ status: "unconfirmed" });
		expect(s.row()).toMatchObject({ status: "unconfirmed", folder_id: "sent" });
		expect(s.handedOver).toHaveLength(1);
	});
});

describe("something fails before the provider is called at all", () => {
	// None of these can be a send, so none may end as "may have been sent".
	// They are retried like any refusal, as they were before.
	it("an attachment that cannot be loaded from storage: retried, and sent once storage answers", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup(() => null);
		s.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a1', 'm1', 'a.pdf', 'application/pdf', 3)`).run();
		let storageDown = true;
		(s.env as unknown as { BUCKET: unknown }).BUCKET = {
			get: async () => {
				if (storageDown) throw new Error("Network connection lost.");
				return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
			},
		};
		await processDueScheduledSends(s.ctx, s.env, { now: new Date(NOW), licenceLocked: async () => false });
		expect(s.handedOver).toHaveLength(0);
		expect(s.row()).toMatchObject({ status: "pending", attempts: 1, folder_id: "scheduled" });

		storageDown = false;
		await s.anHourOfAlarms();
		expect(s.handedOver).toHaveLength(1);
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent" });
	});

	it("a message with no recipient: not sent, back to Drafts as failed at once", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup(() => null);
		s.db.prepare(`UPDATE emails SET recipient = '' WHERE id = 'm1'`).run();
		await s.anHourOfAlarms();
		expect(s.handedOver).toHaveLength(0);
		expect(s.row()).toMatchObject({ status: "failed", attempts: 1, folder_id: "draft", delivery_status: "failed" });
	});

	it("the binding rejecting its argument (a TypeError with no code): refused for good, tried once", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup(() => new TypeError("Invalid email address"));
		await s.anHourOfAlarms();
		expect(s.handedOver).toHaveLength(1);
		expect(s.row()).toMatchObject({ status: "failed", folder_id: "draft" });
	});
});

describe("the binding refuses the message before taking it", () => {
	const temporary: [string, () => Error][] = [
		["the rate limit", () => bindingError("Rate limit exceeded", "E_RATE_LIMIT_EXCEEDED")],
		["the daily limit", () => bindingError("Daily limit exceeded", "E_DAILY_LIMIT_EXCEEDED")],
		["sending setup still in progress", () => bindingError("Email Sending setup in progress", "E_EMAIL_SENDING_NOT_READY")],
	];
	const permanent: [string, () => Error][] = [
		["an unverified sender", () => bindingError("Sender address not allowed", "E_SENDER_NOT_VERIFIED")],
		["a message that is too large", () => bindingError("Email content exceeds size limit", "E_CONTENT_TOO_LARGE")],
		["a domain with no sending setup", () => bindingError("Domain not configured for sending", "E_SENDER_DOMAIN_NOT_CONFIGURED")],
		["a suppressed recipient", () => bindingError("Recipient is suppressed", "E_RECIPIENT_SUPPRESSED")],
		["a refused header", () => bindingError("Header not allowed", "E_HEADER_NOT_ALLOWED")],
	];

	for (const [name, error] of temporary) {
		it(`${name}: tried three times, then back to Drafts with the reason`, async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const s = setup(() => error());
			await s.anHourOfAlarms();
			expect(s.handedOver).toHaveLength(3);
			expect(s.row()).toMatchObject({ status: "failed", folder_id: "draft", delivery_status: "failed" });
		});
	}

	for (const [name, error] of permanent) {
		it(`${name}: tried once, and in Drafts with the reason straight away`, async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const s = setup(() => error());
			const { code } = error() as Error & { code: string };
			await processDueScheduledSends(s.ctx, s.env, { now: new Date(NOW), licenceLocked: async () => false });
			expect(s.row()).toMatchObject({ status: "failed", attempts: 1, folder_id: "draft", delivery_status: "failed" });
			expect(s.row().delivery_error).toContain(code);
			// Said once to webhooks too, when it happens.
			expect(s.db.prepare(`SELECT event_type FROM delivery_events WHERE email_id = 'm1'`).all()).toHaveLength(1);

			await s.anHourOfAlarms();
			expect(s.handedOver).toHaveLength(1);
		});

		it(`${name}, on Send now: the answer says it is final`, async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const s = setup(() => error());
			const result = await sendScheduledSendNow(s.ctx, s.env, "m1");
			expect(result).toMatchObject({ status: "failed", exhausted: true });
			expect(s.row()).toMatchObject({ folder_id: "draft" });
		});
	}

	it("refused once, then accepted: sent on the second attempt, once", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup((attempt) => (attempt === 1 ? bindingError("Rate limit exceeded", "E_RATE_LIMIT_EXCEEDED") : null));
		await s.anHourOfAlarms();
		expect(s.handedOver).toHaveLength(2);
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent" });
	});
});

describe("what a queued message carries", () => {
	it("has a plain-text part made from the body, beside the HTML", async () => {
		const s = setup(() => null);
		s.db.prepare(`UPDATE emails SET body = '<p>Hello Grace,</p><p>See <b>below</b>.</p>' WHERE id = 'm1'`).run();
		await s.anHourOfAlarms();
		const message = s.handedOver[0] as { html: string; text?: string };
		expect(message.html).toContain("<b>below</b>");
		expect(message.text).toBe("Hello Grace,\n\nSee below.");
	});
});
