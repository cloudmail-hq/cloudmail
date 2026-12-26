/**
 * A real MailboxDO on node:sqlite whose alarm is stuck: recorded for a time
 * in the past and not delivered, or missing while work waits. Before the fix
 * such a mailbox did no timed work again. Now it gets a new alarm when it
 * starts and whenever something is scheduled.
 *
 * What must also hold, and is checked here: an overdue scheduled send goes
 * out exactly once, also beside a slow handler and when the platform delivers
 * the late alarm after all; two things touching the alarm at one moment do
 * not undo each other; and a handler that fails every time cannot make the
 * mailbox run in a loop.
 *
 * The platform's part is played by the storage stand-in below: it runs the
 * handler when the recorded time has come, shows no alarm while a handler
 * runs, keeps the time when the handler throws, and (in `runPlatform`) waits
 * between retries and gives up after the sixth, as the platform does.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			protected ctx: unknown,
			protected env: unknown,
		) {}
	},
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));
vi.mock("../workers/lib/licence", async (orig) => ({
	...(await orig<typeof import("../workers/lib/licence")>()),
	backgroundLocked: async () => false,
}));

import { MailboxDO } from "../workers/durableObject";
import { ALARM_RESCUE_KEY, RESCUE_MAX_WAIT_MS, STALE_ALARM_MS, STALE_ALARM_RERUN_MS, rescueWaitMs } from "../workers/durableObject/alarm";
import { scheduleNextAlarm } from "../workers/durableObject/features";
import { armAlarmAt } from "../workers/durableObject/summaries";
import { toolListScheduled } from "../workers/lib/tools";
import { MISSED_SEND_ERROR } from "../shared/send-errors";

const MIN = 60_000;
const START = Date.UTC(2026, 11, 23, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: START });
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function durableSql(db: DatabaseSync) {
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		const stmt = db.prepare(trimmed);
		const returnsRows = stmt.columns().length > 0;
		let rows: Record<string, unknown>[] = [];
		let written = 0;
		if (returnsRows) {
			rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
		} else if (bindings.length === 0 && /;\s*\S/.test(trimmed)) {
			db.exec(trimmed);
		} else {
			written = Number(stmt.run(...(bindings as never[])).changes);
		}
		const columns = returnsRows ? stmt.columns().map((c) => c.name) : [];
		return {
			toArray: () => rows,
			one: () => rows[0],
			raw: () => {
				const values = rows.map((r) => columns.map((c) => r[c]));
				return Object.assign(values[Symbol.iterator](), { toArray: () => values });
			},
			columnNames: columns,
			rowsRead: rows.length,
			rowsWritten: written,
			[Symbol.iterator]: () => rows[Symbol.iterator](),
		};
	};
	return { exec, databaseSize: 0 };
}

/** One run and six retries, as on the platform. */
const MAX_RUNS = 7;
/** The platform's wait before retry number n (1 to 6) of a failed alarm. */
const retryDelayMs = (n: number) => 2000 * 2 ** (n - 1);

type Send = (message: unknown) => Promise<{ messageId: string }>;

/**
 * Storage that outlives the object, as a Durable Object's does: `start()`
 * makes a new MailboxDO over the same database and alarm.
 */
