/**
 * Two places where a scheduled send's record could be overtaken by something
 * that happened while the sender was waiting.
 *
 * 1. The alarm lists what is due, then waits (the licence check, the send
 *    cap, earlier messages in the batch). If Send now is pressed on one of
 *    the listed messages meanwhile and is refused, that message is back in
 *    the queue for a later retry, and the alarm must not take it at once
 *    from its old list.
 * 2. A delivery that takes longer than ten minutes has its claim settled as
 *    unconfirmed by a later run: the message is in Sent, flagged, for a
 *    person to decide. When the slow delivery then ends in a refusal, that
 *    decision must stand; the message must not go back in the queue and out
 *    again by itself.
 */

import { describe, expect, it, vi } from "vitest";
import { processDueScheduledSends, sendScheduledSendNow, sendUnconfirmedAgain } from "../workers/durableObject/features";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A clear refusal by the binding: not sent, safe to try again later. */
const refusal = () => Object.assign(new Error("Sender address not allowed"), { code: "E_RATE_LIMIT_EXCEEDED" });

function setup() {
	const box = mailboxSqlite();
	Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
	box.db
		.prepare(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
			 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>Attached.</p>', 'm1@example.com', 'm1')`,
		)
		.run(iso(Date.now()));
	box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(Date.now() - MIN));
	const row = () =>
		box.db
			.prepare(
				`SELECT s.status, s.attempts, s.send_at, e.folder_id FROM emails e LEFT JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = 'm1'`,
			)
			.get() as { status: string; attempts: number; send_at: string; folder_id: string };
	return { ...box, row };
}

function envWith(send: () => Promise<{ messageId: string }>): { env: Env; handedOver: number[] } {
	const handedOver: number[] = [];
	const env = {
		EMAIL: {
			send: async () => {
				handedOver.push(Date.now());
				return send();
			},
		},
		BUCKET: { get: async () => null },
	} as unknown as Env;
	return { env, handedOver };
}

describe("Send now is refused while the alarm is waiting with the message on its list", () => {
	it("the alarm does not take the message again at once; it waits for the retry time", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const { env, handedOver } = envWith(async () => {
			throw refusal();
		});

		// The alarm has listed m1 and is waiting on the licence check.
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const alarm = processDueScheduledSends(s.ctx, env, {
			now: new Date(),
			licenceLocked: async () => {
				await gate;
				return false;
			},
		});
		await new Promise((r) => setTimeout(r, 0));

		// Send now is pressed, and refused. One attempt used; retry in five minutes.
		const result = await sendScheduledSendNow(s.ctx, env, "m1");
		expect(result).toMatchObject({ status: "failed", exhausted: false });
		expect(handedOver).toHaveLength(1);
		const afterSendNow = s.row();
		expect(afterSendNow).toMatchObject({ status: "pending", attempts: 1 });
		expect(Date.parse(afterSendNow.send_at)).toBeGreaterThan(Date.now() + 4 * MIN);

		release();
		await alarm;

		// Not handed over a second time within the same moment, and the count
		// of attempts is the true one.
		expect(handedOver).toHaveLength(1);
		expect(s.row()).toMatchObject({ status: "pending", attempts: 1, send_at: afterSendNow.send_at });
	});

	it("an attempt counts from the stored number, not from what its caller read before waiting", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const { env } = envWith(async () => {
			throw refusal();
		});
		// Send now reads "no attempts yet", then waits on the send-cap check.
		// Meanwhile the alarm tries once and is refused.
		await sendScheduledSendNow(s.ctx, env, "m1", {
			checkRateLimit: async () => {
				await processDueScheduledSends(s.ctx, env, { now: new Date(), licenceLocked: async () => false });
				return null;
			},
		});
		expect(s.row().attempts).toBe(2);
	});

	it("the true number of attempts is used when the alarm does send it later", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const { env, handedOver } = envWith(async () => {
			throw refusal();
		});
		// Refused by Send now twice: two of the three attempts are used.
		await sendScheduledSendNow(s.ctx, env, "m1");
		await sendScheduledSendNow(s.ctx, env, "m1");
		expect(s.row().attempts).toBe(2);

		// The retry time comes. The third refusal is the last: back to Drafts.
		await processDueScheduledSends(s.ctx, env, { now: new Date(Date.now() + 60 * MIN), licenceLocked: async () => false });
		expect(handedOver).toHaveLength(3);
		expect(s.row()).toMatchObject({ status: "failed", attempts: 3, folder_id: "draft" });
	});
});

