/**
 * A send whose provider gave no clear answer waits, on the server, for a
 * person: "Send again" or "It was sent". Checked here on the real schema:
 * the count the app's notice is driven by, that "Send again" hands the
 * message over exactly once however many requests arrive together, what each
 * answer leaves behind, the event a program receives, and the words shown.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { alreadyHandled, unconfirmedActionError, unconfirmedHeadline, unconfirmedReason } from "../app/lib/unconfirmed-sends";
import { outboundState, outboundStateLabel, outboundStatusLine } from "../shared/engagement";
import { UNCONFIRMED_SEND_NOTICE } from "../shared/send-errors";
import { WEBHOOK_EVENT_LABELS, WEBHOOK_EVENT_TYPES, webhookTypeForLedgerEvent } from "../shared/webhooks";
import {
	applyProviderEvents,
	countUnconfirmedSends,
	listScheduledSends,
	listUnconfirmedSends,
	markUnconfirmedSent,
	processDueScheduledSends,
	recomputeDeliveryStatus,
	recordDelivery,
	sendUnconfirmedAgain,
	sequenceHasUnclearStep,
	settleUnconfirmedFromVerdict,
} from "../workers/durableObject/features";
import { recordDelivery as recordDeliveryOutcome } from "../workers/lib/email-helpers";
import { sealResendKey } from "../workers/lib/domain-sending-store";
import { invalidateTransportCache, mailTransportDeps } from "../workers/lib/mail-transport";
import { markHandedOver, providerSendDeps } from "../workers/lib/provider-send";
import { resendTransportDeps } from "../workers/lib/resend-transport";
import { flushLedgerToWebhooks } from "../workers/durableObject/webhook-events";
import { stateEtag } from "../workers/lib/mailbox-state";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MIN = 60_000;
const AUTH_SECRET = "unconfirmed-sends-test-secret-0000";
const iso = (ms: number) => new Date(ms).toISOString();
const unlocked = { licenceLocked: async () => false };

const unclear = () => new Error("Network connection lost.");
const refusal = () => Object.assign(new Error("Sender address not allowed"), { code: "E_SENDER_NOT_VERIFIED" });

/** A mailbox with one message (`m1`) whose send ended without a clear answer. */
async function withUnconfirmed(ids: string[] = ["m1"]) {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const box = mailboxSqlite();
	const kv = new Map<string, unknown>();
	Object.assign(box.ctx.storage, {
		get: async (k: string) => kv.get(k),
		put: async (k: string, v: unknown) => void kv.set(k, v),
		delete: async (k: string) => kv.delete(k),
	});
	for (const id of ids) {
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES (?, 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>Attached.</p>', ?, ?)`,
			)
			.run(id, iso(Date.now()), `${id}@example.com`, id);
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES (?, ?, 'pending')`).run(id, iso(Date.now() - MIN));
	}
	const failing = envWith(async () => {
		throw unclear();
	});
	await processDueScheduledSends(box.ctx, failing.env, { now: new Date(), ...unlocked });
	const row = (id = "m1") =>
		box.db
			.prepare(
				`SELECT s.status, s.attempts, s.last_error, e.folder_id, e.delivery_status, e.delivery_error
				   FROM emails e LEFT JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = ?`,
			)
			.get(id) as { status: string; attempts: number; last_error: string | null; folder_id: string; delivery_status: string | null; delivery_error: string | null };
	expect(row().status).toBe("unconfirmed");
	return { ...box, row, firstAttempts: failing.handedOver };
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

describe("the count the notice is driven by", () => {
	it("is the number of sends still waiting for a person, and is part of the state poll's tag", async () => {
		const s = await withUnconfirmed(["m1", "m2", "m3"]);
		expect(countUnconfirmedSends(s.ctx)).toBe(3);
		markUnconfirmedSent(s.ctx, "m2");
		expect(countUnconfirmedSends(s.ctx)).toBe(2);

		const base = { version: 7, inboxUnread: 1, inboxUnreadHighPriority: 0 };
		expect(stateEtag({ ...base, sendsUnconfirmed: 2 })).not.toBe(stateEtag({ ...base, sendsUnconfirmed: 1 }));
		// An older object that reports no count reads as none.
		expect(stateEtag(base)).toBe(stateEtag({ ...base, sendsUnconfirmed: 0 }));
	});

	it("is zero on a mailbox with nothing of the kind, and on storage it cannot read", () => {
		const box = mailboxSqlite();
		expect(countUnconfirmedSends(box.ctx)).toBe(0);
		const broken = { storage: { sql: { exec: () => { throw new Error("no such table"); } } } } as unknown as DurableObjectState;
		expect(countUnconfirmedSends(broken)).toBe(0);
	});
});

describe("Send again", () => {
	it("sends the stored message once more and ends the notice", async () => {
		const s = await withUnconfirmed();
		const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "m1", unlocked)).toEqual({ status: "sent" });
		expect(ok.handedOver).toHaveLength(1);
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent", delivery_status: "sent", delivery_error: null, last_error: null });
		expect(countUnconfirmedSends(s.ctx)).toBe(0);
	});

	it("two requests at the same moment (a double click, two devices): one hand-over, the other is told it is dealt with", async () => {
		const s = await withUnconfirmed();
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow = envWith(async () => {
			await gate;
			return { messageId: "<p2@example.com>" };
		});

		const first = sendUnconfirmedAgain(s.ctx, slow.env, "m1", unlocked);
		const second = sendUnconfirmedAgain(s.ctx, slow.env, "m1", unlocked);
		const third = sendUnconfirmedAgain(s.ctx, slow.env, "m1", unlocked);
		// The losers answer while the winner's delivery is still in flight.
		const losers = await Promise.all([second, third]);
		expect(losers).toEqual([
			{ status: "already", current: "sending" },
			{ status: "already", current: "sending" },
		]);
		release();
		expect(await first).toEqual({ status: "sent" });
		expect(slow.handedOver).toHaveLength(1);

		// And a late one, after it is done.
		expect(await sendUnconfirmedAgain(s.ctx, slow.env, "m1", unlocked)).toEqual({ status: "already", current: "sent" });
		expect(slow.handedOver).toHaveLength(1);
	});

	it("both requests held up at the send-cap check, then let go together: still one hand-over", async () => {
		const s = await withUnconfirmed();
		const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
		let open!: () => void;
		const capCheck = new Promise<void>((r) => (open = r));
		const options = {
			...unlocked,
			checkRateLimit: async () => {
				await capCheck;
				return null;
			},
		};
		const a = sendUnconfirmedAgain(s.ctx, ok.env, "m1", options);
		const b = sendUnconfirmedAgain(s.ctx, ok.env, "m1", options);
		open();
		const results = await Promise.all([a, b]);
		expect(results.filter((r) => r?.status === "sent")).toHaveLength(1);
		expect(results.filter((r) => r?.status === "already")).toHaveLength(1);
		expect(ok.handedOver).toHaveLength(1);
	});

	it("the first of two requests ends without a clear answer: the second, made from the same view, does not hand it over again", async () => {
		// Two people see the notice (one attempt so far) and both press Send
		// again. The first try ends unclear, so the message is unconfirmed once
		// more by the time the second request is dealt with.
		const s = await withUnconfirmed();
		const seen = s.row().attempts;
		const bad = envWith(async () => {
			throw unclear();
		});
		let open!: () => void;
		const held = new Promise<void>((r) => (open = r));
		// The second request has passed its first read and waits on the send-cap check.
		const second = sendUnconfirmedAgain(s.ctx, bad.env, "m1", {
			...unlocked,
			expectAttempts: seen,
			checkRateLimit: async () => {
				await held;
				return null;
			},
		});
		expect(await sendUnconfirmedAgain(s.ctx, bad.env, "m1", { ...unlocked, expectAttempts: seen })).toMatchObject({ status: "unconfirmed" });
		open();
		expect(await second).toEqual({ status: "already", current: "unconfirmed" });
		expect(bad.handedOver).toHaveLength(1);

		// And one that arrives later still, from a screen that had not refreshed.
		expect(await sendUnconfirmedAgain(s.ctx, bad.env, "m1", { ...unlocked, expectAttempts: seen })).toEqual({ status: "already", current: "unconfirmed" });
		expect(bad.handedOver).toHaveLength(1);

		// From the refreshed notice it can be sent again: that is a new decision.
		const ok = envWith(async () => ({ messageId: "<p3@example.com>" }));
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "m1", { ...unlocked, expectAttempts: s.row().attempts })).toEqual({ status: "sent" });
		expect(ok.handedOver).toHaveLength(1);
	});

	it("the first of two requests is refused: the second, from the same view, is still told it was dealt with", async () => {
		const s = await withUnconfirmed();
		const seen = s.row().attempts;
		const no = envWith(async () => {
			throw refusal();
		});
		expect(await sendUnconfirmedAgain(s.ctx, no.env, "m1", { ...unlocked, expectAttempts: seen })).toMatchObject({ status: "refused" });
		expect(await sendUnconfirmedAgain(s.ctx, no.env, "m1", { ...unlocked, expectAttempts: seen })).toEqual({ status: "already", current: "unconfirmed" });
		expect(no.handedOver).toHaveLength(1);
	});

	it("no clear answer again: unconfirmed again, with the new reason, and the notice stays", async () => {
		const s = await withUnconfirmed();
		const again = envWith(async () => {
			throw Object.assign(new Error("Internal service error"), { code: "E_INTERNAL_SERVER_ERROR" });
		});
		const result = await sendUnconfirmedAgain(s.ctx, again.env, "m1", unlocked);
		expect(result).toMatchObject({ status: "unconfirmed" });
		expect(s.row()).toMatchObject({ status: "unconfirmed", folder_id: "sent", delivery_status: "queued" });
		expect(s.row().last_error).toMatch(/Internal service error \(E_INTERNAL_SERVER_ERROR\)/);
		expect(countUnconfirmedSends(s.ctx)).toBe(1);
		// Not retried by the app afterwards either.
		await processDueScheduledSends(s.ctx, again.env, { now: new Date(Date.now() + 60 * MIN), ...unlocked });
		expect(again.handedOver).toHaveLength(1);
	});

	it("refused by the provider: nothing went out, it is still unconfirmed, and it is not queued for a retry", async () => {
		const s = await withUnconfirmed();
		const no = envWith(async () => {
			throw refusal();
		});
		const result = await sendUnconfirmedAgain(s.ctx, no.env, "m1", unlocked);
		expect(result).toMatchObject({ status: "refused" });
		expect((result as { error: string }).error).toMatch(/E_SENDER_NOT_VERIFIED/);
		// What became of the first attempt is still not known, and the reason
		// now says that the second try was refused, for whoever looks next.
		expect(s.row()).toMatchObject({ status: "unconfirmed", folder_id: "sent", attempts: 2 });
		expect(s.row().last_error).toMatch(/^Sending it again was refused, so nothing more went out\./);
		expect(s.row().last_error).toMatch(/E_SENDER_NOT_VERIFIED/);
		await processDueScheduledSends(s.ctx, no.env, { now: new Date(Date.now() + 60 * MIN), ...unlocked });
		expect(no.handedOver).toHaveLength(1);
	});

	it("over the send cap, or without a licence: not sent, still unconfirmed", async () => {
		const s = await withUnconfirmed();
		const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "m1", { ...unlocked, checkRateLimit: async () => "Send quota reached" })).toEqual({
			status: "deferred",
			error: "Send quota reached",
		});
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "m1", { licenceLocked: async () => true })).toMatchObject({ status: "deferred" });
		expect(ok.handedOver).toEqual([]);
		expect(s.row().status).toBe("unconfirmed");
	});

	it("only an unconfirmed message can be sent again", async () => {
		const s = await withUnconfirmed();
		const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "nope", unlocked)).toBeNull();
		s.db.prepare(`UPDATE scheduled_sends SET status = 'pending' WHERE email_id = 'm1'`).run();
		expect(await sendUnconfirmedAgain(s.ctx, ok.env, "m1", unlocked)).toEqual({ status: "already", current: "pending" });
		expect(ok.handedOver).toEqual([]);
	});

	it("if the object stops in the middle of it, the notice comes back and nothing is sent by itself", async () => {
		const s = await withUnconfirmed();
		const hung = envWith(() => new Promise(() => {}));
		void sendUnconfirmedAgain(s.ctx, hung.env, "m1", unlocked);
		await vi.waitFor(() => expect(hung.handedOver).toHaveLength(1));
		expect(s.row().status).toBe("sending");
		// Eleven minutes later a run of the alarm settles the abandoned claim.
		const later = envWith(async () => ({ messageId: "<p3@example.com>" }));
		await processDueScheduledSends(s.ctx, later.env, { now: new Date(Date.now() + 11 * MIN), ...unlocked });
		expect(s.row().status).toBe("unconfirmed");
		expect(later.handedOver).toEqual([]);
	});
});

describe("a verdict arrives for a message that was unconfirmed", () => {
	// SES and Resend report later what became of a message. Once they have,
	// it is no longer unknown: no notice, and nothing to send again.
	for (const verdict of ["delivered", "bounced", "sent"] as const) {
		it(`${verdict}: it leaves the count and the list, and Send again refuses`, async () => {
			const s = await withUnconfirmed(["m1", "m2"]);
			s.db.prepare(`UPDATE emails SET delivery_status = ?, delivery_error = NULL WHERE id = 'm1'`).run(verdict);

			expect(countUnconfirmedSends(s.ctx)).toBe(1);
			expect(listUnconfirmedSends(s.ctx).map((r) => r.email_id)).toEqual(["m2"]);

			const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
			const result = await sendUnconfirmedAgain(s.ctx, ok.env, "m1", unlocked);
			expect(result).toEqual({ status: "already", current: "sent" });
			expect(ok.handedOver).toEqual([]);
			expect(s.row("m1").status).toBe("sent");
		});
	}

	it("the schedule entry follows the verdict when the ledger settles the message", async () => {
		const s = await withUnconfirmed();
		s.db
			.prepare(`INSERT INTO delivery_events (email_id, event_type, source, occurred_at) VALUES ('m1', 'delivered', 'ses', ?)`)
			.run(iso(Date.now()));
		recomputeDeliveryStatus(s.ctx, "m1");
		expect(s.row()).toMatchObject({ status: "sent", delivery_status: "delivered" });
		expect(countUnconfirmedSends(s.ctx)).toBe(0);
	});

	it("a failed verdict settles it as failed, and a message still without a verdict is left alone", async () => {
		const s = await withUnconfirmed(["m1", "m2"]);
		s.db.prepare(`UPDATE emails SET delivery_status = 'failed' WHERE id = 'm1'`).run();
		settleUnconfirmedFromVerdict(s.ctx, "m1");
		settleUnconfirmedFromVerdict(s.ctx, "m2");
		expect(s.row("m1").status).toBe("failed");
		expect(s.row("m2").status).toBe("unconfirmed");
	});

	it("an interrupted delivery that the provider had already reported is not put up as unknown", async () => {
		const box = mailboxSqlite();
		Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id, delivery_status)
				 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'm1@example.com', 'm1', 'delivered')`,
			)
			.run(iso(Date.now()));
		// Claimed twenty minutes ago by an object that then stopped.
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'sending')`).run(iso(Date.now() - 20 * MIN));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const none = envWith(async () => ({ messageId: "<x@example.com>" }));
		await processDueScheduledSends(box.ctx, none.env, { now: new Date(), ...unlocked });
		expect(box.db.prepare(`SELECT status FROM scheduled_sends WHERE email_id = 'm1'`).get()).toEqual({ status: "sent" });
		expect(countUnconfirmedSends(box.ctx)).toBe(0);
		expect(none.handedOver).toEqual([]);
	});
});

describe("a slow first delivery comes through after Send again was pressed", () => {
	async function slowFirstThenAgain(second: "refused" | "unclear") {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const box = mailboxSqlite();
		Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'm1@example.com', 'm1')`,
			)
			.run(iso(Date.now()));
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(Date.now() - MIN));
		const row = () => box.db.prepare(`SELECT s.status, e.delivery_status FROM emails e JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = 'm1'`).get() as { status: string; delivery_status: string | null };

		// Attempt A hangs; eleven minutes on its claim is settled as unconfirmed.
		let releaseA!: () => void;
		const gateA = new Promise<void>((r) => (releaseA = r));
		const a = envWith(async () => {
			await gateA;
			return { messageId: "<a@example.com>" };
		});
		const first = processDueScheduledSends(box.ctx, a.env, { now: new Date(), ...unlocked });
		await vi.waitFor(() => expect(a.handedOver).toHaveLength(1));
		const idle = envWith(async () => ({ messageId: "<idle@example.com>" }));
		await processDueScheduledSends(box.ctx, idle.env, { now: new Date(Date.now() + 11 * MIN), ...unlocked });
		expect(row().status).toBe("unconfirmed");

		// A person presses Send again (attempt B), which is slow too.
		let releaseB!: () => void;
		const gateB = new Promise<void>((r) => (releaseB = r));
		const b = envWith(async () => {
			await gateB;
			throw second === "refused" ? refusal() : unclear();
		});
		const again = sendUnconfirmedAgain(box.ctx, b.env, "m1", unlocked);
		await vi.waitFor(() => expect(b.handedOver).toHaveLength(1));

		// A is accepted after all; then B ends badly.
		releaseA();
		await first;
		expect(row().delivery_status).toBe("sent");
		releaseB();
		await again;
		return { row, box };
	}

	for (const second of ["refused", "unclear"] as const) {
		it(`the second attempt is then ${second}: the acceptance stands, and there is no notice`, async () => {
			const { row, box } = await slowFirstThenAgain(second);
			expect(row()).toEqual({ status: "sent", delivery_status: "sent" });
			expect(countUnconfirmedSends(box.ctx)).toBe(0);
		});
	}

	it("the second attempt has its result by then: it stands, with its id, so later reports still find the message", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const status of ["sent", "delivered", "bounced"]) {
			const box = mailboxSqlite();
			Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
			box.db
				.prepare(
					`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
					 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'm1@example.com', 'm1')`,
				)
				.run(iso(Date.now()));
			box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(Date.now() - MIN));
			let releaseA!: () => void;
			const gateA = new Promise<void>((r) => (releaseA = r));
			const a = envWith(async () => (await gateA, { messageId: "<a@example.com>" }));
			const first = processDueScheduledSends(box.ctx, a.env, { now: new Date(), ...unlocked });
			await vi.waitFor(() => expect(a.handedOver).toHaveLength(1));
			await processDueScheduledSends(box.ctx, a.env, { now: new Date(Date.now() + 11 * MIN), ...unlocked });
			const b = envWith(async () => ({ messageId: "<b@example.com>" }));
			await new Promise((r) => setTimeout(r, 2));
			expect(await sendUnconfirmedAgain(box.ctx, b.env, "m1", unlocked)).toEqual({ status: "sent" });
			box.db.prepare(`UPDATE emails SET delivery_status = ? WHERE id = 'm1'`).run(status);
			const now = () => box.db.prepare(`SELECT e.delivery_status, e.message_id, e.date, s.status, s.attempts FROM emails e JOIN scheduled_sends s ON s.email_id = e.id`).get();
			const before = now();

			releaseA();
			await first;
			expect(now()).toEqual(before);
			expect(before).toMatchObject({ delivery_status: status, status: "sent" });
		}
	});
});

