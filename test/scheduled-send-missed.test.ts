/**
 * A scheduled message that is found more than a day after its time is not
 * sent: it goes to Drafts with the reason. A mailbox whose timer was stuck
 * for weeks must not deliver its backlog as if nothing had happened, perhaps
 * beside copies the sender has since sent by hand.
 *
 * Holds and retries move the send time forward, so a message that was only
 * held (quota, licence, a failed attempt) is never treated as missed.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { deliveryNotice } from "../app/lib/delivery-notice";
import { describeFailure } from "../app/lib/delivery-timeline";
import { MISSED_SEND_ERROR, isDeliveryProblem, isMissedSendError } from "../shared/send-errors";
import { MISSED_SEND_MS, nextDeadline, processDueScheduledSends, sendScheduledSendNow } from "../workers/durableObject/features";
import { flushLedgerToWebhooks } from "../workers/durableObject/webhook-events";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
/** A time as SQLite's `datetime('now')` writes it, which is what `created_at` holds. */
const sqliteTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

function setup() {
	const box = mailboxSqlite();
	Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
	const sent: unknown[] = [];
	const env = {
		EMAIL: {
			send: async (m: unknown) => {
				sent.push(m);
				return { messageId: `<p-${sent.length}@example.com>` };
			},
		},
		BUCKET: { get: async () => null },
	} as unknown as Env;
	/** Queued an hour before its send time, unless `queuedAt` says otherwise. */
	const add = (id: string, sendAt: number, queuedAt = sendAt - HOUR) => {
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES (?, 'scheduled', 'Hello', 'ada@example.com', 'grace@example.org', ?, '<p>Hello</p>', ?, ?)`,
			)
			.run(id, iso(sendAt), `${id}@example.com`, id);
		box.db
			.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status, created_at) VALUES (?, ?, 'pending', ?)`)
			.run(id, iso(sendAt), sqliteTime(queuedAt));
	};
	const row = (id: string) =>
		box.db
			.prepare(
				`SELECT s.status, s.last_error, e.folder_id, e.delivery_status, e.delivery_error
				   FROM emails e LEFT JOIN scheduled_sends s ON s.email_id = e.id WHERE e.id = ?`,
			)
			.get(id) as { status: string | null; last_error: string | null; folder_id: string; delivery_status: string | null; delivery_error: string | null };
	const process = (now: number, licenceLocked = false) =>
		processDueScheduledSends(box.ctx, env, { now: new Date(now), licenceLocked: async () => licenceLocked });
	return { ...box, sent, add, row, process };
}

