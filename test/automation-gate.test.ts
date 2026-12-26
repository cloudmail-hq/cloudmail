/**
 * The automation gate: a mailbox skips the webhook and stream fan-out when
 * nothing on the deployment listens, and loses nothing when something starts
 * listening later. See shared/automation-gate.ts.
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
// MailboxDO's module graph reaches these runtime-only modules; nothing here calls them.
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));

import {
	GATE_SINCE_GRACE_MS,
	STREAM_GATE_REFRESH_MS,
	STREAM_GATE_WINDOW_MS,
	gateSupersedes,
	hooksWantInbound,
	hooksWantLedger,
	nextGate,
	parseGate,
	streamOn,
	unionWebhookTypes,
	wantsInbound,
	type AutomationGate,
} from "../shared/automation-gate";
import { GATE_PUSH_BATCH, GATE_PUSH_RETRY_MS, pushGateChunk, startGatePush } from "../workers/lib/automation-gate-push";
import {
	CURSOR_KEY,
	flushOutbox,
	outboxSize,
	raiseLedgerCursorFloor,
	writeOutboxRow,
	type InboundContext,
} from "../workers/durableObject/webhook-events";
import { WebhookDO } from "../workers/lib/webhooks-do";
import type { EnqueueInput } from "../workers/lib/webhooks-store";
import { MailboxDO } from "../workers/durableObject";
import { RULE_BODY_LIMIT, evaluateRules, prepareRuleMessage, type Rule } from "../shared/rules";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 19, 12);

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A key-value slot like `ctx.storage.get/put` on a Durable Object. */
function kv() {
	const map = new Map<string, unknown>();
	return {
		map,
		get: async (key: string) => structuredClone(map.get(key)),
		put: async (key: string | Record<string, unknown>, value?: unknown) => {
			if (typeof key === "string") map.set(key, structuredClone(value));
			else for (const [k, v] of Object.entries(key)) map.set(k, structuredClone(v));
		},
		delete: async (key: string) => map.delete(key),
	};
}

function gate(over: Partial<AutomationGate> = {}): AutomationGate {
	return {
		v: 1,
		lineage: "L1",
		epoch: 1,
		webhookTypes: [],
		streamUntil: 0,
		inboundSince: 0,
		webhookLedgerSince: 0,
		streamSince: 0,
		...over,
	};
}

// ── The gate itself ─────────────────────────────────────────────────

