/**
 * Setting the mailbox's alarm (workers/durableObject/alarm.ts): an alarm
 * recorded in the past that never ran is replaced, so a mailbox cannot be
 * left doing no timed work; everything else keeps the "earliest wins" rule.
 * Checked on the rule itself and through each place that sets the alarm.
 */

import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ALARM_RESCUE_KEY,
	RESCUE_MAX_WAIT_MS,
	STALE_ALARM_MS,
	STALE_ALARM_RERUN_MS,
	alarmRunCompleted,
	alarmTimeToSet,
	armAlarm,
	checkAlarmAtStart,
	rescueWaitMs,
} from "../workers/durableObject/alarm";
import { APP_VERSION } from "../shared/app-version";
import { scheduleNextAlarm } from "../workers/durableObject/features";
import { armAlarmAt } from "../workers/durableObject/summaries";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const MIN = 60_000;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Key-value storage for a fake that has none. */
function withKv<T extends DurableObjectState>(ctx: T) {
	const kv = new Map<string, unknown>();
	Object.assign(ctx.storage, {
		get: async (k: string) => kv.get(k),
		put: async (k: string, v: unknown) => void kv.set(k, v),
		delete: async (k: string) => kv.delete(k),
	});
	return kv;
}

function slot(initial: number | null) {
	let alarm = initial;
	const sets: number[] = [];
	const ctx = {
		storage: {
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => {
				alarm = at;
				sets.push(at);
			},
		},
	} as unknown as DurableObjectState;
	const kv = withKv(ctx);
	return { ctx, kv, get: () => alarm, set: (at: number | null) => void (alarm = at), sets };
}

describe("alarmTimeToSet", () => {
	it("sets the alarm when none is recorded", () => {
		expect(alarmTimeToSet(null, NOW + 10 * MIN, NOW)).toBe(NOW + 10 * MIN);
	});

	it("replaces an alarm recorded well in the past", () => {
		const stale = NOW - STALE_ALARM_MS - 1;
		expect(alarmTimeToSet(stale, NOW + 1000, NOW)).toBe(NOW + 1000);
	});

	it("runs soon after a stale alarm even when the caller asked for a later time", () => {
		// The stale alarm had work waiting; a snooze due tomorrow must not delay it.
		const stale = NOW - 3 * 60 * MIN;
		expect(alarmTimeToSet(stale, NOW + 24 * 60 * MIN, NOW)).toBe(NOW + STALE_ALARM_RERUN_MS);
	});

	it("leaves an alarm that is only a little late, or being retried", () => {
		expect(alarmTimeToSet(NOW - MIN, NOW + 1000, NOW)).toBeNull();
		expect(alarmTimeToSet(NOW - STALE_ALARM_MS, NOW + 1000, NOW)).toBeNull();
	});

	it("keeps a future alarm that is earlier than the request", () => {
		expect(alarmTimeToSet(NOW + MIN, NOW + 10 * MIN, NOW)).toBeNull();
	});

	it("replaces a future alarm with an earlier request", () => {
		expect(alarmTimeToSet(NOW + 10 * MIN, NOW + MIN, NOW)).toBe(NOW + MIN);
	});

	it("keeps a future alarm at exactly the requested time", () => {
		expect(alarmTimeToSet(NOW + MIN, NOW + MIN, NOW)).toBeNull();
	});

	it("while rescues are being spaced out, replaces an overdue alarm with one for when the next rescue is due", () => {
		const due = NOW + 15 * MIN;
		// A caller that wants a later time: the overdue work comes first, at its turn.
		expect(alarmTimeToSet(NOW - 20 * MIN, NOW + 24 * 60 * MIN, NOW, due)).toBe(due + STALE_ALARM_RERUN_MS);
		// A caller scheduling new work for sooner is not held back.
		expect(alarmTimeToSet(NOW - 20 * MIN, NOW + 30_000, NOW, due)).toBe(NOW + 30_000);
		// The ordinary rule is not affected.
		expect(alarmTimeToSet(null, NOW + 1000, NOW, due)).toBe(NOW + 1000);
		expect(alarmTimeToSet(NOW + 10 * MIN, NOW + MIN, NOW, due)).toBe(NOW + MIN);
	});
});

describe("rescueWaitMs", () => {
	it("is nothing for the first rescue, then 5, 10, 20 minutes, up to six hours", () => {
		expect(rescueWaitMs(0)).toBe(0);
		expect([1, 2, 3, 4].map(rescueWaitMs)).toEqual([5 * MIN, 10 * MIN, 20 * MIN, 40 * MIN]);
		expect(rescueWaitMs(7)).toBe(320 * MIN);
		expect(rescueWaitMs(8)).toBe(RESCUE_MAX_WAIT_MS);
		expect(rescueWaitMs(500)).toBe(RESCUE_MAX_WAIT_MS);
	});
});