function makeStorage(options: { send?: Send } = {}) {
	const db = new DatabaseSync(":memory:");
	const kv = new Map<string, unknown>();
	let alarm: number | null = null;
	/** Alarm writes made outside the handler: by a start, or by scheduling. */
	const sets: number[] = [];
	/** Alarm writes the handler made for work it left for later. */
	const handlerSets: number[] = [];
	const sent: unknown[] = [];
	/** The time each counted rescue was set to run from. */
	const rescueTimes: number[] = [];
	const pending: Promise<unknown>[] = [];
	/**
	 * Set by a test to make every run of the handler fail. `handlerThrows`: an
	 * error part-way through that the handler does not catch. `crashes`: the
	 * object dies before the handler has done anything (out of memory, a
	 * limit), which no code in it can catch. `runMs` is how long a run takes
	 * before it fails.
	 */
	const fault = { handlerThrows: false, crashes: false, runMs: 0 };
	/** Set by a test: `getAlarm()` answers a moment later, so other work can run in between. */
	const slow: { getAlarm: boolean; deleteAlarm: Promise<void> | null } = { getAlarm: false, deleteAlarm: null };

	const storage = {
		sql: durableSql(db),
		get: async (k: string) => {
			if (fault.handlerThrows && inHandler) {
				if (fault.runMs) vi.setSystemTime(Date.now() + fault.runMs);
				throw new Error("storage fault");
			}
			return kv.get(k);
		},
		put: async (k: string | Record<string, unknown>, v?: unknown) => {
			if (k === ALARM_RESCUE_KEY) rescueTimes.push((v as { at: number }).at);
			if (typeof k === "string") kv.set(k, v);
			else for (const [a, b] of Object.entries(k)) kv.set(a, b);
		},
		delete: async (k: string) => kv.delete(k),
		transactionSync: <T>(fn: () => T) => fn(),
		transaction: async <T>(fn: () => Promise<T>) => fn(),
		getAlarm: async () => {
			if (slow.getAlarm) await new Promise((r) => setTimeout(r, 0));
			return alarm;
		},
		setAlarm: async (at: number) => {
			alarm = at;
			(inHandler ? handlerSets : sets).push(at);
		},
		deleteAlarm: async () => {
			if (slow.deleteAlarm) await slow.deleteAlarm;
			alarm = null;
		},
	};
	const defaultSend: Send = async () => ({ messageId: `<p-${sent.length}@example.com>` });
	const env = {
		APP_URL: "https://mail.example.com",
		EMAIL: {
			// Counted on entry: a delivery that never returns was still handed over.
			send: async (m: unknown) => {
				sent.push(m);
				return (options.send ?? defaultSend)(m);
			},
		},
		BUCKET: { get: async () => null, head: async () => null, put: async () => ({}), delete: async () => {}, list: async () => ({ objects: [], truncated: false }) },
	};
	const ctx = {
		id: { name: "ada@example.com", toString: () => "ada" },
		storage,
		blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
		getWebSockets: () => [],
	};

	const settle = async () => {
		for (let i = 0; i < 50 && pending.length; i++) await pending.shift();
	};
	/** A new object over the same storage, without waiting for its start-up work. */
	const construct = () => {
		starts++;
		mailbox = new MailboxDO(ctx as never, env as never);
		return mailbox;
	};
	/** A new object over the same storage; waits for its start-up work. */
	const start = async () => {
		construct();
		await settle();
		return mailbox;
	};
	let mailbox: MailboxDO;
	let inHandler = false;
	let runs = 0;
	let lastRunAt = 0;
	let starts = 0;
	/** Failed runs of the alarm recorded for `failed.at`. */
	const failed = { at: -1, runs: 0 };

	/** One run of the handler, as the platform makes it. `keepRecorded` leaves the recorded time visible. */
	const run = async (fired: number, keepRecorded = false): Promise<"ok" | "threw"> => {
		if (!keepRecorded) alarm = null;
		inHandler = true;
		runs++;
		lastRunAt = Date.now();
		try {
			if (fault.crashes) {
				vi.setSystemTime(Date.now() + fault.runMs);
				throw new Error("object reset");
			}
			await mailbox.alarm();
			await settle();
			return "ok";
		} catch {
			// The platform keeps a failed alarm, at its old time, for the retry;
			// unless a new one was set meanwhile.
			if (alarm === null) alarm = fired;
			return "threw";
		} finally {
			inHandler = false;
		}
	};

	/**
	 * Run the alarm handler if its time has come, at once and without the
	 * platform's waits. After seven failed runs of one alarm it is given up
	 * and left recorded.
	 */
	const fire = async (): Promise<"not due" | "given up" | "ok" | "threw"> => {
		if (alarm === null || alarm > Date.now()) return "not due";
		const fired = alarm;
		if (failed.at === fired && failed.runs >= MAX_RUNS) return "given up";
		const outcome = await run(fired);
		if (outcome === "threw") {
			if (failed.at !== fired) Object.assign(failed, { at: fired, runs: 0 });
			failed.runs++;
		}
		return outcome;
	};

	/**
	 * The platform delivers the recorded alarm to an object that is not in
	 * memory: the object starts first, and its start check may set a new alarm
	 * before the handler runs. The handler then runs for the old one all the
	 * same, with the new time still recorded. (When the new time has already
	 * been saved the platform cancels this delivery instead; that is the
	 * ordinary path, one run a second later.)
	 */
	const deliverToStoppedObject = async () => {
		const fired = alarm!;
		await start();
		return run(fired, alarm !== fired);
	};

	/**
	 * The platform's alarm loop with its real waits, for a mailbox whose
	 * handler fails every time and takes `fault.runMs` to do so. Each failure
	 * resets the object, so each retry starts it again. After a run and six
	 * retries of one alarm the platform gives up: `abandon` says whether it
	 * then clears the recorded time (today's runtime) or leaves it (older).
	 * `traffic`, when given, is called every `trafficEveryMs` with whether the
	 * object has to be started first. The object is taken out of memory again
	 * after each request, as an idle one is.
	 */
	const runPlatform = async (opts: {
		forMs: number;
		abandon: "clear" | "leave";
		trafficEveryMs?: number;
		traffic?: (needsStart: boolean) => Promise<void>;
	}) => {
		const until = Date.now() + opts.forMs;
		let stopped = true; // not in memory
		let retriesOf: number | null = null;
		let retries = 0;
		let nextRetryAt = 0;
		let abandoned: number | null = null;
		let nextTraffic = opts.traffic ? Date.now() + (opts.trafficEveryMs ?? 60_000) : Infinity;

		while (Date.now() < until) {
			const now = Date.now();
			const due = alarm !== null && alarm !== abandoned && Math.max(alarm, alarm === retriesOf ? nextRetryAt : 0) <= now;
			if (due) {
				const fired = alarm!;
				if (fired !== retriesOf) {
					retriesOf = fired;
					retries = 0;
				}
				if (stopped) {
					await start();
					stopped = false;
				}
				// The start check replaced it: a new alarm, with its own retries.
				const outcome = await run(fired, alarm !== fired);
				if (outcome === "ok") {
					retriesOf = null;
					continue;
				}
				stopped = true;
				if (alarm !== fired) continue;
				retries++;
				if (retries >= MAX_RUNS) {
					if (opts.abandon === "clear") alarm = null;
					else abandoned = fired;
					retriesOf = null;
				} else {
					nextRetryAt = Date.now() + retryDelayMs(retries);
				}
				continue;
			}
			if (nextTraffic <= now) {
				await opts.traffic!(stopped);
				stopped = true;
				nextTraffic = now + (opts.trafficEveryMs ?? 60_000);
				continue;
			}
			// Nothing to do now: move the clock to the next thing that will happen.
			const alarmAt = alarm !== null && alarm !== abandoned ? Math.max(alarm, alarm === retriesOf ? nextRetryAt : 0) : Infinity;
			const next = Math.min(alarmAt, nextTraffic, until);
			vi.setSystemTime(Math.max(next, now + 1));
		}
	};

	const addScheduled = (id: string, sendAt: number, status = "pending") => {
		db.prepare(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
			 VALUES (?, 'scheduled', ?, 'ada@example.com', 'grace@example.org', ?, '<p>Hello</p>', ?, ?)`,
		).run(id, `Subject ${id}`, iso(sendAt), `${id}@example.com`, id);
		// Queued a minute before its time. Given outright: SQLite's own clock is
		// not the test's clock.
		db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status, created_at) VALUES (?, ?, ?, ?)`).run(
			id,
			iso(sendAt),
			status,
			iso(sendAt - MIN).slice(0, 19).replace("T", " "),
		);
	};
	const statusOf = (id: string) => (db.prepare(`SELECT status FROM scheduled_sends WHERE email_id = ?`).get(id) as { status: string } | undefined)?.status ?? null;
	const folderOf = (id: string) => (db.prepare(`SELECT folder_id FROM emails WHERE id = ?`).get(id) as { folder_id: string } | undefined)?.folder_id ?? null;

	return {
		db,
		kv,
		ctx: ctx as unknown as DurableObjectState,
		construct,
		settle,
		start,
		fire,
		deliverToStoppedObject,
		runPlatform,
		fault,
		slow,
		sent,
		sets,
		handlerSets,
		rescueTimes,
		runs: () => runs,
		lastRunAt: () => lastRunAt,
		starts: () => starts,
		mailbox: () => mailbox,
		/** Let the platform run every alarm as it falls due, until none is left or `limit` runs. */
		drain: async (limit = 20) => {
			for (let i = 0; i < limit && alarm !== null; i++) {
				if (alarm > Date.now()) vi.setSystemTime(alarm);
				const outcome = await fire();
				if (outcome === "given up") break;
			}
			return alarm;
		},
		getAlarm: () => alarm,
		setRecordedAlarm: (at: number | null) => void (alarm = at),
		addScheduled,
		statusOf,
		folderOf,
	};
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Every rescue says so in the log; this records when. */
function watchRescues() {
	const at: number[] = [];
	vi.mocked(console.warn).mockImplementation((message?: unknown) => {
		if (/^alarm: /.test(String(message))) at.push(Date.now());
	});
	return at;
}

describe("a mailbox whose recorded alarm was never delivered", () => {
	it("scheduling: a request that is later than the recorded past time now replaces it", async () => {
		// The state the bug left behind: every new request is later than the
		// recorded time, so under the old rule none of them was ever written.
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		s.sets.length = 0;

		await scheduleNextAlarm(s.ctx);
		expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);
	});

	it("start: sets a fresh alarm, the send leaves once, and later alarms send nothing more", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		s.sets.length = 0;

		// The object is evicted and starts again, for a request that only reads.
		await s.start();
		expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);

		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("m1")).toBe("sent");
		expect(s.folderOf("m1")).toBe("sent");
		// The run reached its end, so the rescue is forgotten.
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);

		// The handler may set the alarm again for what follows a send (a
		// summary, a reminder). Those runs end: the mailbox goes quiet, no loop.
		expect(await s.drain()).toBeNull();
		expect(s.runs()).toBeLessThan(10);
		expect(s.sent).toHaveLength(1);

		// More starts, more scheduling, another run of the handler: still one send.
		for (let i = 0; i < 5; i++) {
			await s.start();
			await scheduleNextAlarm(s.ctx);
			advance(10 * MIN);
			await s.fire();
		}
		s.setRecordedAlarm(Date.now());
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toHaveLength(1);
	});

	it("scheduling something new also unblocks it, and both sends leave once each", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("old", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		s.sets.length = 0;

		// No restart here: the object stayed up. A new send is scheduled for tomorrow.
		s.addScheduled("new", START + 24 * 60 * MIN);
		await scheduleNextAlarm(s.ctx);
		// Not "tomorrow": the overdue work comes first.
		expect(s.getAlarm()).toBe(START + STALE_ALARM_RERUN_MS);

		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("old")).toBe("sent");
		expect(s.statusOf("new")).toBe("pending");
		// The handler set the alarm again for the send that is still waiting.
		expect(s.getAlarm()).not.toBeNull();
		expect(s.getAlarm()).toBeLessThanOrEqual(START + 24 * 60 * MIN);

		vi.setSystemTime(START + 24 * 60 * MIN);
		for (let i = 0; i < 5 && (await s.fire()) !== "not due"; i++);
		expect(s.statusOf("new")).toBe("sent");
		expect(s.sent).toHaveLength(2);
	});
});