describe("the provider reports the message while it is still being handed over", () => {
	// The report names the message by the tag the hand-over carried (its id);
	// the provider's own id is not known here until the hand-over answers.
	const report = (type: "sent" | "delivered" | "bounced" | "failed", key: string) => ({
		type,
		source: "ses" as const,
		providerId: "ses-0001",
		sendTag: "m1",
		recipient: "grace@example.org",
		occurredAt: iso(Date.now()),
		dedupeKey: key,
	});

	function handingOver(end: "unclear" | "accepted") {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const box = mailboxSqlite();
		Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'm1@example.com', 'm1')`,
			)
			.run(iso(Date.now()));
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(Date.now() - MIN));
		const row = () =>
			box.db
				.prepare(`SELECT s.status, e.delivery_status, e.folder_id FROM emails e JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = 'm1'`)
				.get() as { status: string; delivery_status: string | null; folder_id: string };
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const first = envWith(async () => {
			await gate;
			if (end === "unclear") throw unclear();
			return { messageId: "<a@example.com>" };
		});
		return { box, row, first, release };
	}

	it("the hand-over then ends without a clear answer: the report stands, no notice, nothing to send again", async () => {
		const s = handingOver("unclear");
		const run = processDueScheduledSends(s.box.ctx, s.first.env, { now: new Date(), ...unlocked });
		await vi.waitFor(() => expect(s.first.handedOver).toHaveLength(1));
		expect(s.row()).toMatchObject({ status: "sending", folder_id: "scheduled" });

		// The provider says it delivered the message; its answer to us is still out.
		expect(applyProviderEvents(s.box.ctx, [report("delivered", "ses:d1")])).toMatchObject({ matched: 1, applied: 1 });
		expect(s.row().delivery_status).toBe("delivered");

		s.release();
		await run;
		expect(s.row()).toEqual({ status: "sent", delivery_status: "delivered", folder_id: "sent" });
		expect(countUnconfirmedSends(s.box.ctx)).toBe(0);
		expect(listUnconfirmedSends(s.box.ctx)).toEqual([]);

		// Nobody is offered Send again, and asking for it hands nothing over.
		const again = envWith(async () => ({ messageId: "<b@example.com>" }));
		expect((await sendUnconfirmedAgain(s.box.ctx, again.env, "m1", unlocked)).status).not.toBe("sent");
		expect(again.handedOver).toEqual([]);
		expect(s.first.handedOver).toHaveLength(1);
	});

	it("a direct send: a report that came before the unclear answer settles it, and no program is told that it is unknown", async () => {
		for (const type of ["sent", "delivered", "bounced"] as const) {
			const box = mailboxSqlite();
			box.db
				.prepare(
					`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id, delivery_status)
					 VALUES ('m1', 'sent', 'Invoice 42', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'm1@example.com', 'm1', 'queued')`,
				)
				.run(iso(Date.now()));
			expect(applyProviderEvents(box.ctx, [report(type, `ses:${type}`)]).matched).toBe(1);
			recordDelivery(box.ctx, "m1", { error: "It is not known whether this message was sent.", unconfirmed: true });
			expect(box.db.prepare(`SELECT delivery_status FROM emails`).get()).toEqual({ delivery_status: type });
			expect(box.db.prepare(`SELECT COUNT(*) AS n FROM delivery_events WHERE error_cause = 'unconfirmed'`).get()).toEqual({ n: 0 });
		}
	});

	it("only an acceptance was reported: still sent, not unknown", async () => {
		const s = handingOver("unclear");
		const run = processDueScheduledSends(s.box.ctx, s.first.env, { now: new Date(), ...unlocked });
		await vi.waitFor(() => expect(s.first.handedOver).toHaveLength(1));
		expect(applyProviderEvents(s.box.ctx, [report("sent", "ses:s1")]).matched).toBe(1);
		s.release();
		await run;
		expect(s.row()).toEqual({ status: "sent", delivery_status: "sent", folder_id: "sent" });
		expect(countUnconfirmedSends(s.box.ctx)).toBe(0);
	});

	it("the hand-over then answers normally: sent as usual, and the report is in the delivery record", async () => {
		const s = handingOver("accepted");
		const run = processDueScheduledSends(s.box.ctx, s.first.env, { now: new Date(), ...unlocked });
		await vi.waitFor(() => expect(s.first.handedOver).toHaveLength(1));
		expect(applyProviderEvents(s.box.ctx, [report("delivered", "ses:d1")]).matched).toBe(1);
		s.release();
		await run;
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent" });
		expect(countUnconfirmedSends(s.box.ctx)).toBe(0);
		const recorded = s.box.db.prepare(`SELECT event_type FROM delivery_events WHERE email_id = 'm1' ORDER BY id`).all() as { event_type: string }[];
		expect(recorded.map((r) => r.event_type)).toContain("delivered");
	});

	it("a bounce or a rejection is an answer too: never unknown, nothing to send again", async () => {
		for (const [type, status, delivery] of [["bounced", "sent", "bounced"], ["failed", "failed", "failed"]] as const) {
			const s = handingOver("unclear");
			const run = processDueScheduledSends(s.box.ctx, s.first.env, { now: new Date(), ...unlocked });
			await vi.waitFor(() => expect(s.first.handedOver).toHaveLength(1));
			applyProviderEvents(s.box.ctx, [report(type, `ses:${type}`)]);
			s.release();
			await run;
			expect(s.row()).toEqual({ status, delivery_status: delivery, folder_id: "sent" });
			expect(countUnconfirmedSends(s.box.ctx)).toBe(0);
			// And programs are not told that it is unknown.
			const recorded = s.box.db.prepare(`SELECT error_cause FROM delivery_events WHERE email_id = 'm1'`).all() as { error_cause: string | null }[];
			expect(recorded.map((r) => r.error_cause)).not.toContain("unconfirmed");
			await processDueScheduledSends(s.box.ctx, s.first.env, { now: new Date(Date.now() + 60 * MIN), ...unlocked });
			expect(s.first.handedOver).toHaveLength(1);
		}
	});

	it("the first attempt is reported while Send again is being refused: settled, not unknown again", async () => {
		const s = await withUnconfirmed();
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const second = envWith(async () => {
			await gate;
			throw refusal();
		});
		const run = sendUnconfirmedAgain(s.ctx, second.env, "m1", unlocked);
		await vi.waitFor(() => expect(second.handedOver).toHaveLength(1));
		applyProviderEvents(s.ctx, [report("bounced", "ses:b1")]);
		release();
		// Not "Message sent": this try was refused, and the report is about the first.
		expect((await run).status).toBe("already");
		expect(s.row()).toMatchObject({ status: "sent", delivery_status: "bounced" });
	});

	it("a complaint alone ends the notice: only someone who got the message can complain", async () => {
		const s = await withUnconfirmed();
		applyProviderEvents(s.ctx, [{ ...report("sent", "ses:c1"), type: "complained" }]);
		expect(s.row()).toMatchObject({ status: "sent", delivery_status: "sent" });
		expect(countUnconfirmedSends(s.ctx)).toBe(0);
	});

	it("the object stopped mid hand-over: a report by tag is kept, and the sweep settles it as sent", async () => {
		const s = handingOver("unclear");
		// Claimed twenty minutes ago by an object that then stopped.
		s.box.db.prepare(`UPDATE scheduled_sends SET status = 'sending', send_at = ? WHERE email_id = 'm1'`).run(iso(Date.now() - 20 * MIN));
		expect(applyProviderEvents(s.box.ctx, [report("delivered", "ses:d1")]).matched).toBe(1);
		const none = envWith(async () => ({ messageId: "<x@example.com>" }));
		await processDueScheduledSends(s.box.ctx, none.env, { now: new Date(), ...unlocked });
		expect(s.row()).toEqual({ status: "sent", delivery_status: "delivered", folder_id: "sent" });
		expect(countUnconfirmedSends(s.box.ctx)).toBe(0);
		expect(none.handedOver).toEqual([]);
	});

	it("a tag is still not matched to a send that has not started, or to mail that came in", async () => {
		const s = handingOver("unclear");
		// Waiting for its time (or for Undo): nothing has gone to the provider.
		expect(applyProviderEvents(s.box.ctx, [report("delivered", "ses:early")])).toMatchObject({ matched: 0, applied: 0 });
		expect(s.row()).toMatchObject({ status: "pending", delivery_status: null });

		s.box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES ('in1', 'inbox', 'Hello', 'grace@example.org', 'ada@example.com', ?, '<p>x</p>', 'in1@example.org', 'in1')`,
			)
			.run(iso(Date.now()));
		expect(applyProviderEvents(s.box.ctx, [{ ...report("delivered", "ses:in"), sendTag: "in1" }]).matched).toBe(0);
	});
});