describe("nextGate", () => {
	it("starts as always-on for what is on, and keeps the stream fed for one window", () => {
		const g = nextGate(null, { webhookTypes: ["message.sent", "message.received", "message.sent"], lineage: "L1" }, T0);
		expect(g).toMatchObject({ v: 1, lineage: "L1", epoch: 1, inboundSince: 0, webhookLedgerSince: 0, streamSince: 0 });
		expect(g.webhookTypes).toEqual(["message.received", "message.sent"]);
		expect(g.streamUntil).toBe(T0 + STREAM_GATE_WINDOW_MS);
		expect(wantsInbound(g, T0)).toBe(true);
		expect(hooksWantLedger(g)).toBe(true);
	});

	it("returns the same object when nothing changed, so the registry pushes nothing", () => {
		const g = nextGate(null, { webhookTypes: [], lineage: "L1" }, T0);
		expect(nextGate(g, { webhookTypes: [], lineage: "L2" }, T0 + MIN)).toBe(g);
	});

	it("dates a consumer from when it came on, and bumps the epoch", () => {
		const quiet = gate({ epoch: 4, streamUntil: T0 - 1 });
		expect(wantsInbound(quiet, T0)).toBe(false);
		const hooked = nextGate(quiet, { webhookTypes: ["message.received"], lineage: "x" }, T0);
		expect(hooked).toMatchObject({ epoch: 5, lineage: "L1", inboundSince: T0, webhookLedgerSince: 0 });
		expect(hooksWantInbound(hooked)).toBe(true);
		expect(hooksWantLedger(hooked)).toBe(false);

		const ledger = nextGate(hooked, { webhookTypes: ["message.received", "message.bounced"], lineage: "x" }, T0 + HOUR);
		expect(ledger).toMatchObject({ epoch: 6, inboundSince: T0, webhookLedgerSince: T0 + HOUR });
	});

	it("counts an expired stream as off, so a new connection restarts it and the inbound clock", () => {
		const expired = gate({ epoch: 2, streamUntil: T0, streamSince: T0 - 2 * STREAM_GATE_WINDOW_MS });
		const now = T0 + HOUR;
		const touched = nextGate(expired, { webhookTypes: [], streamUntil: now + STREAM_GATE_WINDOW_MS, lineage: "x" }, now);
		expect(touched).toMatchObject({ epoch: 3, streamSince: now, inboundSince: now });
		expect(streamOn(touched, now)).toBe(true);
		// Renewing a stream that is still on moves only its end.
		const renewed = nextGate(touched, { webhookTypes: [], streamUntil: now + 2 * STREAM_GATE_WINDOW_MS, lineage: "x" }, now + MIN);
		expect(renewed).toMatchObject({ epoch: 4, streamSince: now, inboundSince: now });
	});

	it("unions the event types of enabled endpoints only", () => {
		expect(
			unionWebhookTypes([
				{ enabled: true, events: ["message.opened"] },
				{ enabled: false, events: ["message.received"] },
				{ enabled: true, events: ["message.opened", "message.bounced"] },
			]),
		).toEqual(["message.bounced", "message.opened"]);
	});
});

describe("parseGate and gateSupersedes", () => {
	it("accepts a gate and rejects anything malformed", () => {
		expect(parseGate(gate({ webhookTypes: ["message.sent"] }))).toEqual(gate({ webhookTypes: ["message.sent"] }));
		expect(parseGate(null)).toBeNull();
		expect(parseGate({ ...gate(), v: 2 })).toBeNull();
		expect(parseGate({ ...gate(), lineage: "" })).toBeNull();
		expect(parseGate({ ...gate(), webhookTypes: ["message.exploded"] })).toBeNull();
		expect(parseGate({ ...gate(), epoch: -1 })).toBeNull();
		expect(parseGate({ ...gate(), streamUntil: Number.NaN })).toBeNull();
	});

	it("takes a newer epoch, refuses an older one, and believes a new lineage", () => {
		expect(gateSupersedes(null, gate())).toBe(true);
		expect(gateSupersedes(gate({ epoch: 5 }), gate({ epoch: 6 }))).toBe(true);
		expect(gateSupersedes(gate({ epoch: 5 }), gate({ epoch: 5 }))).toBe(true);
		expect(gateSupersedes(gate({ epoch: 5 }), gate({ epoch: 4 }))).toBe(false);
		expect(gateSupersedes(gate({ epoch: 5 }), gate({ epoch: 1, lineage: "L2" }))).toBe(true);
	});
});

// ── Pushing it ──────────────────────────────────────────────────────