describe("armAlarm", () => {
	it("replaces a past alarm and says so in the log", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 45 * MIN);
		await armAlarm(s.ctx, NOW + 2 * MIN, NOW);
		expect(s.get()).toBe(NOW + STALE_ALARM_RERUN_MS);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("45 min overdue and not delivered"));
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 1, at: NOW, version: APP_VERSION });
	});

	it("the second rescue waits five minutes after the first, the third ten after the second, however often it is asked", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const HOUR = 60 * MIN;
		const s = slot(NOW - 45 * MIN);
		// Every caller here wants a time an hour off (a snooze, say), so each
		// alarm that gets set is a rescue of the overdue one.
		await armAlarm(s.ctx, NOW + HOUR, NOW);
		expect(s.sets).toEqual([NOW + STALE_ALARM_RERUN_MS]);

		// That alarm is not delivered either. It counts as overdue from five
		// minutes after its time; by then the second rescue is allowed at once.
		const t2 = NOW + 6 * MIN;
		for (let t = t2; t < t2 + 100; t++) await armAlarm(s.ctx, t + HOUR, t);
		expect(s.sets).toEqual([NOW + STALE_ALARM_RERUN_MS, t2 + STALE_ALARM_RERUN_MS]);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 2, at: t2, version: APP_VERSION });

		// The third may not run before ten minutes after the second. Asked for
		// at six minutes, it is not skipped: the alarm is set for the moment it
		// is due, once, and asking again changes nothing.
		const t3 = t2 + 6 * MIN + 2000;
		for (let t = t3; t < t3 + 100; t++) await armAlarm(s.ctx, t + HOUR, t);
		expect(s.sets).toHaveLength(3);
		expect(s.sets[2]).toBe(t2 + 10 * MIN + STALE_ALARM_RERUN_MS);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 3, at: t2 + 10 * MIN, version: APP_VERSION });
	});

	it("new work scheduled for sooner than the next rescue runs at its own time and is not counted as a rescue", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// Overdue alarm, and the next rescue is not due for fifteen minutes.
		const s = slot(NOW - 20 * MIN);
		await s.kv.set(ALARM_RESCUE_KEY, { count: 3, at: NOW - 5 * MIN, version: APP_VERSION });
		// Someone presses Send: the undo window ends in thirty seconds.
		await armAlarm(s.ctx, NOW + 30_000, NOW);
		expect(s.get()).toBe(NOW + 30_000);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 3, at: NOW - 5 * MIN, version: APP_VERSION });
	});

	it("a completed run clears the count, so the next rescue is immediate again", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 45 * MIN);
		await armAlarm(s.ctx, NOW + 1000, NOW);
		await armAlarm(s.ctx, NOW + 7 * MIN, NOW + 6 * MIN);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toMatchObject({ count: 2 });

		await alarmRunCompleted(s.ctx);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		// Clearing when there is nothing to clear writes nothing.
		await alarmRunCompleted(s.ctx);

		s.set(NOW + 6 * MIN - 6 * MIN);
		await armAlarm(s.ctx, NOW + 7 * MIN, NOW + 6 * MIN + 1);
		expect(s.sets).toHaveLength(3);
	});

	it("two calls that do not wait for each other keep the earlier time", async () => {
		const s = slot(null);
		const later = armAlarm(s.ctx, NOW + 10_000, NOW);
		const earlier = armAlarm(s.ctx, NOW + 8000, NOW);
		await Promise.all([later, earlier]);
		expect(s.get()).toBe(NOW + 8000);

		// And in the other order, where the second caller must not overwrite.
		const t = slot(null);
		await Promise.all([armAlarm(t.ctx, NOW + 8000, NOW), armAlarm(t.ctx, NOW + 10_000, NOW)]);
		expect(t.get()).toBe(NOW + 8000);
		expect(t.sets).toEqual([NOW + 8000]);
	});

	it("a failed call does not block the ones after it", async () => {
		const s = slot(null);
		const storage = s.ctx.storage as unknown as { getAlarm: () => Promise<number | null> };
		const real = storage.getAlarm;
		storage.getAlarm = async () => {
			throw new Error("storage fault");
		};
		await expect(armAlarm(s.ctx, NOW + 1000, NOW)).rejects.toThrow("storage fault");
		storage.getAlarm = real;
		await armAlarm(s.ctx, NOW + 2000, NOW);
		expect(s.get()).toBe(NOW + 2000);
	});

	it("keeps a future earlier alarm without writing", async () => {
		const s = slot(NOW + MIN);
		await armAlarm(s.ctx, NOW + 10 * MIN, NOW);
		expect(s.get()).toBe(NOW + MIN);
		expect(s.sets).toEqual([]);
	});

	it("replaces a future later alarm with an earlier request", async () => {
		const s = slot(NOW + 10 * MIN);
		await armAlarm(s.ctx, NOW + MIN, NOW);
		expect(s.get()).toBe(NOW + MIN);
	});
});