describe("mail that waited far too long while the alarm was stuck", () => {
	it("a send seven weeks past its time goes to Drafts, not out; one from half an hour ago is sent", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("ancient", START - 7 * 7 * 24 * 60 * MIN);
		s.addScheduled("recent", START - 30 * MIN);
		s.setRecordedAlarm(START - 7 * 7 * 24 * 60 * MIN);

		await s.start();
		await s.drain();
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("recent")).toBe("sent");
		expect(s.statusOf("ancient")).toBe("failed");
		expect(s.folderOf("ancient")).toBe("draft");
	});

	it("a send queued just now with a time days in the past is sent, not treated as missed", async () => {
		// A held send approved long after its time, or a client that posts an
		// old date: it has only just been queued.
		const s = makeStorage();
		const mailbox = await s.start();
		const sendAt = iso(START - 3 * 24 * 60 * MIN);
		const queued = await mailbox.createScheduledEmail(
			{
				id: "late",
				subject: "Late",
				sender: "ada@example.com",
				recipient: "grace@example.org",
				date: iso(START),
				body: "<p>Hello</p>",
				message_id: "late@example.com",
				thread_id: "late",
			} as never,
			[],
			sendAt,
		);
		expect(queued).toMatchObject({ email_id: "late", send_at: sendAt, status: "pending" });
		// The row's queue time is SQLite's clock, which the test does not move:
		// set it to the test's "now".
		s.db.prepare(`UPDATE scheduled_sends SET created_at = ? WHERE email_id = 'late'`).run(iso(START).slice(0, 19).replace("T", " "));
		await s.drain();
		expect(s.statusOf("late")).toBe("sent");
		expect(s.folderOf("late")).toBe("sent");
		expect(s.sent).toHaveLength(1);
	});

	it("the API and an MCP client see it as failed, with the reason, and it stays unsent through later alarms and starts", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("ancient", START - 7 * 7 * 24 * 60 * MIN);
		s.setRecordedAlarm(START - 7 * 7 * 24 * 60 * MIN);
		await s.start();
		await s.drain();

		// What GET /scheduled-sends returns.
		const listed = (await s.mailbox().listScheduledSends()) as Record<string, unknown>[];
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ email_id: "ancient", status: "failed", last_error: MISSED_SEND_ERROR });

		// What the MCP tool returns: not among the waiting ones, and failed with the reason.
		const env = { MAILBOX: { idFromName: (n: string) => n, get: () => s.mailbox() } } as never;
		expect((await toolListScheduled(env, "ada@example.com")).scheduled).toEqual([]);
		const failed = (await toolListScheduled(env, "ada@example.com", { status: "failed" })).scheduled;
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({ id: "ancient", status: "failed", last_error: MISSED_SEND_ERROR });

		// A month of starts, scheduling calls and alarms: it is never sent.
		for (let day = 0; day < 30; day++) {
			advance(24 * 60 * MIN);
			await s.start();
			await scheduleNextAlarm(s.ctx);
			await s.drain();
		}
		expect(s.sent).toEqual([]);
		expect(s.folderOf("ancient")).toBe("draft");
		expect(s.getAlarm()).toBeNull();
	});
});