describe("pushGateChunk", () => {
	const names = (n: number) => Array.from({ length: n }, (_, i) => `m${String(i).padStart(3, "0")}@x.com`);

	it("tells mailboxes in address order, a chunk at a time, and finishes", async () => {
		const told: string[] = [];
		const deps = (now: number) => ({
			listMailboxes: async () => [...names(GATE_PUSH_BATCH + 5)].reverse(),
			target: (m: string) => ({ applyAutomationGate: async () => void told.push(m) }),
			now,
		});
		let state = startGatePush(3, T0);
		state = await pushGateChunk(state, gate({ epoch: 3 }), deps(T0));
		expect(told).toEqual(names(GATE_PUSH_BATCH));
		expect(state).toMatchObject({ epoch: 3, done: false, failures: 0, after: names(GATE_PUSH_BATCH).at(-1) });
		state = await pushGateChunk(state, gate({ epoch: 3 }), deps(T0 + 1));
		expect(told).toEqual(names(GATE_PUSH_BATCH + 5));
		expect(state.done).toBe(true);
	});

	it("stops at the first mailbox that fails, keeps its place and backs off", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const told: string[] = [];
		const all = names(5);
		const failing = new Set([all[2]]);
		const deps = (now: number) => ({
			listMailboxes: async () => all,
			target: (m: string) => ({
				applyAutomationGate: async () => {
					if (failing.has(m)) throw new Error("asleep");
					told.push(m);
				},
			}),
			now,
		});
		let state = await pushGateChunk(startGatePush(1, T0), gate(), deps(T0));
		expect(state).toMatchObject({ after: all[1], failures: 1, done: false, nextAt: T0 + GATE_PUSH_RETRY_MS[0] });
		state = await pushGateChunk(state, gate(), deps(T0 + MIN));
		expect(state).toMatchObject({ after: all[1], failures: 2, nextAt: T0 + MIN + GATE_PUSH_RETRY_MS[1] });
		failing.clear();
		state = await pushGateChunk(state, gate(), deps(T0 + HOUR));
		expect(state).toMatchObject({ done: true, failures: 0 });
		// Every mailbox got it. Those before the failure were not told again;
		// those after it (told in parallel) may be, which changes nothing.
		expect(new Set(told)).toEqual(new Set(all));
		expect(told.filter((m) => m === all[0] || m === all[1])).toHaveLength(2);
	});

	it("counts a listing failure, and a missing target, as a failed chunk", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const listed = await pushGateChunk(startGatePush(1, T0), gate(), {
			listMailboxes: async () => {
				throw new Error("R2 down");
			},
			target: () => ({ applyAutomationGate: async () => {} }),
			now: T0,
		});
		expect(listed).toMatchObject({ failures: 1, done: false, after: null });
		const thrown = await pushGateChunk(startGatePush(1, T0), gate(), {
			listMailboxes: async () => ["a@x.com"],
			target: () => {
				throw new Error("no binding");
			},
			now: T0,
		});
		expect(thrown).toMatchObject({ failures: 1, done: false });
	});
});

// ── The registry (WebhookDO) ────────────────────────────────────────

function sqliteAdapter(db: DatabaseSync) {
	return {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				const rows = db.prepare(query).all(...(bindings as never[])) as any[];
				return { toArray: () => rows };
			},
		},
		tx<T>(fn: () => T): T {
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
		},
	};
}

function makeRegistry(mailboxes: string[]) {
	const db = new DatabaseSync(":memory:");
	const { sql, tx } = sqliteAdapter(db);
	const storage = kv();
	let alarm: number | null = null;
	const pending: Promise<unknown>[] = [];
	const ctx = {
		storage: {
			sql,
			transactionSync: tx,
			get: storage.get,
			put: storage.put,
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => void (alarm = at),
			deleteAlarm: async () => void (alarm = null),
		},
		blockConcurrencyWhile: (fn: () => Promise<void>) => void fn(),
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
	};
	const received = new Map<string, AutomationGate[]>();
	const env = {
		BUCKET: {
			list: async () => ({ objects: mailboxes.map((m) => ({ key: `mailboxes/${m}.json` })), truncated: false }),
		},
		MAILBOX: {
			idFromName: (name: string) => name,
			get: (id: string) => ({
				applyAutomationGate: async (g: AutomationGate) => {
					received.set(id, [...(received.get(id) ?? []), g]);
					return { applied: true, epoch: g.epoch };
				},
			}),
		},
	};
	const hooks = new WebhookDO(ctx as never, env as never);
	const settle = async () => {
		while (pending.length) await pending.shift();
	};
	return { hooks, received, settle, getAlarm: () => alarm, storage };
}