describe("checkAlarmAtStart (once when the mailbox starts)", () => {
	const never = () => {
		throw new Error("the deadline must not be asked for");
	};

	it("replaces an alarm that is long overdue, to run within a second", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 20 * MIN);
		expect(await checkAlarmAtStart(s.ctx, never, NOW)).toBe("replaced");
		expect(s.get()).toBe(NOW + STALE_ALARM_RERUN_MS);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 1, at: NOW, version: APP_VERSION });
	});

	it("keeps a future alarm and one that is only a little late, without looking for work", async () => {
		for (const recorded of [NOW + MIN, NOW - MIN, NOW - STALE_ALARM_MS]) {
			const s = slot(recorded);
			expect(await checkAlarmAtStart(s.ctx, never, NOW)).toBe("kept");
			expect(s.sets).toEqual([]);
		}
	});

	it("no alarm and nothing waiting: sets nothing", async () => {
		const s = slot(null);
		expect(await checkAlarmAtStart(s.ctx, () => null, NOW)).toBe("kept");
		expect(s.sets).toEqual([]);
	});

	it("no alarm and a deadline that has passed: runs within a second, as a rescue", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(null);
		expect(await checkAlarmAtStart(s.ctx, () => NOW - 30 * MIN, NOW)).toBe("set");
		expect(s.get()).toBe(NOW + STALE_ALARM_RERUN_MS);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 1, at: NOW, version: APP_VERSION });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("no alarm is set"));
	});

	it("no alarm and a deadline still ahead: sets the alarm for it, and that is not a rescue", async () => {
		const s = slot(null);
		expect(await checkAlarmAtStart(s.ctx, () => NOW + 3 * 60 * MIN, NOW)).toBe("set");
		expect(s.get()).toBe(NOW + 3 * 60 * MIN);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
	});

	it("while rescues are being spaced out, sets the alarm for when the next one is due, so the mailbox starts again by itself", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		for (const recorded of [NOW - 20 * MIN, null]) {
			const s = slot(recorded);
			// Three rescues so far, the last five minutes ago: the next is due
			// twenty minutes after it, fifteen minutes from now.
			await s.kv.set(ALARM_RESCUE_KEY, { count: 3, at: NOW - 5 * MIN, version: APP_VERSION });
			await checkAlarmAtStart(s.ctx, () => NOW - MIN, NOW);
			expect(s.sets, String(recorded)).toEqual([NOW + 15 * MIN + STALE_ALARM_RERUN_MS]);
			expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 4, at: NOW + 15 * MIN, version: APP_VERSION });

			// A second start a minute later finds that alarm and leaves it.
			expect(await checkAlarmAtStart(s.ctx, () => NOW - MIN, NOW + MIN)).toBe("kept");
			expect(s.sets).toHaveLength(1);
		}
	});

	it("a stored time far in the future cannot hold a rescue back longer than the longest wait", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 20 * MIN);
		await s.kv.set(ALARM_RESCUE_KEY, { count: 2, at: NOW + 365 * 24 * 60 * MIN, version: APP_VERSION });
		await checkAlarmAtStart(s.ctx, never, NOW);
		expect(s.get()).toBe(NOW + RESCUE_MAX_WAIT_MS + STALE_ALARM_RERUN_MS);
	});

	it("a count kept by another version of the app does not hold a rescue back", async () => {
		// The update may be what fixes the handler, so it gets a try at once.
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 20 * MIN);
		await s.kv.set(ALARM_RESCUE_KEY, { count: 6, at: NOW - MIN, version: "0.0.1" });
		await checkAlarmAtStart(s.ctx, never, NOW);
		expect(s.get()).toBe(NOW + STALE_ALARM_RERUN_MS);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 1, at: NOW, version: APP_VERSION });
	});

	it("after an update, a rescue the earlier version had set for hours ahead runs now", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// Eight rescues under the old version; the ninth is waiting, six hours off.
		const slotAt = NOW + 6 * 60 * MIN;
		const s = slot(slotAt + STALE_ALARM_RERUN_MS);
		await s.kv.set(ALARM_RESCUE_KEY, { count: 8, at: slotAt, version: "0.0.1" });
		expect(await checkAlarmAtStart(s.ctx, never, NOW)).toBe("replaced");
		expect(s.get()).toBe(NOW + STALE_ALARM_RERUN_MS);
		expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 1, at: NOW, version: APP_VERSION });
	});

	it("the same version's waiting rescue, and any other future alarm, are left where they are", async () => {
		const slotAt = NOW + 6 * 60 * MIN;
		const same = slot(slotAt + STALE_ALARM_RERUN_MS);
		await same.kv.set(ALARM_RESCUE_KEY, { count: 8, at: slotAt, version: APP_VERSION });
		expect(await checkAlarmAtStart(same.ctx, never, NOW)).toBe("kept");
		expect(same.sets).toEqual([]);

		// A snooze due tomorrow, with an old count left behind: not a rescue alarm.
		const other = slot(NOW + 24 * 60 * MIN);
		await other.kv.set(ALARM_RESCUE_KEY, { count: 8, at: slotAt, version: "0.0.1" });
		expect(await checkAlarmAtStart(other.ctx, never, NOW)).toBe("kept");
		expect(other.sets).toEqual([]);
	});

	it("a rescue that has not had its turn is not counted again when something else ran first", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		// The fourth rescue was set for fifteen minutes from now. New mail then
		// asked for a nearer alarm; that run failed and the platform cleared it.
		const s = slot(null);
		await s.kv.set(ALARM_RESCUE_KEY, { count: 4, at: NOW + 15 * MIN, version: APP_VERSION });
		// Start after start finds work overdue and no alarm: always the same slot.
		for (let i = 0; i < 5; i++) {
			s.set(null);
			await checkAlarmAtStart(s.ctx, () => NOW - MIN, NOW + i * MIN);
			expect(s.get()).toBe(NOW + 15 * MIN + STALE_ALARM_RERUN_MS);
			expect(s.kv.get(ALARM_RESCUE_KEY)).toEqual({ count: 4, at: NOW + 15 * MIN, version: APP_VERSION });
		}
	});

	it("ignores a stored count it cannot read", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = slot(NOW - 20 * MIN);
		await s.kv.set(ALARM_RESCUE_KEY, "nonsense");
		expect(await checkAlarmAtStart(s.ctx, never, NOW)).toBe("replaced");
	});
});