describe("a mailbox with work waiting and no alarm at all", () => {
	// What the platform leaves when a handler failed through all its retries.
	it("start: an overdue send gets an alarm and leaves once", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(null);
		s.sets.length = 0;

		await s.start();
		expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);
		expect(await s.drain()).toBeNull();
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("m1")).toBe("sent");
	});

	it("start: a send that is not due yet gets its alarm back, for its own time", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START + 3 * 60 * MIN);
		s.setRecordedAlarm(null);
		s.sets.length = 0;

		await s.start();
		expect(s.sets).toEqual([START + 3 * 60 * MIN]);
		// Nothing was missed, so this is not counted as a rescue.
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		expect(s.sent).toEqual([]);
	});

	it("start: a mailbox with nothing waiting is not given an alarm", async () => {
		const s = makeStorage();
		await s.start();
		s.sets.length = 0;
		await s.start();
		expect(s.sets).toEqual([]);
		expect(s.getAlarm()).toBeNull();
	});
});

describe("work that was already done is not done again", () => {
	it("a send that already went out is not sent by the fresh alarm", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("done", START - 60 * MIN, "sent");
		s.db.prepare(`UPDATE emails SET folder_id = 'sent' WHERE id = 'done'`).run();
		s.setRecordedAlarm(START - 30 * MIN);
		s.sets.length = 0;

		await s.start();
		expect(s.sets).toHaveLength(1);
		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toEqual([]);
		expect(s.statusOf("done")).toBe("sent");
		expect(await s.drain()).toBeNull();
		expect(s.sent).toEqual([]);
	});

	it("a send that was handed to the provider when the mailbox stopped is not handed over again", async () => {
		// Claimed (`sending`) an hour ago and never settled: it may have gone
		// out. The app's rule is to mark it unconfirmed and never resend.
		const s = makeStorage();
		await s.start();
		s.addScheduled("claimed", START - 60 * MIN, "sending");
		s.setRecordedAlarm(START - 60 * MIN);

		await s.start();
		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toEqual([]);
		expect(s.statusOf("claimed")).toBe("unconfirmed");
	});

	it("a send claimed six minutes ago by an object that has since been reset is left alone, then settled, never resent", async () => {
		// The old object's provider call may still be in flight.
		const s = makeStorage();
		await s.start();
		s.addScheduled("claimed", START - 6 * MIN, "sending");
		s.setRecordedAlarm(START - 6 * MIN);

		await s.start(); // the alarm is over five minutes late: rescued
		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("ok");
		expect(s.statusOf("claimed")).toBe("sending");
		expect(s.sent).toEqual([]);

		await s.drain();
		expect(s.statusOf("claimed")).toBe("unconfirmed");
		expect(s.sent).toEqual([]);
	});

	it("the handler running twice in a row sends once", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		await s.start();

		s.setRecordedAlarm(Date.now());
		expect(await s.fire()).toBe("ok");
		s.setRecordedAlarm(Date.now());
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toHaveLength(1);
	});
});