const endpointInput = (events: EnqueueInput["type"][]) => ({
	name: "Hook",
	url: "https://hooks.example.com/",
	secret: "whsec_abcd1234",
	events,
	mailboxes: null,
	enabled: true,
	createdBy: "owner@x.com",
	createdByKind: "user" as const,
	now: Date.now(),
});

describe("WebhookDO as the gate registry", () => {
	it("works out the gate on the cron's first kick and tells every mailbox", async () => {
		const reg = makeRegistry(["a@x.com", "b@x.com"]);
		await reg.hooks.kick();
		await reg.settle();
		const g = reg.received.get("a@x.com")?.[0];
		expect(g).toMatchObject({ epoch: 1, webhookTypes: [] });
		expect(reg.received.get("b@x.com")?.[0]).toEqual(g);
		// Nothing changed: the next kick tells nobody again.
		await reg.hooks.kick();
		await reg.settle();
		expect(reg.received.get("a@x.com")).toHaveLength(1);
	});

	it("pushes a new gate when an endpoint is created, changed or deleted", async () => {
		const reg = makeRegistry(["a@x.com"]);
		await reg.hooks.kick();
		const ep = await reg.hooks.createEndpoint(endpointInput(["message.received"]));
		await reg.settle();
		expect(reg.received.get("a@x.com")?.at(-1)).toMatchObject({ epoch: 2, webhookTypes: ["message.received"] });

		await reg.hooks.updateEndpoint(ep.id, { events: ["message.bounced"], now: Date.now() });
		await reg.settle();
		expect(reg.received.get("a@x.com")?.at(-1)).toMatchObject({ epoch: 3, webhookTypes: ["message.bounced"] });

		await reg.hooks.deleteEndpoint(ep.id);
		await reg.settle();
		expect(reg.received.get("a@x.com")?.at(-1)).toMatchObject({ epoch: 4, webhookTypes: [] });
	});

	it("renews the stream only when half its window is gone", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0);
		const reg = makeRegistry(["a@x.com"]);
		const first = await reg.hooks.touchStream();
		// The first gate already keeps the stream on for a window.
		expect(first.streamUntil).toBe(T0 + STREAM_GATE_WINDOW_MS);
		vi.setSystemTime(T0 + STREAM_GATE_WINDOW_MS - STREAM_GATE_REFRESH_MS - MIN);
		expect((await reg.hooks.touchStream()).epoch).toBe(first.epoch);
		vi.setSystemTime(T0 + STREAM_GATE_WINDOW_MS - STREAM_GATE_REFRESH_MS + MIN);
		const renewed = await reg.hooks.touchStream();
		expect(renewed.epoch).toBe(first.epoch + 1);
		expect(renewed.streamUntil).toBe(Date.now() + STREAM_GATE_WINDOW_MS);
	});

	it("finishes a large push over several alarms", async () => {
		const many = Array.from({ length: 95 }, (_, i) => `u${String(i).padStart(3, "0")}@x.com`);
		const reg = makeRegistry(many);
		await reg.hooks.kick();
		await reg.settle();
		expect(reg.received.size).toBe(40);
		expect(reg.getAlarm()).not.toBeNull();
		await reg.hooks.alarm();
		await reg.hooks.alarm();
		expect(reg.received.size).toBe(95);
		// Pushed and no deliveries: nothing left to wake for.
		expect(reg.getAlarm()).toBeNull();
	});
});

// ── The mailbox side, as functions ──────────────────────────────────

describe("waiting events", () => {
	const inbound = (eventId: string): InboundContext => ({
		eventId,
		mailbox: "support@example.com",
		deliveredTo: "support@example.com",
		via: "direct",
	});

	it("drops rows recorded before a consumer started, and sends the rest", async () => {
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "old" });
		insert({ id: "new" });
		writeOutboxRow(ctx, "old", inbound(`evt_recv_${"1".repeat(32)}`), T0 - HOUR);
		writeOutboxRow(ctx, "new", inbound(`evt_recv_${"2".repeat(32)}`), T0 - MIN);
		const enqueue = vi.fn(async (events: EnqueueInput[]) => ({ queued: events.length }));
		const sent = await flushOutbox(
			ctx,
			{ hooks: { enqueue, wantedTypes: async () => [] }, stream: null },
			{ readyBefore: T0, notBefore: T0 - GATE_SINCE_GRACE_MS },
		);
		expect(sent).toBe(1);
		expect(JSON.parse(enqueue.mock.calls[0][0][0].payload).data.id).toBe("new");
		expect(outboxSize(ctx)).toBe(0);
	});
});