describe("a send that is not scheduled (the undo window off, a reply, the API)", () => {
	it("an unclear answer from the provider is recorded as not known, not as failed", async () => {
		const recorded: unknown[] = [];
		const stub = { recordDelivery: async (_id: string, outcome: unknown) => void recorded.push(outcome) };
		// What Cloudflare's transport throws when its binding drops the connection.
		await recordDeliveryOutcome(stub as never, "m1", { thrown: markHandedOver(new Error("Network connection lost.")) });
		// A clear refusal, and a failure before the provider was called, are failures as before.
		await recordDeliveryOutcome(stub as never, "m2", { thrown: markHandedOver(refusal()) });
		await recordDeliveryOutcome(stub as never, "m3", { thrown: new Error("Network connection lost.") });
		expect(recorded.map((o) => (o as { unconfirmed?: boolean }).unconfirmed === true)).toEqual([true, false, false]);
		// Not "try sending again": that is the one thing nobody should do.
		await recordDeliveryOutcome(stub as never, "m4", { thrown: markHandedOver(Object.assign(new Error("Internal service error"), { code: "E_INTERNAL_SERVER_ERROR" })) });
		expect(recorded.at(-1)).toMatchObject({ error: expect.not.stringMatching(/try sending again/i) });
		expect(recorded.at(-1)).toMatchObject({ error: expect.stringMatching(/^It is not known whether this message was sent/) });
	});
});