describe("a handler that is still running after more than five minutes", () => {
	/** A delivery that does not return until the test lets it. */
	function slowDelivery() {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const s = makeStorage({
			send: async () => {
				await gate;
				return { messageId: "<p@example.com>" };
			},
		});
		return { s, release };
	}

	it("something scheduled meanwhile sets an ordinary alarm, not a rescue, and the send still leaves once", async () => {
		const { s, release } = slowDelivery();
		const rescues = watchRescues();
		await s.start();
		s.addScheduled("m1", START - MIN);
		s.setRecordedAlarm(START - MIN);

		const running = s.fire();
		await vi.waitFor(() => expect(s.sent).toHaveLength(1));
		advance(6 * MIN);

		// While a handler runs the platform does not show the alarm it is
		// running, however late that is; only what the handler set for itself
		// (here, the time by which its claim on the send must be settled).
		expect(s.sets).toEqual([]);
		expect(s.getAlarm()).toBe(s.handlerSets.at(-1) ?? null);
		s.addScheduled("m2", Date.now() + 60 * MIN);
		await scheduleNextAlarm(s.ctx);
		await armAlarmAt(s.ctx, Date.now() + 30_000);
		expect(rescues).toEqual([]);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		expect(s.statusOf("m1")).toBe("sending");

		release();
		expect(await running).toBe("ok");
		expect(s.statusOf("m1")).toBe("sent");

		// The alarm set meanwhile runs after the slow one. Nothing is sent again.
		vi.setSystemTime(Date.now() + 10 * MIN);
		await s.fire();
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("m2")).toBe("pending");
	});

	it("a second run beside a slow delivery never sends it again", async () => {
		// The platform does not run two handlers of one object together. If it
		// ever did, or Send now ran beside the alarm, the claim still holds.
		const { s, release } = slowDelivery();
		const mailbox = await s.start();
		s.addScheduled("m1", START - MIN);

		const first = mailbox.alarm();
		await vi.waitFor(() => expect(s.sent).toHaveLength(1));

		advance(6 * MIN);
		await mailbox.alarm();
		expect(s.statusOf("m1")).toBe("sending");
		expect(s.sent).toHaveLength(1);

		// Ten minutes after the claim it is settled as unconfirmed, not retried.
		advance(5 * MIN);
		await mailbox.alarm();
		expect(s.statusOf("m1")).toBe("unconfirmed");
		expect(s.sent).toHaveLength(1);

		release();
		await first;
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("m1")).toBe("sent");
	});
});

describe("a late alarm that the platform is delivering as the mailbox starts", () => {
	it("is replaced by the start check, the handler runs twice, and the send leaves once", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 10 * MIN);
		// Ten minutes late but valid: this start is the platform delivering it.
		s.setRecordedAlarm(START - 10 * MIN);
		s.sets.length = 0;

		expect(await s.deliverToStoppedObject()).toBe("ok");
		// The start check had already set a new alarm; the run for the old one sent the mail.
		expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);
		expect(s.sent).toHaveLength(1);
		expect(s.statusOf("m1")).toBe("sent");

		// The new alarm runs too, a second later, and finds the work done.
		const runsBefore = s.runs();
		expect(await s.drain()).toBeNull();
		expect(s.runs()).toBeGreaterThan(runsBefore);
		expect(s.sent).toHaveLength(1);
	});

	it("an alarm that is only a little late is delivered untouched: one run", async () => {
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - MIN);
		s.setRecordedAlarm(START - MIN);
		s.sets.length = 0;

		expect(await s.deliverToStoppedObject()).toBe("ok");
		expect(s.sets).toEqual([]);
		expect(s.sent).toHaveLength(1);
	});
});

describe("two things touching the alarm at the same moment", () => {
	for (const slowRead of [false, true]) {
		const how = slowRead ? " (alarm reads that take a moment)" : "";

		it(`two starts close together, both finding the overdue alarm, replace it once${how}`, async () => {
			const s = makeStorage();
			const rescues = watchRescues();
			await s.start();
			s.addScheduled("m1", START - 30 * MIN);
			s.setRecordedAlarm(START - 30 * MIN);
			s.sets.length = 0;
			s.slow.getAlarm = slowRead;

			s.construct();
			s.construct();
			await s.settle();
			expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);
			expect(rescues).toHaveLength(1);
		});

		it(`a start and a scheduling call at the same moment replace the overdue alarm once${how}`, async () => {
			const s = makeStorage();
			const rescues = watchRescues();
			await s.start();
			s.addScheduled("m1", START - 30 * MIN);
			s.setRecordedAlarm(START - 30 * MIN);
			s.sets.length = 0;
			s.slow.getAlarm = slowRead;

			s.construct();
			const request = scheduleNextAlarm(s.ctx);
			await s.settle();
			await request;
			expect(s.sets).toEqual([START + STALE_ALARM_RERUN_MS]);
			expect(rescues).toHaveLength(1);
		});

		it(`a start never writes a later time over an earlier one a request just set${how}`, async () => {
			// No alarm, one send due tomorrow: the start check wants "tomorrow",
			// the request wants five seconds from now. Whichever is first, five
			// seconds wins.
			for (const order of ["start first", "request first"] as const) {
				const s = makeStorage();
				await s.start();
				s.addScheduled("m1", START + 24 * 60 * MIN);
				s.setRecordedAlarm(null);
				s.slow.getAlarm = slowRead;

				let request: Promise<void>;
				if (order === "start first") {
					s.construct();
					request = armAlarmAt(s.ctx, START + 5000);
				} else {
					request = armAlarmAt(s.ctx, START + 5000);
					s.construct();
				}
				await s.settle();
				await request;
				expect(s.getAlarm(), order).toBe(START + 5000);
			}
		});

		it(`two scheduling calls that do not wait for each other keep the earlier time${how}`, async () => {
			const s = makeStorage();
			await s.start();
			s.slow.getAlarm = slowRead;
			// As when a summary (8 s) and an index entry (10 s) are queued side by side.
			const a = armAlarmAt(s.ctx, START + 8000);
			const b = armAlarmAt(s.ctx, START + 10_000);
			await Promise.all([a, b]);
			expect(s.getAlarm()).toBe(START + 8000);
		});
	}
});