describe("a stream that starts while a webhook already listens", () => {
	it("gets no event recorded before it started; the webhook still does", async () => {
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "waited" });
		insert({ id: "fresh" });
		const ctxFor = (eventId: string): InboundContext => ({
			eventId,
			mailbox: "support@example.com",
			deliveredTo: "support@example.com",
			via: "direct",
		});
		// Waiting since before the stream connected (a failed hand-off, a locked licence).
		writeOutboxRow(ctx, "waited", ctxFor(`evt_recv_${"3".repeat(32)}`), T0 - HOUR);
		writeOutboxRow(ctx, "fresh", ctxFor(`evt_recv_${"4".repeat(32)}`), T0 - MIN);
		const enqueue = vi.fn(async (events: EnqueueInput[]) => ({ queued: events.length }));
		const publish = vi.fn(async (events: EnqueueInput[]) => ({ published: events.length }));
		await flushOutbox(
			ctx,
			{ hooks: { enqueue, wantedTypes: async () => [] }, stream: { publish } },
			{ readyBefore: T0, notBefore: 0, streamNotBefore: T0 - 10 * MIN },
		);
		expect(enqueue.mock.calls[0][0].map((e) => JSON.parse(e.payload).data.id)).toEqual(["waited", "fresh"]);
		expect(publish.mock.calls[0][0].map((e) => JSON.parse(e.payload).data.id)).toEqual(["fresh"]);
		expect(outboxSize(ctx)).toBe(0);
	});
});

describe("raiseLedgerCursorFloor", () => {
	function ledger() {
		const s = mailboxSqlite();
		const store = kv();
		Object.assign(s.ctx.storage, { get: store.get, put: store.put });
		const add = (at: number) =>
			s.db
				.prepare(
					`INSERT INTO delivery_events (email_id, event_type, source, created_at, occurred_at)
					 VALUES ('m1', 'sent', 'test', datetime(?, 'unixepoch'), datetime(?, 'unixepoch'))`,
				)
				.run(Math.floor(at / 1000), Math.floor(at / 1000));
		return { ...s, store, add };
	}

	it("skips rows written while the sink was off, once per start time", async () => {
		const { ctx, store, add } = ledger();
		add(T0 - 3 * HOUR);
		add(T0 - 2 * HOUR);
		add(T0 - MIN);
		await store.put(CURSOR_KEY, 0);
		await raiseLedgerCursorFloor(ctx, CURSOR_KEY, T0 - HOUR);
		expect(store.map.get(CURSOR_KEY)).toBe(2);
		// A cursor already past the floor stays, and the same start is not scanned again.
		await store.put(CURSOR_KEY, 3);
		await raiseLedgerCursorFloor(ctx, CURSOR_KEY, T0 - HOUR);
		expect(store.map.get(CURSOR_KEY)).toBe(3);
	});

	it("leaves a missing cursor alone, and does nothing for an always-on sink", async () => {
		const { ctx, store, add } = ledger();
		add(T0 - 2 * HOUR);
		await raiseLedgerCursorFloor(ctx, CURSOR_KEY, T0);
		expect(store.map.has(CURSOR_KEY)).toBe(false);
		await store.put(CURSOR_KEY, 0);
		await raiseLedgerCursorFloor(ctx, CURSOR_KEY, 0 - GATE_SINCE_GRACE_MS);
		expect(store.map.get(CURSOR_KEY)).toBe(0);
	});
});