describe("an unclear send without a schedule entry (from a phone, the API, or released from approval)", () => {
	/** A message that was just stored in Sent and handed over. */
	function justSent() {
		const box = mailboxSqlite();
		Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id, delivery_status)
				 VALUES ('p1', 'sent', 'From my phone', 'ada@example.com', 'grace@example.org', ?, '<p>x</p>', 'p1@example.com', 'p1', 'queued')`,
			)
			.run(iso(Date.now()));
		return box;
	}
	const reason = "It is not known whether this message was sent, so it was not tried again. The sending service gave no answer.";

	it("waits for a person like a scheduled one: counted, listed, and sent again only when asked", async () => {
		const box = justSent();
		recordDelivery(box.ctx, "p1", { error: reason, unconfirmed: true });
		// Told a second time, it is still one.
		recordDelivery(box.ctx, "p1", { error: reason, unconfirmed: true });
		expect(countUnconfirmedSends(box.ctx)).toBe(1);
		expect(listUnconfirmedSends(box.ctx)).toEqual([expect.objectContaining({ email_id: "p1", subject: "From my phone", attempts: 1, last_error: reason })]);

		const ok = envWith(async () => ({ messageId: "<p2@example.com>" }));
		await processDueScheduledSends(box.ctx, ok.env, { now: new Date(Date.now() + 60 * MIN), ...unlocked });
		expect(ok.handedOver).toEqual([]);
		expect(await sendUnconfirmedAgain(box.ctx, ok.env, "p1", { ...unlocked, expectAttempts: 1 })).toMatchObject({ status: "sent" });
		expect(ok.handedOver).toHaveLength(1);
		expect(countUnconfirmedSends(box.ctx)).toBe(0);
	});

	it("sent again, it is the message as it was: plain text stays plain, without tracking, and a sequence step stays bulk mail", async () => {
		const sentAgain = async (body: string, headers: object[] = []) => {
			const box = justSent();
			box.db.prepare(`UPDATE emails SET body = ?, raw_headers = ? WHERE id = 'p1'`).run(body, JSON.stringify([{ key: "from", value: "Ada <ada@example.com>" }, ...headers]));
			recordDelivery(box.ctx, "p1", { error: reason, unconfirmed: true });
			expect(box.db.prepare(`SELECT track FROM scheduled_sends WHERE email_id = 'p1'`).get()).toMatchObject({ track: 0 });
			const messages: Record<string, unknown>[] = [];
			const env = { EMAIL: { send: async (m: Record<string, unknown>) => (messages.push(m), { messageId: "<again@example.com>" }) }, BUCKET: { get: async () => null } } as unknown as Env;
			await sendUnconfirmedAgain(box.ctx, env, "p1", unlocked);
			return messages[0]!;
		};
		const plain = await sentAgain("Hello <Grace>,\n\nfirst line\nsecond line");
		expect(plain).toMatchObject({ text: "Hello <Grace>,\n\nfirst line\nsecond line", from: { email: "ada@example.com", name: "Ada" } });
		expect(plain.html).toBeUndefined();

		const step = await sentAgain("<p>Step one</p>", [
			{ key: "list-unsubscribe", value: "<https://mail.example.com/u/1>" },
			{ key: "list-unsubscribe-post", value: "List-Unsubscribe=One-Click" },
		]);
		expect(step).toMatchObject({ html: expect.stringContaining("Step one"), headers: { "List-Unsubscribe": "<https://mail.example.com/u/1>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
	});

	it("a sequence step isn't sent again to someone who has unsubscribed since; a personal message is", async () => {
		const unsubscribed = { address: "grace@example.org", scope: "global", reason: "unsubscribe", source: "test", createdAt: 1 };
		const AUTH_STORE = { idFromName: (n: string) => n, get: () => ({ findSuppressions: async () => [unsubscribed], isBulkPaused: async () => ({ paused: false, reason: null }) }) };
		const handedOverWith = async (headers: object[]) => {
			const box = justSent();
			box.db.prepare(`UPDATE emails SET raw_headers = ? WHERE id = 'p1'`).run(JSON.stringify(headers));
			recordDelivery(box.ctx, "p1", { error: reason, unconfirmed: true });
			const ok = envWith(async () => ({ messageId: "<again@example.com>" }));
			await sendUnconfirmedAgain(box.ctx, { ...ok.env, AUTH_STORE } as unknown as Env, "p1", unlocked);
			return ok.handedOver.length;
		};
		expect(await handedOverWith([{ key: "list-unsubscribe", value: "<https://mail.example.com/u/1>" }])).toBe(0);
		expect(await handedOverWith([])).toBe(1);
	});

	it("a sequence stays stopped after its unclear step, also once somebody says that it was sent", async () => {
		const box = justSent();
		expect(sequenceHasUnclearStep(box.ctx, "enr-1")).toBe(false);
		recordDelivery(box.ctx, "p1", { error: reason, unconfirmed: true, sequenceEnrollmentId: "enr-1" });
		expect(sequenceHasUnclearStep(box.ctx, "enr-1")).toBe(true);
		expect(markUnconfirmedSent(box.ctx, "p1")).toEqual({ status: "sent" });
		expect(sequenceHasUnclearStep(box.ctx, "enr-1")).toBe(true);
		// Someone else's, or the same person's new one, is not.
		expect(sequenceHasUnclearStep(box.ctx, "enr-2")).toBe(false);
	});

	it("nobody is asked when the provider has already reported it, or about one of many alike", () => {
		const reported = justSent();
		applyProviderEvents(reported.ctx, [{ type: "delivered", source: "ses", providerId: "s1", sendTag: "p1", recipient: "grace@example.org", occurredAt: iso(Date.now()), dedupeKey: "d" }]);
		recordDelivery(reported.ctx, "p1", { error: reason, unconfirmed: true });
		expect(listScheduledSends(reported.ctx)).toEqual([]);

		const bulk = justSent();
		recordDelivery(bulk.ctx, "p1", { error: reason, unconfirmed: true, ask: false });
		expect(listScheduledSends(bulk.ctx)).toEqual([]);
		// It is still marked, and still its own event.
		expect(bulk.db.prepare(`SELECT delivery_status, delivery_error FROM emails WHERE id = 'p1'`).get()).toMatchObject({ delivery_status: "queued", delivery_error: reason });
	});
});

describe("It was sent", () => {
	it("records the message as sent and ends the notice", async () => {
		const s = await withUnconfirmed();
		expect(markUnconfirmedSent(s.ctx, "m1")).toEqual({ status: "sent" });
		expect(s.row()).toMatchObject({ status: "sent", folder_id: "sent", delivery_status: "sent", delivery_error: null, last_error: null });
		expect(countUnconfirmedSends(s.ctx)).toBe(0);
	});

	it("decided on a view that is out of date (someone has tried again since): told it was dealt with", async () => {
		const s = await withUnconfirmed();
		const seen = s.row().attempts;
		const bad = envWith(async () => {
			throw unclear();
		});
		await sendUnconfirmedAgain(s.ctx, bad.env, "m1", { ...unlocked, expectAttempts: seen });
		expect(markUnconfirmedSent(s.ctx, "m1", seen)).toEqual({ status: "already", current: "unconfirmed" });
		expect(markUnconfirmedSent(s.ctx, "m1", s.row().attempts)).toEqual({ status: "sent" });
	});

	it("a second request is told it is dealt with; an unknown message is not found", async () => {
		const s = await withUnconfirmed();
		markUnconfirmedSent(s.ctx, "m1");
		expect(markUnconfirmedSent(s.ctx, "m1")).toEqual({ status: "already", current: "sent" });
		expect(markUnconfirmedSent(s.ctx, "nope")).toBeNull();
	});

	it("cannot overtake a Send again that is in flight", async () => {
		const s = await withUnconfirmed();
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow = envWith(async () => {
			await gate;
			return { messageId: "<p2@example.com>" };
		});
		const again = sendUnconfirmedAgain(s.ctx, slow.env, "m1", unlocked);
		await vi.waitFor(() => expect(slow.handedOver).toHaveLength(1));
		expect(markUnconfirmedSent(s.ctx, "m1")).toEqual({ status: "already", current: "sending" });
		release();
		expect(await again).toEqual({ status: "sent" });
	});

	it("leaves a verdict that arrived meanwhile (a bounce) as it is", async () => {
		const s = await withUnconfirmed();
		s.db.prepare(`UPDATE emails SET delivery_status = 'bounced', delivery_error = '550 no such user' WHERE id = 'm1'`).run();
		markUnconfirmedSent(s.ctx, "m1");
		expect(s.row()).toMatchObject({ status: "sent", delivery_status: "bounced", delivery_error: "550 no such user" });
	});
});

describe("what a program is told", () => {
	it("an unconfirmed send is its own event, never delivery_failed or sent", async () => {
		expect(webhookTypeForLedgerEvent("provider_status", "unconfirmed")).toBe("message.delivery_unconfirmed");
		// A provider state the app does not know is still not an event.
		expect(webhookTypeForLedgerEvent("provider_status", null)).toBeNull();
		expect(webhookTypeForLedgerEvent("provider_status")).toBeNull();
		// The others are as they were.
		expect(webhookTypeForLedgerEvent("failed")).toBe("message.delivery_failed");
		expect(webhookTypeForLedgerEvent("sent")).toBe("message.sent");
		expect(WEBHOOK_EVENT_TYPES).toContain("message.delivery_unconfirmed");
		expect(WEBHOOK_EVENT_LABELS["message.delivery_unconfirmed"].hint).toBe("We don't know if it was sent. Don't send it again automatically.");
	});

	it("the event is sent once, with what the provider answered", async () => {
		const s = await withUnconfirmed();
		const events: { type: string; payload: string }[] = [];
		const all = async () => [...WEBHOOK_EVENT_TYPES];
		await flushLedgerToWebhooks(
			s.ctx,
			"ada@example.com",
			{
				wantedTypes: all,
				enqueue: async (batch) => {
					events.push(...batch);
					return { queued: batch.length };
				},
			},
			all,
		);
		expect(events.map((e) => e.type)).toEqual(["message.delivery_unconfirmed"]);
		const payload = JSON.parse(events[0]!.payload);
		expect(payload.data).toMatchObject({ id: "m1", folder: "sent" });
		expect(payload.data.detail.cause).toBe("unconfirmed");
		expect(payload.data.detail.reason).toMatch(/^It is not known whether this message was sent/);
	});

	it("an endpoint that asked only for failed sends is sent nothing, not even as a failure", async () => {
		const s = await withUnconfirmed();
		const events: { type: string }[] = [];
		// What an endpoint made before this event existed has: failures, not this.
		const wanted = async () => WEBHOOK_EVENT_TYPES.filter((t) => t !== "message.delivery_unconfirmed");
		const sink = {
			wantedTypes: wanted,
			enqueue: async (batch: { type: string }[]) => {
				events.push(...batch);
				return { queued: batch.length };
			},
		};
		await flushLedgerToWebhooks(s.ctx, "ada@example.com", sink, wanted);
		await flushLedgerToWebhooks(s.ctx, "ada@example.com", sink, wanted);
		expect(events).toEqual([]);
	});
});

describe("the words a person sees", () => {
	it("one message gets the sentence, several get a count", () => {
		expect(unconfirmedHeadline(1)).toBe("We don't know if this message was sent. Check with the recipient before you send it again.");
		expect(unconfirmedHeadline(1)).toBe(UNCONFIRMED_SEND_NOTICE);
		expect(unconfirmedHeadline(3)).toBe("We don't know if 3 messages were sent. Check with the recipients before you send them again.");
	});

	it("under the headline, only what the provider answered", async () => {
		const s = await withUnconfirmed();
		expect(unconfirmedReason(s.row().last_error)).toBe("The sending service answered: Network connection lost.");
		// SES and Resend word their own; shown as they are.
		expect(unconfirmedReason("Amazon SES did not confirm the send (E_SES_UNCONFIRMED)")).toBe("Amazon SES did not confirm the send (E_SES_UNCONFIRMED)");
		expect(unconfirmedReason(null)).toBeNull();
	});

	it("a second click that lost is reported as done, not as an error", () => {
		const lost = new Error("This message has already been dealt with.");
		expect(alreadyHandled(lost)).toBe(true);
		expect(unconfirmedActionError(lost, "x")).toBe("This message has already been dealt with.");
		const real = new Error("The message was not sent again: Sender address not allowed (E_SENDER_NOT_VERIFIED)");
		expect(alreadyHandled(real)).toBe(false);
		expect(unconfirmedActionError(real, "x")).toBe(real.message);
		expect(unconfirmedActionError(null, "The message could not be sent again.")).toBe("The message could not be sent again.");
	});

	it("in the list it reads Not confirmed, not Sending", async () => {
		const s = await withUnconfirmed();
		const row = s.row();
		expect(outboundState(row)).toBe("unconfirmed");
		expect(outboundStateLabel("unconfirmed")).toMatch(/^Not confirmed/);
		expect(outboundStatusLine(row, () => "")).toMatch(/^Not confirmed/);
		// A message that really is still on its way reads as before.
		expect(outboundState({ delivery_status: "queued", delivery_error: null })).toBe("queued");
		expect(outboundStatusLine({ delivery_status: "queued" }, () => "")).toMatch(/^Sending/);
	});
});

describe("through Resend: the report is faster than the answer to the hand-over", () => {
	/** A scheduled message on a domain that sends through Resend; its answer waits until released. */
	async function throughResend(answers: ((n: number) => Response)[]) {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const box = mailboxSqlite();
		Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES ('m1', 'scheduled', 'Invoice 42', 'ada@resend.example', 'grace@example.org', ?, '<p>x</p>', 'm1@resend.example', 'm1')`,
			)
			.run(iso(Date.now()));
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES ('m1', ?, 'pending')`).run(iso(Date.now() - MIN));
		const resendKeyEnc = await sealResendKey("re_test_key_000000000000", AUTH_SECRET, "resend.example");
		invalidateTransportCache();
		mailTransportDeps.store = () => ({
			getOrInitMeta: async () => "x",
			getDomainSending: async () => ({ hostname: "resend.example", provider: "resend", resendKeyEnc, updatedAt: 1 }) as never,
		});
		providerSendDeps.sleep = async () => {};
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		let calls = 0;
		resendTransportDeps.fetchImpl = (async () => {
			calls++;
			if (calls === answers.length) await gate;
			return answers[calls - 1]!(calls);
		}) as never;
		const env = { AUTH_SECRET, BUCKET: { get: async () => null }, EMAIL: { send: async () => { throw new Error("not Cloudflare"); } } } as unknown as Env;
		const row = () =>
			box.db
				.prepare(`SELECT s.status, e.delivery_status, e.folder_id, e.message_id FROM emails e JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = 'm1'`)
				.get() as { status: string; delivery_status: string | null; folder_id: string; message_id: string };
		const run = processDueScheduledSends(box.ctx, env, { now: new Date(), ...unlocked });
		await vi.waitFor(() => expect(calls).toBe(answers.length));
		return { ...box, row, calls: () => calls, finish: async () => { release(); await run; } };
	}
	const accepted = () => Response.json({ id: "re-1" });
	const report = (type: "delivered" | "bounced", messageIdHeader: string | null = null) => ({
		type,
		source: "resend" as const,
		providerId: "re-1",
		sendTag: "m1",
		messageIdHeader,
		recipient: "grace@example.org",
		occurredAt: iso(Date.now()),
		dedupeKey: `resend:${type}`,
	});
	afterEach(() => {
		mailTransportDeps.store = undefined;
		resendTransportDeps.fetchImpl = undefined;
		invalidateTransportCache();
	});

	it("a bounce stays a bounce when the answer then says accepted, and the real Message-ID is kept", async () => {
		// The first try is accepted, but its answer is lost; the next one repeats it.
		const s = await throughResend([() => new Response("", { status: 503 }), accepted]);
		expect(applyProviderEvents(s.ctx, [report("bounced", "<real-id@resend.dev>")]).matched).toBe(1);
		await s.finish();
		expect(s.row()).toEqual({ status: "sent", delivery_status: "bounced", folder_id: "sent", message_id: "real-id@resend.dev" });
	});

	it("without a report, the answer's own id stands in as before", async () => {
		const s = await throughResend([accepted]);
		await s.finish();
		expect(s.row()).toEqual({ status: "sent", delivery_status: "sent", folder_id: "sent", message_id: "re-1" });
	});

	it("a report about an earlier attempt does not speak for this one", async () => {
		const s = await throughResend([accepted]);
		s.db
			.prepare(
				`INSERT INTO delivery_events (email_id, event_type, source, provider_message_id, occurred_at, dedupe_key)
				 VALUES ('m1', 'bounced', 'resend', 're-0', ?, 'old')`,
			)
			.run(iso(Date.now() - MIN));
		await s.finish();
		expect(s.row().delivery_status).toBe("sent");
	});

	it("a lost answer followed by a refusal is unknown, not refused: it is never sent again by itself", async () => {
		const s = await throughResend([() => new Response("", { status: 503 }), () => Response.json({ name: "daily_quota_exceeded", message: "Quota" }, { status: 429 })]);
		await s.finish();
		expect(s.row()).toMatchObject({ status: "unconfirmed", delivery_status: "queued", folder_id: "sent" });
	});

	it("told to slow down each time: not sent, and tried again later", async () => {
		const slow = () => Response.json({ name: "rate_limit_exceeded" }, { status: 429 });
		const s = await throughResend([slow, slow, slow]);
		await s.finish();
		expect(s.row()).toMatchObject({ status: "pending", folder_id: "scheduled", delivery_status: null });
	});
});