describe("a repeat of a request finds what became of its message", () => {
	it("in Scheduled without its entry: it gets one, and goes out once however often it is asked about", async () => {
		const s = makeStorage();
		const mailbox = await s.start();
		s.addScheduled("m1", START - MIN);
		s.db.exec(`DELETE FROM scheduled_sends`);
		// Nothing would send it.
		await scheduleNextAlarm(s.ctx);
		await s.drain();
		expect(s.sent).toHaveLength(0);

		const found = await mailbox.queuedSend("m1");
		expect(found).toMatchObject({ sendAt: new Date(START - MIN).toISOString() });
		expect(found).not.toHaveProperty("stopped");
		await s.drain();
		expect(s.sent).toHaveLength(1);
		expect(s.folderOf("m1")).toBe("sent");

		expect(await mailbox.queuedSend("m1")).not.toHaveProperty("stopped");
		await s.drain();
		expect(s.sent).toHaveLength(1);
	});

	it("stopped, in Drafts or moved elsewhere since: said so, and not sent", async () => {
		const s = makeStorage();
		const mailbox = await s.start();
		for (const id of ["m1", "m2", "m3"]) {
			s.addScheduled(id, START + 10 * MIN);
			expect(await mailbox.cancelScheduledSend(id)).toMatchObject({ cancelled: true });
		}
		s.db.exec(`UPDATE emails SET folder_id = 'trash' WHERE id = 'm2'; UPDATE emails SET folder_id = 'sent' WHERE id = 'm3'`);
		for (const id of ["m1", "m2", "m3"]) expect(await mailbox.queuedSend(id)).toMatchObject({ stopped: true });
		await s.drain();
		expect(s.sent).toHaveLength(0);
		expect(await mailbox.queuedSend("never")).toBeNull();
	});

	it("a message whose entry can't be written is not left behind in Scheduled", async () => {
		const s = makeStorage();
		const mailbox = await s.start();
		const sql = s.ctx.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => unknown };
		const real = sql.exec.bind(sql);
		sql.exec = (q: string, ...b: unknown[]) => {
			if (/INSERT INTO scheduled_sends/.test(q)) throw new Error("SQLITE_FULL");
			return real(q, ...b);
		};
		const email = { id: "m1", subject: "Hi", sender: "ada@example.com", recipient: "grace@example.org", date: new Date(START + MIN).toISOString(), body: "<p>Hi</p>", thread_id: "m1" };
		await expect(mailbox.createScheduledEmail(email as never, [], email.date)).rejects.toThrow("SQLITE_FULL");
		sql.exec = real;
		expect(s.folderOf("m1")).toBeNull();
		expect(await mailbox.queuedSend("m1")).toBeNull();
	});
});

describe("a person's answer about an unconfirmed message", () => {
	/** One unconfirmed message whose second try, from another screen, ended without an answer too: two attempts. */
	const twice = async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let answer: Send = () => Promise.reject(new Error("Network connection lost."));
		const s = makeStorage({ send: (m) => answer(m) });
		const mailbox = await s.start();
		s.addScheduled("m1", START, "unconfirmed");
		s.db.exec(`UPDATE scheduled_sends SET attempts = 1; UPDATE emails SET delivery_status = 'queued', folder_id = 'sent'`);
		expect(await mailbox.sendUnconfirmedAgain("m1", 1)).toMatchObject({ status: "unconfirmed" });
		expect(s.sent).toHaveLength(1);
		answer = async () => ({ messageId: "<p2@example.com>" });
		return { ...s, mailbox };
	};

	it("Send again from a screen drawn before the last try sends nothing; from the current one it sends once", async () => {
		const s = await twice();
		expect(await s.mailbox.sendUnconfirmedAgain("m1", 1)).toEqual({ status: "already", current: "unconfirmed" });
		expect(s.sent).toHaveLength(1);
		expect(await s.mailbox.sendUnconfirmedAgain("m1", 2)).toEqual({ status: "sent" });
		expect(s.sent).toHaveLength(2);
	});

	it("It was sent from a screen drawn before the last try changes nothing", async () => {
		const s = await twice();
		expect(await s.mailbox.markUnconfirmedSent("m1", 1)).toEqual({ status: "already", current: "unconfirmed" });
		expect(await s.mailbox.markUnconfirmedSent("m1", 2)).toEqual({ status: "sent" });
	});
});

describe("a sequence that ended with an unclear step", () => {
	it("stays stopped: after a restart, after \"It was sent\", and when the delivery history is thinned out", async () => {
		const s = makeStorage();
		const mailbox = await s.start();
		expect(await mailbox.isSequenceStopped("enr-1")).toBe(false);
		await mailbox.stopSequence("enr-1");
		s.addScheduled("m1", START, "unconfirmed");
		s.db.exec(`UPDATE emails SET delivery_status = 'queued', folder_id = 'sent'`);
		expect(await mailbox.markUnconfirmedSent("m1")).toEqual({ status: "sent" });
		s.db.exec(`DELETE FROM delivery_events`);
		const again = await s.start();
		expect(await again.isSequenceStopped("enr-1")).toBe(true);
		// Somebody else's, or the same person's new one, is not.
		expect(await again.isSequenceStopped("enr-2")).toBe(false);
	});
});