// ── A real MailboxDO: requests per inbound message ──────────────────

/** `ctx.storage.sql` on node:sqlite, close enough to the runtime's for drizzle and the SQL modules. */
function durableSql(db: DatabaseSync) {
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		const stmt = db.prepare(trimmed);
		const returnsRows = stmt.columns().length > 0;
		let rows: Record<string, unknown>[] = [];
		let written = 0;
		if (returnsRows) {
			const before = Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
			rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
			written = Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n) - before;
		} else if (bindings.length === 0 && /;\s*\S/.test(trimmed)) {
			db.exec(trimmed);
		} else {
			written = Number(stmt.run(...(bindings as never[])).changes);
		}
		const columns = returnsRows ? stmt.columns().map((c) => c.name) : [];
		return {
			toArray: () => rows,
			one: () => {
				if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
				return rows[0];
			},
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
	return { exec, get databaseSize() { return 0; } };
}

function makeMailbox(opts: { webhooks: boolean; events: boolean }) {
	const db = new DatabaseSync(":memory:");
	const store = kv();
	let alarm: number | null = null;
	const pending: Promise<unknown>[] = [];
	const storage = {
		sql: durableSql(db),
		get: store.get,
		put: store.put,
		delete: store.delete,
		transactionSync: <T>(fn: () => T) => fn(),
		transaction: async <T>(fn: () => Promise<T>) => fn(),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => void (alarm = at),
		deleteAlarm: async () => void (alarm = null),
	};
	const calls = { enqueue: 0, wantedTypes: 0, getGate: 0, publish: 0 };
	let registryGate: AutomationGate | null = null;
	const hooks = {
		enqueue: async (events: EnqueueInput[]) => (calls.enqueue++, { queued: events.length }),
		wantedTypes: async () => (calls.wantedTypes++, ["message.received"]),
		getGate: async () => (calls.getGate++, registryGate),
	};
	const stream = { publish: async (events: EnqueueInput[]) => (calls.publish++, { published: events.length }) };
	const env = {
		...(opts.webhooks ? { WEBHOOKS: { idFromName: () => "g", get: () => hooks } } : {}),
		...(opts.events ? { EVENTS: { idFromName: () => "g", get: () => stream } } : {}),
	};
	const ctx = {
		id: { name: "support@example.com", toString: () => "support" },
		storage,
		blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
	};
	const mailbox = new MailboxDO(ctx as never, env as never);
	const settle = async () => {
		for (let i = 0; i < 20 && pending.length; i++) await pending.shift();
	};
	return {
		mailbox,
		calls,
		settle,
		db,
		hooks,
		getAlarm: () => alarm,
		setRegistryGate: (g: AutomationGate | null) => void (registryGate = g),
	};
}

const inboundFor = (n: number) => ({
	eventId: `evt_recv_${String(n).padStart(32, "0")}`,
	mailbox: "support@example.com",
	deliveredTo: "support@example.com",
	via: "direct",
});

const email = (id: string) => ({
	id,
	subject: "Hello",
	sender: "alice@example.org",
	recipient: "support@example.com",
	date: new Date(T0).toISOString(),
	body: "<p>Hi</p>",
	thread_id: id,
});