describe("each place that sets the mailbox alarm", () => {
	it("scheduled sends and snoozes: a stale alarm no longer blocks an overdue send", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { ctx, db, insert, getAlarm } = mailboxSqlite();
		withKv(ctx);
		const id = insert({ folder: "scheduled" });
		db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES (?, ?, 'pending')`).run(id, new Date(Date.now() - 30 * MIN).toISOString());
		// Recorded 20 minutes ago and never delivered.
		await ctx.storage.setAlarm(Date.now() - 20 * MIN);

		const before = Date.now();
		await scheduleNextAlarm(ctx);
		expect(getAlarm()).toBeGreaterThan(before);
		expect(getAlarm()).toBeLessThanOrEqual(Date.now() + STALE_ALARM_RERUN_MS);
	});

	it("scheduled sends and snoozes: a future earlier alarm is kept, a later one replaced", async () => {
		const { ctx, db, insert, getAlarm } = mailboxSqlite();
		const id = insert({ folder: "scheduled" });
		const due = Date.now() + 10 * MIN;
		db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES (?, ?, 'pending')`).run(id, new Date(due).toISOString());

		const sooner = Date.now() + MIN;
		await ctx.storage.setAlarm(sooner);
		await scheduleNextAlarm(ctx);
		expect(getAlarm()).toBe(sooner);

		await ctx.storage.setAlarm(Date.now() + 60 * MIN);
		await scheduleNextAlarm(ctx);
		expect(getAlarm()).toBe(due);
	});

	it("imports and the AI queues: a stale alarm is replaced, and runs soon", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { ctx, getAlarm } = mailboxSqlite();
		withKv(ctx);
		await ctx.storage.setAlarm(Date.now() - 20 * MIN);
		const before = Date.now();
		await armAlarmAt(ctx, Date.now() + 30 * MIN);
		expect(getAlarm()).toBeGreaterThan(before);
		expect(getAlarm()).toBeLessThanOrEqual(Date.now() + STALE_ALARM_RERUN_MS);
	});

	it("imports and the AI queues: earliest still wins among future alarms", async () => {
		const { ctx, getAlarm } = mailboxSqlite();
		const sooner = Date.now() + MIN;
		await ctx.storage.setAlarm(sooner);
		await armAlarmAt(ctx, Date.now() + 30 * MIN);
		expect(getAlarm()).toBe(sooner);

		const soonest = Date.now() + 5000;
		await armAlarmAt(ctx, soonest);
		expect(getAlarm()).toBe(soonest);
	});

	it("no mailbox code reads the alarm to decide by itself", () => {
		// The retention continuation is a private method of the mailbox object,
		// so it is covered here: every setter in this folder goes through alarm.ts.
		const dir = new URL("../workers/durableObject/", import.meta.url);
		const offenders = readdirSync(dir)
			.filter((f) => f.endsWith(".ts") && f !== "alarm.ts")
			.filter((f) => /storage\s*\.\s*(setAlarm|getAlarm)\s*\(/.test(readFileSync(new URL(f, dir), "utf8")));
		expect(offenders).toEqual([]);
	});
});
