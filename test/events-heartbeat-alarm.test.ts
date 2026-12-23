/**
 * The realtime stream object's heartbeat alarm (workers/lib/events-do.ts).
 * It used to be set only when none was recorded, so a recorded time that was
 * long overdue and not delivered stopped the heartbeat for good. It now goes
 * through the same helper as the mailbox's alarm.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			protected ctx: unknown,
			protected env: unknown,
		) {}
	},
}));

import { EventsDO } from "../workers/lib/events-do";
import { EPOCH_POLL_MS } from "../workers/lib/events-hub";
import { ALARM_RESCUE_KEY, STALE_ALARM_RERUN_MS } from "../workers/durableObject/alarm";

const MIN = 60_000;

afterEach(() => {
	vi.restoreAllMocks();
});

function makeEvents(recorded: number | null) {
	const db = new DatabaseSync(":memory:");
	const kv = new Map<string, unknown>();
	let alarm = recorded;
	const sets: number[] = [];
	const ctx = {
		storage: {
			sql: {
				exec(query: string, ...bindings: unknown[]) {
					const rows = db.prepare(query).all(...(bindings as never[])) as unknown[];
					return { toArray: () => rows };
				},
			},
			get: async (k: string) => kv.get(k),
			put: async (k: string, v: unknown) => void kv.set(k, v),
			delete: async (k: string) => kv.delete(k),
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => {
				alarm = at;
				sets.push(at);
			},
		},
		blockConcurrencyWhile: (fn: () => Promise<unknown>) => void fn(),
		waitUntil: () => {},
		acceptWebSocket: () => {},
		getWebSockets: () => [],
	};
	const events = new EventsDO(ctx as never, {} as never);
	const armHeartbeat = () => (events as unknown as { armHeartbeat(): Promise<void> }).armHeartbeat();
	return { events, armHeartbeat, kv, sets, getAlarm: () => alarm };
}

describe("the stream's heartbeat alarm", () => {
	it("is set when none is recorded", async () => {
		const s = makeEvents(null);
		const before = Date.now();
		await s.armHeartbeat();
		expect(s.getAlarm()).toBeGreaterThanOrEqual(before + EPOCH_POLL_MS);
	});

	it("is left alone while one is due", async () => {
		const due = Date.now() + 2000;
		const s = makeEvents(due);
		await s.armHeartbeat();
		expect(s.sets).toEqual([]);
		// Also when it is a little late: the platform is about to run it.
		const late = makeEvents(Date.now() - MIN);
		await late.armHeartbeat();
		expect(late.sets).toEqual([]);
	});

	it("is replaced when the recorded one is long overdue and was not delivered", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = makeEvents(Date.now() - 30 * MIN);
		const before = Date.now();
		await s.armHeartbeat();
		expect(s.sets).toHaveLength(1);
		expect(s.getAlarm()).toBeGreaterThan(before);
		expect(s.getAlarm()).toBeLessThanOrEqual(Date.now() + STALE_ALARM_RERUN_MS);
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(true);
	});

	it("a completed run forgets the replacement, and sets no alarm when nobody is connected", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const s = makeEvents(Date.now() - 30 * MIN);
		await s.armHeartbeat();
		s.sets.length = 0;
		await s.events.alarm();
		expect(s.kv.has(ALARM_RESCUE_KEY)).toBe(false);
		expect(s.sets).toEqual([]);
	});
});