describe("MailboxDO with the automation gate", () => {
	it("costs no request to the webhook or stream objects when nothing listens", async () => {
		const box = makeMailbox({ webhooks: true, events: true });
		const shut = gate({ epoch: 7, streamUntil: 0 });
		expect((await box.mailbox.applyAutomationGate(shut)).applied).toBe(true);

		const result = await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
		expect(result).toEqual({ eventPending: false });
		// What the inbound handler would do next is skipped (eventPending), and
		// even a flush asked for anyway calls nobody.
		await box.mailbox.forwardInboundEvent("e1");
		await box.settle();
		expect(box.calls).toEqual({ enqueue: 0, wantedTypes: 0, getGate: 0, publish: 0 });
		// No outbox backstop (a minute out); a summary may have armed an earlier alarm.
		const alarm = box.getAlarm();
		expect(alarm === null || alarm < Date.now() + 50_000).toBe(true);
		// The event is kept, in case a consumer is added before it expires.
		expect(Number((box.db.prepare("SELECT COUNT(*) AS n FROM webhook_outbox").get() as { n: number }).n)).toBe(1);
	});

	it("releases the waiting event when a webhook endpoint appears", async () => {
		const box = makeMailbox({ webhooks: true, events: true });
		await box.mailbox.applyAutomationGate(gate({ epoch: 1 }));
		await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
		await box.settle();
		expect(box.calls.enqueue).toBe(0);

		// Created after the message arrived: the push names that time.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 2 * OUTBOX_GRACE);
		await box.mailbox.applyAutomationGate(gate({ epoch: 2, webhookTypes: ["message.received"], inboundSince: Date.now() - MIN }));
		await box.settle();
		expect(box.calls.enqueue).toBe(1);
		expect(box.calls.publish).toBe(0);
	});

	it("behaves as before the gate existed until it hears one, and asks for it", async () => {
		const box = makeMailbox({ webhooks: true, events: true });
		box.setRegistryGate(gate({ epoch: 3, webhookTypes: ["message.received"] }));
		const result = await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
		expect(result).toEqual({ eventPending: true });
		expect(box.getAlarm()).not.toBeNull();
		await box.mailbox.forwardInboundEvent("e1");
		await box.settle();
		expect(box.calls.getGate).toBe(1);
		expect(box.calls.enqueue).toBe(1);
		expect(box.calls.publish).toBe(1);
	});

	describe("events that wait too long", () => {
		const DAY = 24 * HOUR;
		const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0])).filter((line) => /message\.received events/.test(line));
		const watch = () => ({
			errors: vi.spyOn(console, "error").mockImplementation(() => {}),
			warnings: vi.spyOn(console, "warn").mockImplementation(() => {}),
		});
		const waiting = (box: ReturnType<typeof makeMailbox>) => Number((box.db.prepare("SELECT COUNT(*) AS n FROM webhook_outbox").get() as { n: number }).n);

		it("nobody listens: they go after three days without a line", async () => {
			const { errors, warnings } = watch();
			vi.useFakeTimers({ toFake: ["Date"], now: T0 });
			const box = makeMailbox({ webhooks: true, events: true });
			await box.mailbox.applyAutomationGate(gate({ epoch: 1, streamUntil: 0 }));
			await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
			vi.setSystemTime(T0 + 2 * HOUR);
			await box.mailbox.alarm();
			expect(waiting(box)).toBe(1);
			vi.setSystemTime(T0 + 3 * DAY + MIN);
			await box.mailbox.alarm();
			await box.settle();
			expect(waiting(box)).toBe(0);
			expect([...lines(errors), ...lines(warnings)]).toEqual([]);
		});

		it("somebody listens and refuses them: a warning after an hour, once an hour, and an error when they go", async () => {
			const { errors, warnings } = watch();
			vi.useFakeTimers({ toFake: ["Date"], now: T0 });
			const box = makeMailbox({ webhooks: true, events: false });
			box.hooks.enqueue = async () => {
				throw new Error("not now");
			};
			await box.mailbox.applyAutomationGate(gate({ epoch: 1, webhookTypes: ["message.received"] }));
			await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
			vi.setSystemTime(T0 + 59 * MIN);
			await box.mailbox.alarm();
			await box.settle();
			expect(lines(warnings)).toEqual([]);
			for (const at of [61 * MIN, 76 * MIN, 91 * MIN]) {
				vi.setSystemTime(T0 + at);
				await box.mailbox.alarm();
				await box.settle();
			}
			expect(lines(warnings)).toEqual([expect.stringMatching(/1 waiting, the oldest for 61 min, although something listens/)]);
			vi.setSystemTime(T0 + 3 * DAY + MIN);
			await box.mailbox.alarm();
			await box.settle();
			expect(lines(errors)).toEqual([expect.stringMatching(/dropped 1 message\.received events/)]);
		});

		it("a hand-over that never answers is named", async () => {
			const { warnings } = watch();
			vi.useFakeTimers({ toFake: ["Date"], now: T0 });
			const box = makeMailbox({ webhooks: true, events: false });
			box.hooks.enqueue = () => new Promise(() => {});
			await box.mailbox.applyAutomationGate(gate({ epoch: 1, webhookTypes: ["message.received"] }));
			await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
			await box.mailbox.forwardInboundEvent("e1");
			await new Promise((r) => setTimeout(r, 5));
			vi.setSystemTime(T0 + 2 * HOUR);
			await box.mailbox.forwardInboundEvent("e1");
			await new Promise((r) => setTimeout(r, 5));
			expect(lines(warnings)).toEqual([expect.stringMatching(/a hand-over has not answered for 120 min/)]);
		});

		it("a listener that has just started has nothing overdue", async () => {
			const { errors, warnings } = watch();
			vi.useFakeTimers({ toFake: ["Date"], now: T0 });
			const box = makeMailbox({ webhooks: true, events: false });
			await box.mailbox.applyAutomationGate(gate({ epoch: 1 }));
			await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1));
			vi.setSystemTime(T0 + 5 * HOUR);
			await box.mailbox.applyAutomationGate(gate({ epoch: 2, webhookTypes: ["message.received"], inboundSince: T0 + 5 * HOUR }));
			await box.settle();
			expect(waiting(box)).toBe(0);
			expect([...lines(errors), ...lines(warnings)]).toEqual([]);
		});
	});

	it("ignores a stale gate from the same registry", async () => {
		const box = makeMailbox({ webhooks: true, events: false });
		await box.mailbox.applyAutomationGate(gate({ epoch: 5, webhookTypes: ["message.received"] }));
		expect((await box.mailbox.applyAutomationGate(gate({ epoch: 4 }))).applied).toBe(false);
		expect((await box.mailbox.createEmail("inbox", email("e1") as never, [], inboundFor(1)))).toEqual({ eventPending: true });
	});
});