describe("a delivery that ends after its claim was settled as unconfirmed", () => {
	/** A send that hangs until released, then ends as `end` says. */
	function slowSend(end: "refused" | "accepted") {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const first = envWith(async () => {
			await gate;
			if (end === "refused") throw refusal();
			return { messageId: "<p@example.com>" };
		});
		return { ...first, release };
	}

	it("refused in the end: now known not to have been sent, so it is in Drafts as failed, and is never sent again by itself", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const slow = slowSend("refused");

		const first = processDueScheduledSends(s.ctx, slow.env, { now: new Date(), licenceLocked: async () => false });
		await vi.waitFor(() => expect(slow.handedOver).toHaveLength(1));
		expect(s.row().status).toBe("sending");

		// Eleven minutes on, another run finds the claim stale and settles it.
		const later = envWith(async () => ({ messageId: "<p2@example.com>" }));
		await processDueScheduledSends(s.ctx, later.env, { now: new Date(Date.now() + 11 * MIN), licenceLocked: async () => false });
		expect(s.row()).toMatchObject({ status: "unconfirmed", folder_id: "sent" });

		// The slow delivery ends at last, with a clear refusal. "Not sent" is a
		// better answer than "we don't know", so it replaces it. The message is
		// not put back in the queue: it has been shown to a person as unconfirmed.
		slow.release();
		await first;
		expect(s.row()).toMatchObject({ status: "failed", folder_id: "draft", attempts: 1 });
		const email = s.db.prepare(`SELECT delivery_status, delivery_error FROM emails WHERE id = 'm1'`).get() as Record<string, string>;
		expect(email.delivery_status).toBe("failed");
		expect(email.delivery_error).toMatch(/E_RATE_LIMIT_EXCEEDED/);
		expect(s.db.prepare(`SELECT event_type FROM delivery_events WHERE email_id = 'm1' AND event_type = 'failed'`).all()).toHaveLength(1);

		// Later runs leave it alone.
		for (const minutes of [20, 60, 24 * 60]) {
			await processDueScheduledSends(s.ctx, later.env, { now: new Date(Date.now() + minutes * MIN), licenceLocked: async () => false });
		}
		expect(later.handedOver).toEqual([]);
		expect(s.row()).toMatchObject({ status: "failed", folder_id: "draft" });
	});

	it("refused in the end, after a person has already pressed Send again: the second attempt's claim is left alone", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const slow = slowSend("refused");
		const first = processDueScheduledSends(s.ctx, slow.env, { now: new Date(), licenceLocked: async () => false });
		await vi.waitFor(() => expect(slow.handedOver).toHaveLength(1));
		const later = envWith(async () => ({ messageId: "<p2@example.com>" }));
		await processDueScheduledSends(s.ctx, later.env, { now: new Date(Date.now() + 11 * MIN), licenceLocked: async () => false });
		expect(s.row().status).toBe("unconfirmed");

		// A person sends it again; that second delivery is in flight.
		const second = slowSend("accepted");
		const again = sendUnconfirmedAgain(s.ctx, second.env, "m1", { licenceLocked: async () => false });
		await vi.waitFor(() => expect(second.handedOver).toHaveLength(1));
		expect(s.row().status).toBe("sending");

		// The first delivery's refusal arrives now. It must not touch a claim that is not its own.
		slow.release();
		await first;
		expect(s.row().status).toBe("sending");

		second.release();
		expect(await again).toEqual({ status: "sent" });
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent" });
	});

	it("accepted in the end: recorded as sent, which is good news and may replace unconfirmed", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		const slow = slowSend("accepted");

		const first = processDueScheduledSends(s.ctx, slow.env, { now: new Date(), licenceLocked: async () => false });
		await vi.waitFor(() => expect(slow.handedOver).toHaveLength(1));
		const later = envWith(async () => ({ messageId: "<p2@example.com>" }));
		await processDueScheduledSends(s.ctx, later.env, { now: new Date(Date.now() + 11 * MIN), licenceLocked: async () => false });
		expect(s.row().status).toBe("unconfirmed");

		slow.release();
		await first;
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent" });
		expect(later.handedOver).toEqual([]);
	});
});