describe("a message stored before it is sent", () => {
	it("leaves its conversation's reminder alone until it went out", async () => {
		const s = makeStorage();
		const mailbox = await s.start();
		s.addScheduled("m1", START - MIN, "sent");
		s.db.exec(`UPDATE emails SET folder_id = 'sent'`);
		s.db.prepare(`INSERT INTO followups (email_id, thread_id, followup_at, followup_mode, status, duration_seconds, created_at, updated_at) VALUES ('m1', 'm1', ?, 'no_reply', 'pending', 86400, ?, ?)`).run(new Date(START + 60 * MIN).toISOString(), new Date(START).toISOString(), new Date(START).toISOString());
		const watched = () => s.db.prepare(`SELECT email_id FROM followups`).all();
		const reply = { id: "m2", subject: "Re: Hi", sender: "ada@example.com", recipient: "grace@example.org", date: new Date(START).toISOString(), body: "<p>Hi</p>", thread_id: "m1", delivery_status: "queued", not_sent_yet: true };
		await mailbox.createEmail("sent", reply as never, []);
		expect(watched()).toEqual([{ email_id: "m1" }]);
		await mailbox.messageSent("m2");
		expect(watched()).toEqual([{ email_id: "m2" }]);
	});
});

describe("a mailbox that is being deleted", () => {
	it("does not send its overdue mail while it is emptied, and works again afterwards", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(null);
		// The delete request starts the object; the start check sees overdue
		// work with no alarm and sets one for a second later.
		const mailbox = await s.start();
		expect(s.getAlarm()).toBe(START + STALE_ALARM_RERUN_MS);
		advance(2 * STALE_ALARM_RERUN_MS);

		// The delete waits (on storage here; on other services too in production).
		let release!: () => void;
		s.slow.deleteAlarm = new Promise<void>((r) => (release = r));
		const emptied = mailbox.purge();
		// The alarm comes due while it waits.
		expect(await s.fire()).toBe("ok");
		expect(s.sent).toEqual([]);
		release();
		s.slow.deleteAlarm = null;
		await emptied;
		expect(s.sent).toEqual([]);
		expect(s.getAlarm()).toBeNull();

		// A mailbox made again at this address sends as usual.
		s.addScheduled("m2", Date.now() - MIN);
		await scheduleNextAlarm(s.ctx);
		await s.drain();
		expect(s.statusOf("m2")).toBe("sent");
		expect(s.sent).toHaveLength(1);
	});
});

describe("a delete that fails part-way", () => {
	it("leaves the mailbox doing its timed work, with its alarm back", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = makeStorage();
		const mailbox = await s.start();
		s.addScheduled("m1", Date.now() + 10 * MIN);
		await scheduleNextAlarm(s.ctx);
		expect(s.getAlarm()).toBe(START + 10 * MIN);

		// The delete clears the alarm, then fails while reading what to remove.
		const sql = s.ctx.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => unknown };
		const real = sql.exec.bind(sql);
		sql.exec = (q: string, ...b: unknown[]) => {
			if (/FROM attachments/.test(q)) throw new Error("disk fault");
			return real(q, ...b);
		};
		await expect(mailbox.purge()).rejects.toThrow("disk fault");
		sql.exec = real;

		// The alarm is back for the send that is still waiting, and it runs.
		expect(s.getAlarm()).toBe(START + 10 * MIN);
		vi.setSystemTime(START + 10 * MIN);
		expect(await s.fire()).toBe("ok");
		expect(s.statusOf("m1")).toBe("sent");
		expect(s.sent).toHaveLength(1);
	});

	it("gives back the alarm it had, also for work that only the run itself knows of", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		// An import or a rule job: an alarm is set, and no deadline names it.
		for (const [recorded, back] of [[START + 5 * MIN, START + 5 * MIN], [START - MIN, START + 1000]] as const) {
			const s = makeStorage();
			const mailbox = await s.start();
			s.setRecordedAlarm(recorded);
			const sql = s.ctx.storage.sql as unknown as { exec: (q: string, ...b: unknown[]) => unknown };
			const real = sql.exec.bind(sql);
			sql.exec = (q: string, ...b: unknown[]) => {
				if (/FROM attachments/.test(q)) throw new Error("disk fault");
				return real(q, ...b);
			};
			await expect(mailbox.purge()).rejects.toThrow("disk fault");
			expect(s.getAlarm()).toBe(back);
		}
	});
});

describe("a mailbox with a healthy alarm is left alone at start", () => {
	it("does not touch a future alarm, a slightly late one, or none", async () => {
		for (const recorded of [START + 10 * MIN, START - MIN, START - STALE_ALARM_MS, null]) {
			const s = makeStorage();
			await s.start();
			s.setRecordedAlarm(recorded);
			s.sets.length = 0;
			await s.start();
			expect(s.sets, String(recorded)).toEqual([]);
			expect(s.getAlarm()).toBe(recorded);
		}
	});
});

