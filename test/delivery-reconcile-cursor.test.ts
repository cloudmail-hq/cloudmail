/**
 * The incremental delivery reconcile: the per-zone cursor (real SQLite, the
 * AuthDO `meta` table AuthStore creates) and the reconciler's window choice,
 * cursor advance and mailbox fan-out, counting GraphQL and DO calls.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import {
	DeliveryReconcileCursorStore,
	type DeliveryReconcileCursor,
} from "../workers/lib/delivery-reconcile-cursor-store";
import {
	DEFAULT_LOOKBACK_MINUTES,
	FULL_SWEEP_INTERVAL_MS,
	INCREMENTAL_OVERLAP_MINUTES,
	planWindow,
	reconcileDeliveryEvents,
	type ReconcileCursorApi,
	type ReconcilerMailboxStub,
} from "../workers/lib/email-reconciler";
import type { ProviderSendEvent } from "../workers/lib/email-analytics";

const MIN = 60_000;
const NOW = Date.UTC(2026, 9, 26, 6, 0, 0);
const LOOKBACK_MS = DEFAULT_LOOKBACK_MINUTES * MIN;
const OVERLAP_MS = INCREMENTAL_OVERLAP_MINUTES * MIN;

function sqliteCursorStore(): { cursors: DeliveryReconcileCursorStore; db: DatabaseSync } {
	const db = new DatabaseSync(":memory:");
	const sql: AuthSql = {
		exec(query: string, ...bindings: unknown[]) {
			const rows = db.prepare(query).all(...(bindings as never[])) as any[];
			return { toArray: () => rows };
		},
	};
	const tx = <T>(fn: () => T): T => {
		db.exec("SAVEPOINT tx");
		try {
			const out = fn();
			db.exec("RELEASE tx");
			return out;
		} catch (e) {
			db.exec("ROLLBACK TO tx");
			db.exec("RELEASE tx");
			throw e;
		}
	};
	// AuthStore's constructor creates `meta`, exactly as in the AuthDO.
	new AuthStore(sql, tx);
	return { cursors: new DeliveryReconcileCursorStore(sql, tx), db };
}

function event(overrides: Partial<ProviderSendEvent>): ProviderSendEvent {
	return {
		datetime: "2026-10-26T05:58:00Z",
		messageId: "<m1@example.net>",
		from: "support@example.net",
		to: "user@example.org",
		status: "delivered",
		eventType: "newEmailSending",
		sendingDomain: "example.net",
		errorCause: "",
		errorDetail: "",
		...overrides,
	};
}

/** A GraphQL fake that records each queried window and returns `rows(window)`. */
function graphql(rows: (w: { start: string; end: string }) => ProviderSendEvent[] = () => []) {
	const windows: { start: string; end: string }[] = [];
	const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
		const { variables } = JSON.parse((init as RequestInit).body as string) as {
			variables: { start: string; end: string };
		};
		windows.push({ start: variables.start, end: variables.end });
		return new Response(
			JSON.stringify({ data: { viewer: { zones: [{ emailSendingAdaptive: rows(variables) }] } }, errors: null }),
		);
	});
	return { fetchImpl: fetchImpl as unknown as typeof fetch, calls: fetchImpl, windows };
}

/** Mailbox stubs that count DO calls; `fail` names mailboxes that throw. */
function mailboxes(fail: Set<string> = new Set()) {
	const calls: string[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const resolve = (id: string): ReconcilerMailboxStub => ({
		async reconcileProviderEvents(events) {
			calls.push(id);
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 1));
			inFlight -= 1;
			if (fail.has(id)) throw new Error("DO unreachable");
			return { applied: events.length };
		},
	});
	return { resolve, calls, get maxInFlight() { return maxInFlight; } };
}

function cursorApi(cursors: DeliveryReconcileCursorStore, zone = "z"): ReconcileCursorApi {
	return {
		get: async () => cursors.get(zone),
		advance: async (hwm, full) => cursors.advance(zone, hwm, full),
	};
}

const config = { apiToken: "t", zoneTag: "z" };