describe("a scheduled send found long after its time", () => {
	it("more than a day late: not sent, in Drafts, with the reason on the message", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 7 * 7 * 24 * HOUR);
		await s.process(NOW);

		expect(s.sent).toEqual([]);
		const row = s.row("old");
		expect(row.folder_id).toBe("draft");
		expect(row.status).toBe("failed");
		expect(row.delivery_status).toBe("failed");
		expect(row.delivery_error).toBe(MISSED_SEND_ERROR);
		expect(row.last_error).toBe(MISSED_SEND_ERROR);

		// It is in the delivery history too, once, however often the queue is read.
		await s.process(NOW + HOUR);
		const events = s.db.prepare(`SELECT event_type, source FROM delivery_events WHERE email_id = 'old'`).all();
		expect(events).toEqual([{ event_type: "failed", source: "send" }]);
		expect(s.sent).toEqual([]);
	});

	it("less than a day late: sent as before", async () => {
		const s = setup();
		s.add("late", NOW - MISSED_SEND_MS + 60_000);
		await s.process(NOW);
		expect(s.sent).toHaveLength(1);
		expect(s.row("late")).toMatchObject({ folder_id: "sent", status: "sent" });
	});

	it("exactly at the limit counts as missed", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("edge", NOW - MISSED_SEND_MS);
		await s.process(NOW);
		expect(s.sent).toEqual([]);
		expect(s.row("edge").folder_id).toBe("draft");
	});

	it("only the missed ones are held back; the rest of the batch goes out", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		s.add("recent", NOW - HOUR);
		s.add("future", NOW + HOUR);
		await s.process(NOW);
		expect(s.sent).toHaveLength(1);
		expect(s.row("old").folder_id).toBe("draft");
		expect(s.row("recent")).toMatchObject({ folder_id: "sent", status: "sent" });
		expect(s.row("future")).toMatchObject({ folder_id: "scheduled", status: "pending" });
	});

	it("a message held for three days by the licence check is not missed: it goes out when the hold ends", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const s = setup();
		s.add("held", NOW - 60_000);
		// The alarm keeps running while the licence is locked; each run moves the time on.
		let t = NOW;
		for (; t < NOW + 3 * 24 * HOUR; t += 5 * 60_000) await s.process(t, true);
		expect(s.sent).toEqual([]);
		expect(s.row("held")).toMatchObject({ folder_id: "scheduled", status: "pending" });

		await s.process(t + 5 * 60_000, false);
		expect(s.sent).toHaveLength(1);
		expect(s.row("held")).toMatchObject({ folder_id: "sent", status: "sent" });
	});

	it("is moved to Drafts even while the licence is locked, rather than waiting to be sent late", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		await s.process(NOW, true);
		expect(s.row("old").folder_id).toBe("draft");
		expect(s.sent).toEqual([]);
	});

	it("a message the user had filed elsewhere is flagged all the same, and comes to Drafts", async () => {
		// Archiving or filing a scheduled message does not cancel it. Missed, it
		// must not sit unmarked in a folder nobody looks at for failures.
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE emails SET folder_id = 'archive' WHERE id = 'old'`).run();
		await s.process(NOW);
		expect(s.sent).toEqual([]);
		expect(s.row("old")).toMatchObject({ folder_id: "draft", status: "failed", delivery_status: "failed", delivery_error: MISSED_SEND_ERROR });
	});

	it("a message the user had put in the bin stays there, flagged", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE emails SET folder_id = 'trash' WHERE id = 'old'`).run();
		await s.process(NOW);
		expect(s.sent).toEqual([]);
		expect(s.row("old")).toMatchObject({ folder_id: "trash", status: "failed", delivery_status: "failed", delivery_error: MISSED_SEND_ERROR });
		// Restored from the bin it comes back as a draft, not to Scheduled, where
		// it could be neither cancelled nor sent.
		expect(s.db.prepare(`SELECT trashed_from FROM emails WHERE id = 'old'`).get()).toEqual({ trashed_from: "draft" });
		// The reason does not claim a folder it is not in.
		expect(MISSED_SEND_ERROR).not.toMatch(/Drafts/);
	});

	it("is dated now, so it is at the top of Drafts and not weeks down the list", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 7 * 7 * 24 * HOUR);
		await s.process(NOW);
		expect(s.db.prepare(`SELECT date FROM emails WHERE id = 'old'`).get()).toEqual({ date: iso(NOW) });
	});

	it("keeps the reason an earlier attempt failed for, after the new one", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE scheduled_sends SET attempts = 1, last_error = 'Rate limit exceeded (E_RATE_LIMIT_EXCEEDED)' WHERE email_id = 'old'`).run();
		await s.process(NOW);
		const row = s.row("old");
		expect(row.last_error).toBe(`${MISSED_SEND_ERROR} Before that: Rate limit exceeded (E_RATE_LIMIT_EXCEEDED)`);
		expect(isMissedSendError(row.delivery_error)).toBe(true);
	});

	it("one message that cannot be moved does not hold up the rest of the batch", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const s = setup();
		s.add("stuck", NOW - 4 * 24 * HOUR);
		s.add("old", NOW - 3 * 24 * HOUR);
		s.add("recent", NOW - HOUR);
		// The first missed message's write fails.
		const sql = s.ctx.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => unknown };
		const real = sql.exec.bind(sql);
		sql.exec = (q: string, ...b: unknown[]) => {
			if (/UPDATE scheduled_sends SET status = 'failed'/.test(q) && b.includes("stuck")) throw new Error("disk fault");
			return real(q, ...b);
		};
		await s.process(NOW);
		expect(error).toHaveBeenCalled();
		expect(s.row("old").folder_id).toBe("draft");
		expect(s.row("recent")).toMatchObject({ folder_id: "sent", status: "sent" });
		// Not sent either.
		expect(s.sent).toHaveLength(1);
		expect(s.row("stuck").status).toBe("pending");
	});
});

describe("a message queued with a time already in the past", () => {
	it("is sent, however old the time it was given: it has only just been queued", async () => {
		// A held send approved days after its time, or a client that posts
		// yesterday's date. "In the past" has always meant "now".
		const s = setup();
		s.add("late", NOW - 3 * 24 * HOUR, NOW - 1000);
		await s.process(NOW);
		expect(s.sent).toHaveLength(1);
		expect(s.row("late")).toMatchObject({ folder_id: "sent", status: "sent" });
	});

	it("is still sent when sending starts up to a day after it was queued, and not after that", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("almost", NOW - 3 * 24 * HOUR, NOW - MISSED_SEND_MS + 60_000);
		s.add("over", NOW - 3 * 24 * HOUR, NOW - MISSED_SEND_MS - 60_000);
		await s.process(NOW);
		expect(s.row("almost")).toMatchObject({ folder_id: "sent", status: "sent" });
		expect(s.row("over")).toMatchObject({ folder_id: "draft", status: "failed" });
	});

	it("a row whose queue time cannot be read is judged by its send time alone", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("unknown", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE scheduled_sends SET created_at = 'not a time' WHERE email_id = 'unknown'`).run();
		await s.process(NOW);
		expect(s.sent).toEqual([]);
		expect(s.row("unknown").folder_id).toBe("draft");
	});

	it("the queue time is read whether SQLite wrote it or it was copied in as an ISO time", async () => {
		const s = setup();
		s.add("iso", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE scheduled_sends SET created_at = ? WHERE email_id = 'iso'`).run(iso(NOW - HOUR));
		await s.process(NOW);
		expect(s.row("iso")).toMatchObject({ folder_id: "sent", status: "sent" });
	});
});

describe("Send now at the same moment", () => {
	it("is told the message was not sent, not that it is on its way", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		const env = { EMAIL: { send: async () => ({ messageId: "<p@example.com>" }) }, BUCKET: { get: async () => null } } as unknown as Env;
		// The alarm settles the row while Send now is waiting on the send cap check.
		const result = await sendScheduledSendNow(s.ctx, env, "old", {
			checkRateLimit: async () => {
				await s.process(NOW);
				return null;
			},
		});
		expect(result).toEqual({ status: "already", current: "failed" });
		expect(s.sent).toEqual([]);
	});

	it("is told there is no such queued message when it was cancelled meanwhile", async () => {
		const s = setup();
		s.add("m1", NOW + HOUR);
		const env = { EMAIL: { send: async () => ({ messageId: "<p@example.com>" }) }, BUCKET: { get: async () => null } } as unknown as Env;
		const result = await sendScheduledSendNow(s.ctx, env, "m1", {
			checkRateLimit: async () => {
				s.db.prepare(`DELETE FROM scheduled_sends WHERE email_id = 'm1'`).run();
				return null;
			},
		});
		expect(result).toBeNull();
		expect(s.sent).toEqual([]);
	});
});

describe("the sender is told, the way a failed send is shown", () => {
	it("the message is flagged in the list and gets the banner, like any send that failed", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		await s.process(NOW);
		const row = s.row("old");
		// The list's warning icon and the reading pane's banner both key on this.
		expect(isDeliveryProblem(row.delivery_status)).toBe(true);
		expect(isMissedSendError(row.delivery_error)).toBe(true);
	});

	it("the banner says what happened and offers to open the draft and send it", () => {
		const notice = deliveryNotice({ status: "failed", isDraft: true, error: MISSED_SEND_ERROR });
		expect(notice.title).toBe("Not sent: it was more than a day late");
		expect(notice.body).toMatch(/was not sent and will not go out by itself/);
		expect(notice.body).toMatch(/open it to send it now/);
		expect(notice.action).toBe("Review and send");
		// The body already says it; the stored sentence is not repeated under it.
		expect(notice.detail).toBeNull();
	});

	it("shows the reason an earlier attempt had failed for, when there was one", () => {
		const notice = deliveryNotice({
			status: "failed",
			isDraft: true,
			error: `${MISSED_SEND_ERROR} Before that: Rate limit exceeded (E_RATE_LIMIT_EXCEEDED)`,
		});
		expect(notice.title).toBe("Not sent: it was more than a day late");
		expect(notice.detail).toBe("An earlier attempt had failed: Rate limit exceeded (E_RATE_LIMIT_EXCEEDED)");
	});

	it("does not claim that sending was tried and gave up", () => {
		const notice = deliveryNotice({ status: "failed", isDraft: true, error: MISSED_SEND_ERROR });
		expect(`${notice.title} ${notice.body}`).not.toMatch(/tried|gave up|provider/i);
	});

	it("a shortened copy of the reason is still recognised", () => {
		expect(isMissedSendError(MISSED_SEND_ERROR.slice(0, 70))).toBe(true);
		expect(isMissedSendError("Not sent: the provider refused it")).toBe(false);
		expect(isMissedSendError(null)).toBe(false);
	});

	it("the other banners read as before", () => {
		expect(deliveryNotice({ status: "failed", isDraft: true, error: "Mailbox full (E_DELIVERY_FAILED)" })).toEqual({
			title: "Couldn't be sent",
			body: "We tried several times and gave up. It's saved here as a draft.",
			detail: "Mailbox full (E_DELIVERY_FAILED)",
			action: "Retry",
		});
		expect(deliveryNotice({ status: "failed", isDraft: false, error: null })).toEqual({
			title: "Couldn't be sent",
			body: "The sending provider didn't accept this message, so it wasn't delivered.",
			detail: null,
			action: null,
		});
		expect(deliveryNotice({ status: "bounced", isDraft: false, error: "550 no such user" })).toEqual({
			title: "Delivery failed",
			body: "The receiving server rejected this message.",
			detail: "550 no such user",
			action: null,
		});
	});

	it("the reading pane takes its banner from that function", () => {
		const source = readFileSync(new URL("../app/components/mail/MessageView.tsx", import.meta.url), "utf8");
		expect(source).toContain("deliveryNotice({");
		expect(source).toContain("{deliveryBanner.title}");
		expect(source).toContain("{deliveryBanner.action}");
		expect(source).not.toContain("We tried several times and gave up");
	});

	it("the delivery history gives the reason too", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		await s.process(NOW);
		const event = s.db.prepare(`SELECT * FROM delivery_events WHERE email_id = 'old'`).get() as never;
		expect(describeFailure(event)).toContain(MISSED_SEND_ERROR);
	});
});

describe("a program that scheduled it is told", () => {
	it("a message.delivery_failed event carries the reason, as for any send that failed", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		await s.process(NOW);

		const events: { type: string; payload: string }[] = [];
		const kv = new Map<string, unknown>();
		Object.assign(s.ctx.storage, {
			get: async (k: string) => kv.get(k),
			put: async (k: string, v: unknown) => void kv.set(k, v),
		});
		await flushLedgerToWebhooks(
			s.ctx,
			"ada@example.com",
			{
				wantedTypes: async () => ["message.delivery_failed"],
				enqueue: async (batch) => {
					events.push(...batch);
					return { queued: batch.length };
				},
			},
			async () => ["message.delivery_failed"],
		);
		expect(events).toHaveLength(1);
		expect(events[0]!.type).toBe("message.delivery_failed");
		const payload = JSON.parse(events[0]!.payload);
		expect(payload.data.detail.reason).toBe(MISSED_SEND_ERROR);
		expect(payload.data).toMatchObject({ id: "old", folder: "draft" });
	});
});

describe("the message itself", () => {
	it("keeps its text, recipients and attachments in Drafts", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		s.db.prepare(`UPDATE emails SET cc = 'cc@example.org', bcc = 'bcc@example.org', body = '<p>Quarterly figures attached.</p>', subject = 'Figures' WHERE id = 'old'`).run();
		s.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a1', 'old', 'figures.pdf', 'application/pdf', 48211)`).run();
		s.db.prepare(`INSERT INTO attachments (id, email_id, filename, mimetype, size, content_id, disposition) VALUES ('a2', 'old', 'logo.png', 'image/png', 900, 'logo', 'inline')`).run();
		const before = s.db.prepare(`SELECT subject, sender, recipient, cc, bcc, body, message_id, thread_id FROM emails WHERE id = 'old'`).get();
		const filesBefore = s.db.prepare(`SELECT * FROM attachments WHERE email_id = 'old' ORDER BY id`).all();

		await s.process(NOW);

		expect(s.row("old").folder_id).toBe("draft");
		expect(s.db.prepare(`SELECT subject, sender, recipient, cc, bcc, body, message_id, thread_id FROM emails WHERE id = 'old'`).get()).toEqual(before);
		expect(s.db.prepare(`SELECT * FROM attachments WHERE email_id = 'old' ORDER BY id`).all()).toEqual(filesBefore);
		expect(filesBefore).toHaveLength(2);
	});

	it("never goes out later by itself: no later run takes it, and it asks for no alarm", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = setup();
		s.add("old", NOW - 3 * 24 * HOUR);
		await s.process(NOW);
		// It no longer counts as a deadline, so it sets no alarm.
		expect(nextDeadline(s.ctx)).toBeNull();

		// Every five minutes for a week, and once a year on.
		for (let t = NOW; t < NOW + 7 * 24 * HOUR; t += 5 * 60_000) await s.process(t);
		await s.process(NOW + 365 * 24 * HOUR);
		expect(s.sent).toEqual([]);
		expect(s.row("old")).toMatchObject({ folder_id: "draft", status: "failed" });
	});
});