describe("a handler that fails every time cannot make the mailbox loop", () => {
	// Twelve hours of it, then six more before it is fixed: the waiting send
	// is still under a day late when the mailbox works again.
	const HALF_DAY = 12 * 60 * MIN;

	/** A mailbox with an overdue send, a stale alarm, and an object that dies 30 s into every run. */
	async function broken() {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = makeStorage();
		const rescues = watchRescues();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		s.sets.length = 0;
		s.fault.crashes = true;
		s.fault.runMs = 30_000;
		return { s, rescues };
	}

	/** Each rescue runs no sooner after the one before than that one allows: 5, 10, 20 minutes and so on. */
	function expectSpacedOut(times: number[]) {
		for (let i = 1; i < times.length; i++) {
			expect(times[i]! - times[i - 1]!, `rescue ${i + 1}`).toBeGreaterThanOrEqual(rescueWaitMs(i));
		}
	}

	/** Once whatever broke the handler is fixed, the waiting send leaves, once, with nobody opening the mailbox. */
	async function expectRecovers(s: Awaited<ReturnType<typeof broken>>["s"], abandon: "clear" | "leave") {
		s.fault.crashes = false;
		await s.runPlatform({ forMs: RESCUE_MAX_WAIT_MS + 10 * MIN, abandon });
		await s.drain();
		expect(s.statusOf("m1")).toBe("sent");
		expect(s.sent).toHaveLength(1);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
	}

	for (const abandon of ["clear", "leave"] as const) {
		const runtime = abandon === "clear" ? "the platform clears an alarm it gives up on" : "the platform leaves an alarm it gives up on";

		it(`no traffic at all, ${runtime}: it keeps trying, further and further apart, and recovers by itself`, async () => {
			// Each retry starts the object, and with 30 s runs the alarm is over
			// five minutes late by the seventh start. Without spacing, the start
			// check would replace it there every time: seven runs every five
			// minutes for ever, with nothing else touching the mailbox.
			const { s } = await broken();
			await s.start(); // one request finds the stale alarm; then silence
			await s.runPlatform({ forMs: HALF_DAY, abandon });

			// At once, then 5, 10, 20, 40, 80, 160 and 320 minutes apart.
			expect(s.rescueTimes.length).toBeGreaterThan(5);
			expect(s.rescueTimes.length).toBeLessThanOrEqual(9);
			expectSpacedOut(s.rescueTimes);
			expect(s.runs()).toBeLessThanOrEqual(MAX_RUNS * (s.rescueTimes.length + 1));
			expect(s.sent).toEqual([]);
			await expectRecovers(s, abandon);
		});

		it(`a request a minute that only reads, ${runtime}: no more rescues than with no traffic`, async () => {
			const { s } = await broken();
			await s.runPlatform({
				forMs: HALF_DAY,
				abandon,
				trafficEveryMs: MIN,
				traffic: async (needsStart) => {
					if (needsStart) await s.start();
				},
			});

			expect(s.starts()).toBeGreaterThan(500);
			expect(s.rescueTimes.length).toBeGreaterThan(5);
			expect(s.rescueTimes.length).toBeLessThanOrEqual(9);
			expectSpacedOut(s.rescueTimes);
			expect(s.runs()).toBeLessThanOrEqual(MAX_RUNS * (s.rescueTimes.length + 1));
			expect(s.sent).toEqual([]);
			await expectRecovers(s, abandon);
		});

		it(`a request a minute that schedules something, ${runtime}: nothing is sent twice, and it recovers`, async () => {
			// A scheduling call asks for the alarm at a time of its own, and gets
			// it, as it does when no alarm is recorded: spacing holds back rescues,
			// not new work. So the handler runs as often as work is scheduled,
			// which was so before this change too. What must hold is that nothing
			// leaves twice and that the mailbox works again once it can.
			const { s } = await broken();
			let requests = 0;
			await s.runPlatform({
				forMs: HALF_DAY,
				abandon,
				trafficEveryMs: MIN,
				traffic: async (needsStart) => {
					requests++;
					if (needsStart) await s.start();
					await scheduleNextAlarm(s.ctx);
				},
			});

			expect(requests).toBeGreaterThan(500);
			expect(s.sent).toEqual([]);
			await expectRecovers(s, abandon);
		});
	}

	for (const abandon of ["clear", "leave"] as const) {
		it(`runs that fail within a second (the platform ${abandon === "clear" ? "clears" : "leaves"} the alarm): the retries end, and the next start, whenever it comes, rescues the mailbox`, async () => {
			// Fast failures: the platform's six retries are over in about two
			// minutes, before any start can see the alarm as five minutes late.
			const { s } = await broken();
			s.fault.runMs = 1000;
			await s.start();
			await s.runPlatform({ forMs: HALF_DAY, abandon });
			const runsBefore = s.runs();
			expect(runsBefore).toBeLessThanOrEqual(MAX_RUNS * 2);
			expect(s.lastRunAt() - START).toBeLessThan(15 * MIN);
			expect(s.sent).toEqual([]);

			// Hours later something starts the object (a request, or the daily
			// pass over every mailbox), with the fault gone by then.
			s.fault.crashes = false;
			await s.start();
			await s.drain();
			expect(s.statusOf("m1")).toBe("sent");
			expect(s.sent).toHaveLength(1);
			expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		});

		it(`runs that take a minute to fail (the platform ${abandon === "clear" ? "clears" : "leaves"} the alarm): spaced out like the half-minute ones`, async () => {
			const { s } = await broken();
			s.fault.runMs = 60_000;
			await s.start();
			await s.runPlatform({ forMs: HALF_DAY, abandon });
			expect(s.rescueTimes.length).toBeGreaterThan(5);
			expect(s.rescueTimes.length).toBeLessThanOrEqual(9);
			expectSpacedOut(s.rescueTimes);
			expect(s.runs()).toBeLessThanOrEqual(MAX_RUNS * (s.rescueTimes.length + 1));
			await expectRecovers(s, abandon);
		});
	}

	it("a failed run and its retry send once between them", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const s = makeStorage();
		await s.start();
		s.addScheduled("m1", START - 30 * MIN);
		s.setRecordedAlarm(START - 30 * MIN);
		s.fault.handlerThrows = true;
		await s.start();
		advance(STALE_ALARM_RERUN_MS);
		expect(await s.fire()).toBe("threw");
		// The run did not reach its end, so the rescue is still counted.
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(true);

		s.fault.handlerThrows = false;
		// The platform's retries, and whatever the handler asks for next.
		expect(await s.drain()).toBeNull();
		expect(s.statusOf("m1")).toBe("sent");
		expect(s.sent).toHaveLength(1);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		advance(10 * MIN);
		await s.start();
		await s.drain();
		expect(s.sent).toHaveLength(1);
	});
});