describe("DeliveryReconcileCursorStore", () => {
	it("reads a missing row as no cursor", () => {
		const { cursors } = sqliteCursorStore();
		expect(cursors.get("z")).toEqual({ hwm: null, fullSweepAt: null });
	});

	it("only moves forward, so an overlapping slower tick cannot rewind it", () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		cursors.advance("z", NOW - 5 * MIN, null);
		expect(cursors.get("z")).toEqual({ hwm: NOW, fullSweepAt: NOW });
		cursors.advance("z", NOW + 5 * MIN, null);
		expect(cursors.get("z")).toEqual({ hwm: NOW + 5 * MIN, fullSweepAt: NOW });
	});

	it("keeps zones apart", () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("a", NOW, NOW);
		expect(cursors.get("b")).toEqual({ hwm: null, fullSweepAt: null });
	});

	it("reads a corrupt row as missing (full sweep)", () => {
		const { cursors, db } = sqliteCursorStore();
		db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)`).run("delivery_reconcile:z", "{not json");
		expect(cursors.get("z")).toEqual({ hwm: null, fullSweepAt: null });
	});
});

describe("planWindow", () => {
	const healthy: DeliveryReconcileCursor = { hwm: NOW - 5 * MIN, fullSweepAt: NOW - 60 * MIN };

	it("runs the full window when there is no cursor yet", () => {
		expect(planWindow(null, NOW, DEFAULT_LOOKBACK_MINUTES)).toEqual({ mode: "full", startMs: NOW - LOOKBACK_MS });
		expect(planWindow({ hwm: null, fullSweepAt: null }, NOW, DEFAULT_LOOKBACK_MINUTES).mode).toBe("full");
		expect(planWindow({ hwm: NOW, fullSweepAt: null }, NOW, DEFAULT_LOOKBACK_MINUTES).mode).toBe("full");
	});

	it("reads from hwm minus the overlap on a normal tick", () => {
		expect(planWindow(healthy, NOW, DEFAULT_LOOKBACK_MINUTES)).toEqual({
			mode: "incremental",
			startMs: NOW - 5 * MIN - OVERLAP_MS,
		});
	});

	it("runs the full window once the last full sweep is a day old", () => {
		const stale = { hwm: NOW - 5 * MIN, fullSweepAt: NOW - FULL_SWEEP_INTERVAL_MS };
		expect(planWindow(stale, NOW, DEFAULT_LOOKBACK_MINUTES).mode).toBe("full");
		const fresh = { hwm: NOW - 5 * MIN, fullSweepAt: NOW - FULL_SWEEP_INTERVAL_MS + 1 };
		expect(planWindow(fresh, NOW, DEFAULT_LOOKBACK_MINUTES).mode).toBe("incremental");
	});

	it("never reaches back past the lookback, even after a long outage", () => {
		const old = { hwm: NOW - LOOKBACK_MS, fullSweepAt: NOW - 60 * MIN };
		expect(planWindow(old, NOW, DEFAULT_LOOKBACK_MINUTES)).toEqual({ mode: "full", startMs: NOW - LOOKBACK_MS });
	});

	it("still covers the overlap when the cursor is ahead of this isolate's clock", () => {
		const ahead = { hwm: NOW + 10 * MIN, fullSweepAt: NOW - 60 * MIN };
		expect(planWindow(ahead, NOW, DEFAULT_LOOKBACK_MINUTES)).toEqual({ mode: "incremental", startMs: NOW - OVERLAP_MS });
	});
});

describe("reconcileDeliveryEvents with a cursor", () => {
	it("first run without a cursor does the full sweep and records it", async () => {
		const { cursors } = sqliteCursorStore();
		const gql = graphql(() => [event({})]);
		const mb = mailboxes();
		const result = await reconcileDeliveryEvents(config, mb.resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(NOW),
			cursor: cursorApi(cursors),
		});
		expect(result).toMatchObject({ mode: "full", cursorAdvanced: true, applied: 1 });
		expect(gql.calls).toHaveBeenCalledTimes(1);
		expect(gql.windows[0]).toEqual({ start: new Date(NOW - LOOKBACK_MS).toISOString(), end: new Date(NOW).toISOString() });
		expect(cursors.get("z")).toEqual({ hwm: NOW, fullSweepAt: NOW });
	});

	it("the next tick queries only hwm minus the overlap and advances the hwm", async () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const gql = graphql();
		const later = NOW + 5 * MIN;
		const result = await reconcileDeliveryEvents(config, mailboxes().resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(later),
			cursor: cursorApi(cursors),
		});
		expect(result.mode).toBe("incremental");
		expect(gql.calls).toHaveBeenCalledTimes(1);
		expect(gql.windows[0]).toEqual({ start: new Date(NOW - OVERLAP_MS).toISOString(), end: new Date(later).toISOString() });
		// Incremental ticks move the hwm but not the full-sweep stamp.
		expect(cursors.get("z")).toEqual({ hwm: later, fullSweepAt: NOW });
	});

	it("runs the daily full sweep from the stored stamp and moves it", async () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const gql = graphql();
		const nextDay = NOW + FULL_SWEEP_INTERVAL_MS;
		const result = await reconcileDeliveryEvents(config, mailboxes().resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(nextDay),
			cursor: cursorApi(cursors),
		});
		expect(result.mode).toBe("full");
		expect(gql.windows[0]!.start).toBe(new Date(nextDay - LOOKBACK_MS).toISOString());
		expect(cursors.get("z")).toEqual({ hwm: nextDay, fullSweepAt: nextDay });
	});

	it("wakes only the mailboxes that have events in the window", async () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		// Only one mailbox sent since the cursor; the provider returns just that.
		const gql = graphql(() => [
			event({ from: "a@example.net", messageId: "<1@t>" }),
			event({ from: "a@example.net", messageId: "<2@t>" }),
		]);
		const mb = mailboxes();
		await reconcileDeliveryEvents(config, mb.resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(NOW + 5 * MIN),
			cursor: cursorApi(cursors),
		});
		expect(mb.calls).toEqual(["a@example.net"]);
	});

	it("a quiet tick makes one GraphQL call and no DO calls", async () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const gql = graphql();
		const mb = mailboxes();
		const onHardBounce = vi.fn(async () => {});
		await reconcileDeliveryEvents(config, mb.resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(NOW + 5 * MIN),
			cursor: cursorApi(cursors),
			onHardBounce,
		});
		expect(gql.calls).toHaveBeenCalledTimes(1);
		expect(mb.calls).toEqual([]);
		expect(onHardBounce).not.toHaveBeenCalled();
	});

	it("does not advance when a mailbox fails, so the next tick re-reads the window", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const gql = graphql(() => [
			event({ from: "good@example.net", messageId: "<1@t>" }),
			event({ from: "bad@example.net", messageId: "<2@t>" }),
		]);
		const failing = mailboxes(new Set(["bad@example.net"]));
		const t1 = NOW + 5 * MIN;
		const r1 = await reconcileDeliveryEvents(config, failing.resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(t1),
			cursor: cursorApi(cursors),
		});
		expect(r1).toMatchObject({ failed: 1, cursorAdvanced: false });
		expect(cursors.get("z")).toEqual({ hwm: NOW, fullSweepAt: NOW });

		// The retry still starts from the old hwm, so the failed event is re-read.
		const t2 = NOW + 10 * MIN;
		const r2 = await reconcileDeliveryEvents(config, mailboxes().resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(t2),
			cursor: cursorApi(cursors),
		});
		expect(gql.windows[1]!.start).toBe(new Date(NOW - OVERLAP_MS).toISOString());
		expect(r2.cursorAdvanced).toBe(true);
		expect(cursors.get("z")).toEqual({ hwm: t2, fullSweepAt: NOW });
	});

	it("does not advance when a suppression hook fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const gql = graphql(() => [event({ status: "complained", to: "angry@x.com" })]);
		const result = await reconcileDeliveryEvents(config, mailboxes().resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(NOW + 5 * MIN),
			cursor: cursorApi(cursors),
			onComplaint: async () => {
				throw new Error("AuthDO busy");
			},
		});
		expect(result.cursorAdvanced).toBe(false);
		expect(cursors.get("z").hwm).toBe(NOW);
	});

	it("does not advance when the GraphQL fetch fails", async () => {
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const fetchImpl = (async () => new Response("boom", { status: 502 })) as unknown as typeof fetch;
		await expect(
			reconcileDeliveryEvents(config, mailboxes().resolve, {
				fetchImpl,
				now: new Date(NOW + 5 * MIN),
				cursor: cursorApi(cursors),
			}),
		).rejects.toThrow(/502/);
		expect(cursors.get("z")).toEqual({ hwm: NOW, fullSweepAt: NOW });
	});

	it("does not advance when the window is still saturated at max split depth", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cursors } = sqliteCursorStore();
		cursors.advance("z", NOW, NOW);
		const full = Array.from({ length: 10000 }, (_, i) => event({ messageId: `<${i}@t>` }));
		// Every split half is saturated too. A plain object skips 127 JSON round trips.
		const payload = { data: { viewer: { zones: [{ emailSendingAdaptive: full }] } }, errors: null };
		const fetchImpl = (async () => ({ ok: true, json: async () => payload })) as unknown as typeof fetch;
		const result = await reconcileDeliveryEvents(config, () => ({ reconcileProviderEvents: async () => ({ applied: 0 }) }), {
			fetchImpl,
			now: new Date(NOW + 5 * MIN),
			cursor: cursorApi(cursors),
		});
		expect(result.cursorAdvanced).toBe(false);
		expect(cursors.get("z").hwm).toBe(NOW);
	});

	it("falls back to a full sweep when the cursor cannot be read", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const gql = graphql();
		const advance = vi.fn(async () => {});
		const result = await reconcileDeliveryEvents(config, mailboxes().resolve, {
			fetchImpl: gql.fetchImpl,
			now: new Date(NOW),
			cursor: { get: async () => { throw new Error("AuthDO down"); }, advance },
		});
		expect(result.mode).toBe("full");
		expect(advance).toHaveBeenCalledWith(NOW, NOW);
	});

	it("fans out to mailboxes with bounded concurrency", async () => {
		const gql = graphql(() =>
			Array.from({ length: 12 }, (_, i) => event({ from: `m${i}@example.net`, messageId: `<${i}@t>` })),
		);
		const mb = mailboxes();
		const result = await reconcileDeliveryEvents(config, mb.resolve, { fetchImpl: gql.fetchImpl, now: new Date(NOW) });
		expect(mb.calls).toHaveLength(12);
		expect(result.mailboxes).toBe(12);
		expect(mb.maxInFlight).toBeGreaterThan(1);
		expect(mb.maxInFlight).toBeLessThanOrEqual(4);
	});

	it("without a cursor keeps the old full-window behaviour and reports no advance", async () => {
		const gql = graphql();
		const result = await reconcileDeliveryEvents(config, mailboxes().resolve, { fetchImpl: gql.fetchImpl, now: new Date(NOW) });
		expect(result).toMatchObject({ mode: "full", cursorAdvanced: false });
	});
});