const OUTBOX_GRACE = 30_000;

// ── Rules: one lowercase per field, body capped ─────────────────────

describe("rule evaluation cost", () => {
	const rule = (value: string, field: "body" | "subject" = "body"): Rule => ({
		id: value,
		name: value,
		enabled: true,
		sort_order: 0,
		match_type: "all",
		conditions: [{ field, operator: "contains", value }],
		actions: [{ type: "star" }],
		stop_processing: false,
	});

	it("lowercases each field once, however many rules read it", () => {
		const body = "Invoice ".repeat(4000);
		const spy = vi.spyOn(String.prototype, "toLowerCase");
		const rules = Array.from({ length: 100 }, (_, i) => rule(`needle-${i}`));
		const before = spy.mock.calls.length;
		evaluateRules(rules, { from: "a@b.com", to: [], cc: [], subject: "S", body, hasAttachment: false });
		const bodyLowercases = spy.mock.calls.slice(before).filter((_, i) => (spy.mock.contexts[before + i] as unknown as string)?.length > 1000);
		expect(bodyLowercases).toHaveLength(1);
	});

	it("sees only the first RULE_BODY_LIMIT characters of the body", () => {
		const body = `${"a".repeat(RULE_BODY_LIMIT)}late phrase`;
		const message = { from: "a@b.com", to: [], cc: [], subject: "", body, hasAttachment: false };
		expect(prepareRuleMessage(message).lower.body).toHaveLength(RULE_BODY_LIMIT);
		expect(evaluateRules([rule("late phrase")], message).matchedRuleIds).toEqual([]);
		expect(evaluateRules([rule("aaaa")], message).matchedRuleIds).toEqual(["aaaa"]);
	});
});

