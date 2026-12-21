/**
 * Webhook delivery shards (design §7, phase 2c): the registry (WebhookDO)
 * hands an endpoint's events to its own ConnectorDO, which sends them with the
 * registry's own code. Real objects on node:sqlite, wired to each other; a
 * fetch spy stands in for the receivers.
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

import { WebhookStore, type WebhookSql } from "../workers/lib/webhooks-store";
import { WebhookDO, SHARD_FALLBACK_MS } from "../workers/lib/webhooks-do";
import { ConnectorDO } from "../workers/lib/connector-do";
import { endpointOfShardDelivery, shardDeliveryPrefix } from "../workers/lib/webhook-shard";
import { signWebhook } from "../shared/webhooks";

const ADMIN = "admin@x.com";
const URL_A = "https://hooks.example.com/a";

function sqlOn(db: DatabaseSync): { sql: WebhookSql & { exec(q: string, ...b: unknown[]): { toArray(): any[]; rowsWritten: number } }; tx: <T>(fn: () => T) => T } {
	return {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				const stmt = db.prepare(query.trim());
				const returns = stmt.columns().length > 0;
				if (returns) {
					const rows = stmt.all(...(bindings as never[])) as any[];
					return { toArray: () => rows, rowsWritten: 0 };
				}
				const changes = Number(stmt.run(...(bindings as never[])).changes);
				return { toArray: () => [], rowsWritten: changes };
			},
		} as never,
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

interface Sent {
	url: string;
	headers: Record<string, string>;
	body: string;
}

function world() {
	const pending: Promise<unknown>[] = [];
	const waitUntil = (p: Promise<unknown>) => void pending.push(p.catch(() => {}));
	const env = {
		AUTH_MODE: "access",
		ADMIN_EMAILS: ADMIN,
		BUCKET: {
			get: async () => null,
			list: async () => ({ objects: [], truncated: false }),
			put: async () => {},
		},
	};

	function storage(db: DatabaseSync) {
		const { sql, tx } = sqlOn(db);
		const kv = new Map<string, unknown>();
		const state = { alarm: null as number | null };
		return {
			state,
			storage: {
				sql,
				transactionSync: tx,
				get: async (k: string | string[]) => (Array.isArray(k) ? new Map(k.map((x) => [x, kv.get(x)])) : kv.get(k)),
				put: async (k: string | Record<string, unknown>, v?: unknown) => {
					if (typeof k === "string") kv.set(k, v);
					else for (const [key, val] of Object.entries(k)) kv.set(key, val);
				},
				delete: async (k: string) => kv.delete(k),
				getAlarm: async () => state.alarm,
				setAlarm: async (at: number) => void (state.alarm = at),
				deleteAlarm: async () => void (state.alarm = null),
				deleteAll: async () => {
					kv.clear();
					const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
					for (const t of tables) db.exec(`DROP TABLE IF EXISTS "${t.name}"`);
				},
			},
		};
	}

	// The registry.
	const regDb = new DatabaseSync(":memory:");
	const reg = storage(regDb);
	const registry = new WebhookDO(
		{ storage: reg.storage, blockConcurrencyWhile: (fn: () => Promise<void>) => void fn(), waitUntil } as never,
		env as never,
	);
	const store = (registry as unknown as { store: WebhookStore }).store;

	// Shards, made on demand, as the CONNECTORS namespace would.
	const shards = new Map<string, { object: ConnectorDO; db: DatabaseSync; state: { alarm: number | null } }>();
	const unreachable = new Set<string>();
	/** A shard method held open until its gate resolves (to make calls overlap). */
	const gates = new Map<string, Promise<void>>();
	/** Methods that do their work, then fail as if the answer were lost. */
	const answerLost = new Set<string>();
	const shard = (endpointId: string) => {
		let s = shards.get(endpointId);
		if (!s) {
			const db = new DatabaseSync(":memory:");
			const st = storage(db);
			const object = new ConnectorDO({ id: { name: `webhook:${endpointId}` }, storage: st.storage, waitUntil } as never, env as never);
			object.deps = {
				shardRegistry: () => registry as never,
				shardEngine: () => ({ locked: async () => false, ownerVerdict: async () => "ok" }),
			};
			s = { object, db, state: st.state };
			shards.set(endpointId, s);
		}
		return s;
	};
	registry.shardFor = (endpointId: string) => {
		const s = shard(endpointId);
		// Every call fails while the endpoint's shard is "unreachable".
		return new Proxy(s.object as never, {
			get(target: Record<string, unknown>, prop: string) {
				const value = target[prop];
				if (typeof value !== "function") return value;
				return async (...args: unknown[]) => {
					if (unreachable.has(endpointId)) throw new Error("shard unreachable");
					const gate = gates.get(prop);
					if (gate) await gate;
					const result = await (value as (...a: unknown[]) => unknown).apply(target, args);
					if (answerLost.has(prop)) throw new Error("connection reset after the call");
					return result;
				};
			},
		});
	};

	// Receivers.
	const sent: Sent[] = [];
	const answers = new Map<string, number>();
	const onRequest: { fn: ((url: string) => void) | null } = { fn: null };
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const headers = Object.fromEntries(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).entries());
		const body = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "";
		sent.push({ url, headers, body });
		onRequest.fn?.(url);
		return new Response("ok", { status: answers.get(url) ?? 200 });
	});

	async function settle() {
		for (let i = 0; i < 50 && pending.length > 0; i++) await Promise.all(pending.splice(0));
	}

	/** Fire the registry's alarm (and anything it started) until it has nothing due now. */
	async function runRegistry(times = 10) {
		// The cron's kick first: it arms the alarm for work found without one.
		await registry.kick();
		await settle();
		for (let i = 0; i < times; i++) {
			if (reg.state.alarm === null || reg.state.alarm > Date.now()) break;
			// As the runtime does: a fired alarm is gone unless the handler sets another.
			reg.state.alarm = null;
			await registry.alarm();
			await settle();
		}
	}

	async function runShards() {
		for (const s of shards.values()) {
			if (s.state.alarm !== null && s.state.alarm <= Date.now()) {
				s.state.alarm = null;
				await s.object.alarm();
				await settle();
			}
		}
	}

	function endpoint(name = "A", url = URL_A) {
		return store.createEndpoint({
			name,
			url,
			secret: "whsec_first",
			events: ["message.received"],
			mailboxes: null,
			enabled: true,
			createdBy: ADMIN,
			createdByKind: "user",
			now: Date.now(),
		});
	}

	async function event(eventId: string, mailbox = "a@x.com") {
		await registry.enqueue([{ eventId, type: "message.received", mailbox, payload: JSON.stringify({ id: eventId }), now: Date.now() }]);
		await settle();
	}

	return { registry, store, shards, shard, unreachable, gates, answerLost, onRequest, sent, answers, settle, runRegistry, runShards, endpoint, event, reg };
}

describe("webhook delivery shards", () => {
	let t: number;
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		t = Date.UTC(2026, 11, 21, 8);
		vi.setSystemTime(t);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const advance = (ms: number) => {
		t += ms;
		vi.setSystemTime(t);
	};

	it("names the endpoint in a shard's delivery ids", () => {
		const ep = "wh_" + "a".repeat(32);
		const id = `${shardDeliveryPrefix(ep)}_${"b".repeat(32)}`;
		expect(endpointOfShardDelivery(id)).toBe(ep);
		expect(endpointOfShardDelivery("whd_" + "b".repeat(32))).toBeNull();
	});

	it("moves an endpoint to its shard, sends there exactly as before, and never twice", async () => {
		const w = world();
		const ep = w.endpoint();
		// Before the move: a legacy delivery.
		await w.event("evt_1");
		expect(w.sent).toHaveLength(1);
		const legacy = w.sent[0];
		advance(1000);

		// The alarm moves it (the default target is shard).
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("shard");

		// After: the next event goes through the shard.
		await w.event("evt_2");
		await w.runRegistry();
		await w.runShards();
		expect(w.sent).toHaveLength(2);
		const sharded = w.sent[1];
		expect(sharded.url).toBe(URL_A);
		// Same headers, same signature scheme: verifiable with the same secret.
		expect(Object.keys(sharded.headers).sort()).toEqual(Object.keys(legacy.headers).sort());
		const ts = Number(sharded.headers["x-cloudmail-timestamp"]);
		expect(sharded.headers["x-cloudmail-signature"]).toBe(await signWebhook("whsec_first", ts, sharded.body));
		expect(endpointOfShardDelivery(sharded.headers["x-cloudmail-delivery"])).toBe(ep.id);

		// The same events again (an outbox retry, a replay): nothing more is sent.
		await w.event("evt_1");
		await w.event("evt_2");
		await w.runRegistry();
		await w.runShards();
		expect(w.sent).toHaveLength(2);

		// Both logs, merged, newest first.
		const log = await w.registry.listDeliveries(ep.id);
		expect(log.map((d) => d.eventId)).toEqual(["evt_2", "evt_1"]);
		expect(await w.registry.getDelivery(log[0].id)).toMatchObject({ eventId: "evt_2", status: "delivered" });
	});

	it("keeps a delivery queued before the move in the registry, and sends it from there", async () => {
		const w = world();
		const ep = w.endpoint();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		expect(w.store.listDeliveries(ep.id)[0].status).toBe("retrying");
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("shard");
		w.answers.set(URL_A, 200);
		advance(10 * 60_000);
		await w.runRegistry();
		expect(w.store.listDeliveries(ep.id)[0]).toMatchObject({ eventId: "evt_1", status: "delivered" });
		// Never handed to the shard.
		expect(w.shards.get(ep.id)?.db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get()).toMatchObject({ n: 0 });
	});

	it("signs with a rotated secret from the very next send", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		await w.registry.rotateSecret(ep.id, "whsec_second", Date.now());
		await w.event("evt_1");
		await w.runRegistry();
		await w.runShards();
		const req = w.sent.at(-1)!;
		expect(req.headers["x-cloudmail-signature"]).toBe(await signWebhook("whsec_second", Number(req.headers["x-cloudmail-timestamp"]), req.body));
	});

	it("reports the failure streak to the registry, unless the endpoint changed meanwhile", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		await w.runRegistry();
		await w.runShards();
		expect(w.store.getEndpoint(ep.id)).toMatchObject({ consecutiveFailures: 1 });
		expect((await w.registry.getEngine()).pending.shard).toBe(1);

		// A report carrying an old revision is ignored: a person's change wins.
		const row = (await w.registry.webhookShardRow(ep.id))!;
		advance(1000);
		await w.registry.updateEndpoint(ep.id, { name: "Renamed", now: Date.now() });
		const applied = await w.registry.applyShardStatus(ep.id, row.rev, {
			enabled: false,
			disabledReason: "stale",
			pausedAt: null,
			pausedReason: null,
			consecutiveFailures: 99,
			failingSince: null,
			lastSuccessAt: null,
			lastFailureAt: null,
			failingNoticeAt: null,
			pending: 0,
			// Switched off before the rename: the person's later change stands.
			updatedAt: row.row.updated_at as number,
		});
		expect(applied).toBe(false);
		expect(w.store.getEndpoint(ep.id)).toMatchObject({ enabled: true, name: "Renamed", consecutiveFailures: 1 });
	});

	it("rolls back: target legacy moves every endpoint home at once, and the shard still sends what it has", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		await w.runRegistry();
		await w.runShards();
		// An event whose hand-over failed: it may have reached the shard, so it stays the shard's.
		w.unreachable.add(ep.id);
		await w.event("evt_2");
		w.unreachable.delete(ep.id);

		const state = await w.registry.setEngineTarget("legacy");
		expect(state).toMatchObject({ target: "legacy", endpoints: { legacy: 1, shard: 0 }, handingOver: 1 });
		w.answers.set(URL_A, 200);
		advance(20_000);
		await w.runRegistry();
		await w.runShards();
		// evt_2 went out once, from the shard, not from the registry.
		expect((await w.registry.listDeliveries(ep.id)).find((d) => d.eventId === "evt_2")?.status).toBe("delivered");
		expect(w.store.listDeliveries(ep.id).find((d) => d.eventId === "evt_2")).toBeUndefined();
		// evt_1 retries from the shard on its own alarm.
		advance(10 * 60_000);
		await w.runShards();
		const log = await w.registry.listDeliveries(ep.id);
		expect(log.find((d) => d.eventId === "evt_1")?.status).toBe("delivered");
		// New events stay home, and the alarm does not move it back.
		await w.event("evt_3");
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("legacy");
		expect(w.store.listDeliveries(ep.id).find((d) => d.eventId === "evt_3")?.status).toBe("delivered");
		expect(w.sent.filter((r) => JSON.parse(r.body).id === "evt_2")).toHaveLength(1);
		// An event the shard already sent, replayed after the move home: not sent again.
		const before = w.sent.length;
		await w.event("evt_1");
		await w.runRegistry();
		expect(w.sent).toHaveLength(before);
	});

	it("falls back to the registry when a shard cannot be reached for 15 minutes, and loses nothing", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.unreachable.add(ep.id);
		await w.event("evt_1");
		await w.runRegistry();
		expect(w.sent).toHaveLength(0);
		expect((await w.registry.getEngine()).handingOver).toBe(1);
		for (let i = 0; i < 20; i++) {
			advance(60_000);
			await w.runRegistry();
		}
		expect(SHARD_FALLBACK_MS).toBeLessThanOrEqual(20 * 60_000);
		const now = w.store.getEndpoint(ep.id)!;
		expect(now.engine).toBe("legacy");
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1"]);
		expect((await w.registry.getEngine()).handingOver).toBe(0);
	});

	it("empties a deleted endpoint's shard, and forgets a deleted mailbox in it", async () => {
		const w = world();
		const a = w.endpoint("A");
		const b = w.endpoint("B", "https://hooks.example.com/b");
		await w.runRegistry();
		advance(20_000);
		await w.runRegistry();
		expect(w.store.getEndpoint(b.id)!.engine).toBe("shard");
		await w.event("evt_1", "gone@x.com");
		await w.event("evt_2", "kept@x.com");
		await w.runRegistry();
		await w.runShards();
		const count = (id: string) => (w.shards.get(id)!.db.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as { n: number }).n;
		expect(count(a.id)).toBe(2);

		await w.registry.forgetMailbox("gone@x.com");
		await w.settle();
		expect(count(a.id)).toBe(1);

		await w.registry.deleteEndpoint(b.id);
		await w.settle();
		const tables = w.shards.get(b.id)!.db.prepare(`SELECT name FROM sqlite_master WHERE name = 'webhook_deliveries'`).all();
		expect(tables).toHaveLength(0);
	});

	it("drops what waits for a switched-off endpoint on both sides", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		await w.runRegistry();
		await w.runShards();
		w.unreachable.add(ep.id);
		await w.event("evt_2");
		w.unreachable.delete(ep.id);
		await w.registry.updateEndpoint(ep.id, { enabled: false, now: Date.now() });
		expect((await w.registry.getEngine()).handingOver).toBe(0);
		advance(10 * 60_000);
		await w.runShards();
		const log = await w.registry.listDeliveries(ep.id);
		expect(log.find((d) => d.eventId === "evt_1")).toMatchObject({ status: "failed" });
		expect(w.sent.filter((r) => JSON.parse(r.body).id === "evt_2")).toHaveLength(0);
	});

	it("retries and tests through the shard", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		await w.runRegistry();
		await w.runShards();
		const [delivery] = await w.registry.listDeliveries(ep.id);
		w.answers.set(URL_A, 200);
		const result = await w.registry.retryDelivery(delivery.id);
		expect(result).toMatchObject({ outcome: "sent", delivery: { status: "delivered" } });
		const test = await w.registry.sendTest(ep.id, { eventId: "evt_test", type: "message.received", mailbox: "a@x.com", payload: "{}", now: Date.now() });
		expect(test).toMatchObject({ test: true, status: "delivered" });
		expect(endpointOfShardDelivery(test!.id)).toBe(ep.id);
	});

	it("does not move endpoints when shards are unavailable", async () => {
		const w = world();
		const ep = w.endpoint();
		w.registry.shardFor = null;
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("legacy");
		expect(await w.registry.getEngine()).toMatchObject({ available: false });
	});

	it("sends again once an endpoint its shard switched off is turned back on", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 410);
		await w.event("evt_1");
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)).toMatchObject({ enabled: false });
		w.answers.set(URL_A, 200);
		advance(1000);
		await w.registry.updateEndpoint(ep.id, { enabled: true, now: Date.now() });
		await w.event("evt_2");
		await w.runRegistry();
		await w.runShards();
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1", "evt_2"]);
	});

	it("keeps a switch-off its shard made, though the row moved on meanwhile", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 410);
		// While the shard sends, a leftover legacy attempt moves the row's revision.
		w.onRequest.fn = () => (w.store as unknown as { sql: { exec(q: string, ...b: unknown[]): unknown } }).sql.exec(`UPDATE webhook_endpoints SET rev = rev + 1 WHERE id = ?`, ep.id);
		await w.event("evt_1");
		await w.runRegistry();
		w.onRequest.fn = null;
		expect(w.store.getEndpoint(ep.id)).toMatchObject({ enabled: false, disabledReason: expect.stringMatching(/410/) });
	});

	it("does not send twice when a roll back comes during a hand-over", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		let open!: () => void;
		w.gates.set("whEnqueue", new Promise<void>((r) => (open = r)));
		const enqueued = w.registry.enqueue([{ eventId: "evt_1", type: "message.received", mailbox: "a@x.com", payload: JSON.stringify({ id: "evt_1" }), now: Date.now() }]);
		await enqueued;
		await Promise.resolve();
		await w.registry.setEngineTarget("legacy");
		open();
		w.gates.delete("whEnqueue");
		await w.settle();
		await w.runRegistry();
		await w.runShards();
		expect(w.sent.filter((r) => JSON.parse(r.body).id === "evt_1")).toHaveLength(1);
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("legacy");
	});

	it("leaves an endpoint home when a roll back comes while its shard answers the switch", async () => {
		const w = world();
		const ep = w.endpoint();
		let open!: () => void;
		w.gates.set("whPing", new Promise<void>((r) => (open = r)));
		await w.registry.kick();
		const switching = w.registry.alarm();
		await Promise.resolve();
		await w.registry.setEngineTarget("legacy");
		open();
		await switching;
		await w.settle();
		expect(w.store.getEndpoint(ep.id)!.engine).toBe("legacy");
	});

	it("sends what a paused shard held once an administrator adopts the endpoint", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		const verdict = { v: "lost" as "ok" | "lost" };
		const s = w.shard(ep.id);
		s.object.deps = { ...s.object.deps, shardEngine: () => ({ locked: async () => false, ownerVerdict: async () => verdict.v }) };
		await w.event("evt_1");
		await w.runRegistry();
		expect(w.store.getEndpoint(ep.id)!.pausedAt).not.toBeNull();
		expect(w.sent).toHaveLength(0);
		verdict.v = "ok";
		// Past the minute an owner verdict is reused.
		advance(2 * 60_000);
		await w.registry.adoptEndpoint(ep.id, { id: ADMIN, kind: "user" }, Date.now());
		await w.settle();
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1"]);
	});

	it("drops a deleted mailbox's events that wait to be handed over", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.unreachable.add(ep.id);
		await w.event("evt_1", "gone@x.com");
		expect((await w.registry.getEngine()).handingOver).toBe(1);
		await w.registry.forgetMailbox("gone@x.com");
		expect((await w.registry.getEngine()).handingOver).toBe(0);
	});

	it("sends once when a shard took a hand-over but its answer was lost, and a roll back came", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answerLost.add("whEnqueue");
		await w.event("evt_1");
		// The shard has it (and sends it); the registry heard a failure and keeps it to offer again.
		expect((await w.registry.getEngine()).handingOver).toBe(1);
		w.answerLost.delete("whEnqueue");
		await w.registry.setEngineTarget("legacy");
		// Offered before, so not moved home: it may already be in the shard.
		expect((await w.registry.getEngine()).handingOver).toBe(1);
		advance(60_000);
		await w.runRegistry();
		await w.runShards();
		expect((await w.registry.getEngine()).handingOver).toBe(0);
		expect(w.sent.filter((r) => JSON.parse(r.body).id === "evt_1")).toHaveLength(1);
		expect(w.store.listDeliveries(ep.id).filter((d) => d.eventId === "evt_1")).toHaveLength(0);
	});

	it("keeps a shard clean-up while the shard binding is missing, and runs it when it is back", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		await w.event("evt_1");
		await w.runShards();
		const binding = w.registry.shardFor;
		w.registry.shardFor = () => null;
		await w.registry.deleteEndpoint(ep.id);
		await w.settle();
		const tables = () => w.shards.get(ep.id)!.db.prepare(`SELECT name FROM sqlite_master WHERE name = 'webhook_deliveries'`).all();
		expect(tables()).toHaveLength(1);
		w.registry.shardFor = binding;
		advance(61 * 60_000);
		await w.runRegistry();
		expect(tables()).toHaveLength(0);
	});

	it("hands over only what is due, leaving a deferred hand-over to its time", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.unreachable.add(ep.id);
		await w.event("evt_1");
		w.unreachable.delete(ep.id);
		await w.event("evt_2");
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_2"]);
		expect((await w.registry.getEngine()).handingOver).toBe(1);
		advance(20_000);
		await w.runRegistry();
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_2", "evt_1"]);
	});

	it("keeps handing over while the licence holds overdue deliveries back", async () => {
		const w = world();
		const legacy = w.endpoint("Legacy", "https://hooks.example.com/legacy");
		const sharded = w.endpoint("Sharded", "https://hooks.example.com/sharded");
		w.registry.shardFor = ((orig) => (id: string) => (id === legacy.id ? null : orig!(id)))(w.registry.shardFor);
		await w.runRegistry();
		advance(20_000);
		await w.runRegistry();
		expect(w.store.getEndpoint(sharded.id)!.engine).toBe("shard");
		w.store.setEngine(legacy.id, "legacy", { holdUntil: Date.now() + 10 * 3_600_000 });
		w.answers.set("https://hooks.example.com/legacy", 500);
		await w.event("evt_1");
		// Locked from now on: the legacy retry is overdue but held; the shard's hand-over must still go.
		w.registry.lockedFn = async () => true;
		w.unreachable.add(sharded.id);
		await w.event("evt_2");
		w.unreachable.delete(sharded.id);
		advance(5 * 60_000);
		await w.runRegistry();
		expect((await w.registry.getEngine()).handingOver).toBe(0);
	});

	it("never queues an offered event at home on a roll back, also when the registry stopped before hearing back", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		// The registry stops mid-hand-over: the shard took it; nothing was acknowledged or deferred.
		w.unreachable.add(ep.id);
		await w.event("evt_1");
		w.unreachable.delete(ep.id);
		advance(20_000);
		const claimed = w.store.outboxDue(Date.now(), 10, 10, 60_000).get(ep.id)!;
		w.store.outboxMarkOffered(claimed.map((r) => r.id));
		await w.shard(ep.id).object.whEnqueue(ep.id, claimed.map((r) => ({ eventId: r.eventId, type: r.type, mailbox: r.mailbox, payload: r.payload, createdAt: r.createdAt })));
		await w.settle();
		advance(2 * 60_000);
		await w.registry.setEngineTarget("legacy");
		await w.runRegistry();
		await w.runShards();
		expect(w.sent.filter((r) => JSON.parse(r.body).id === "evt_1")).toHaveLength(1);
		expect(w.store.listDeliveries(ep.id).filter((d) => d.eventId === "evt_1")).toHaveLength(0);
	});

	it("arms a wake-up in a shard on a repeated hand-over that added nothing", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		w.answers.set(URL_A, 500);
		await w.event("evt_1");
		const s = w.shards.get(ep.id)!;
		s.state.alarm = null;
		const item = { eventId: "evt_1", type: "message.received" as const, mailbox: "a@x.com", payload: JSON.stringify({ id: "evt_1" }), createdAt: Date.now() };
		expect(await s.object.whEnqueue(ep.id, [item])).toEqual({ queued: 0 });
		expect(s.state.alarm).not.toBeNull();
	});

	it("fails a shard's queue whenever it reads its endpoint switched off", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		await w.registry.updateEndpoint(ep.id, { enabled: false, now: Date.now() });
		// The shard learns it is off, then gets an event the registry queued just before.
		await w.shard(ep.id).object.whKick(ep.id);
		const item = { eventId: "evt_late", type: "message.received" as const, mailbox: "a@x.com", payload: JSON.stringify({ id: "evt_late" }), createdAt: Date.now() };
		await w.shard(ep.id).object.whEnqueue(ep.id, [item]);
		await w.settle();
		advance(2 * 60_000);
		await w.runShards();
		await w.shard(ep.id).object.whKick(ep.id);
		const log = await w.registry.listDeliveries(ep.id);
		expect(log.find((d) => d.eventId === "evt_late")?.status).toBe("failed");
		expect(w.sent).toHaveLength(0);
	});

	it("keeps a wake-up in a shard locked by the licence on its very first hand-over", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		const lock = { on: true };
		const s = w.shard(ep.id);
		s.object.deps = { ...s.object.deps, shardEngine: () => ({ locked: async () => lock.on, ownerVerdict: async () => "ok" }) };
		await w.event("evt_1");
		expect(w.sent).toHaveLength(0);
		// The backstop fires while still locked: it must leave a retry behind.
		advance(2 * 60_000);
		await w.runShards();
		expect(w.sent).toHaveLength(0);
		expect(s.state.alarm).not.toBeNull();
		lock.on = false;
		advance(11 * 60_000);
		await w.runShards();
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1"]);
	});

	it("keeps a switch-off whose report did not get through, and reports it before reading the endpoint again", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		const s = w.shard(ep.id);
		const fail = { on: true };
		s.object.deps = {
			...s.object.deps,
			shardRegistry: () => ({
				webhookShardRow: (id: string) => w.registry.webhookShardRow(id),
				applyShardStatus: async (id: string, rev: number, st: never) => {
					if (fail.on) throw new Error("registry busy");
					return w.registry.applyShardStatus(id, rev, st);
				},
				noteShardPending: (id: string, n: number) => w.registry.noteShardPending(id, n),
			}),
		};
		w.answers.set(URL_A, 410);
		await w.event("evt_1");
		// Switched off in the shard; the registry did not hear it.
		expect(w.store.getEndpoint(ep.id)!.enabled).toBe(true);
		fail.on = false;
		await w.event("evt_2");
		await w.runShards();
		expect(w.store.getEndpoint(ep.id)!.enabled).toBe(false);
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1"]);
	});

	it("shows a locked shard's waiting deliveries, so a roll back waits for them", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		const s = w.shard(ep.id);
		s.object.deps = { ...s.object.deps, shardEngine: () => ({ locked: async () => true, ownerVerdict: async () => "ok" }) };
		await w.event("evt_1");
		expect((await w.registry.getEngine()).pending.shard).toBe(1);
	});

	it("moves endpoints while deliveries are still due: due work takes turns", async () => {
		const w = world();
		const busy = w.endpoint("Busy", "https://hooks.example.com/busy");
		w.store.setEngine(busy.id, "legacy", { holdUntil: Date.now() + 10 * 3_600_000 });
		w.answers.set("https://hooks.example.com/busy", 500);
		for (let i = 0; i < 60; i++) await w.event(`evt_${i}`);
		const waiting = w.endpoint("Waiting", "https://hooks.example.com/waiting");
		advance(10 * 60_000);
		// Deliveries stay due for several alarms (60 > one drain's 50); within a few
		// alarms, 15 s apart, the waiting endpoint still gets its turn.
		const stillDue = () => w.store.listDeliveries(busy.id, 100).filter((d) => d.status !== "delivered" && (d.nextAttemptAt ?? Infinity) <= Date.now()).length;
		let movedWhileDue = false;
		for (let i = 0; i < 4 && w.store.getEndpoint(waiting.id)!.engine !== "shard"; i++) {
			const due = stillDue() > 0;
			await w.registry.alarm();
			await w.settle();
			if (w.store.getEndpoint(waiting.id)!.engine === "shard") movedWhileDue = due;
			advance(15_000);
		}
		expect(w.store.getEndpoint(waiting.id)!.engine).toBe("shard");
		expect(movedWhileDue).toBe(true);
	});

	it("still reports first when storing the unreported revision fails too", async () => {
		const w = world();
		const ep = w.endpoint();
		await w.runRegistry();
		const s = w.shard(ep.id);
		const storage = (s.object as unknown as { ctx: { storage: { put: (k: string, v: unknown) => Promise<void> } } }).ctx.storage;
		const put = storage.put.bind(storage);
		storage.put = async (k: string, v: unknown) => {
			if (k === "webhook:unreported-rev") throw new Error("storage full");
			return put(k, v);
		};
		const fail = { on: true };
		s.object.deps = {
			...s.object.deps,
			shardRegistry: () => ({
				webhookShardRow: (id: string) => w.registry.webhookShardRow(id),
				applyShardStatus: async (id: string, rev: number, st: never) => {
					if (fail.on) throw new Error("registry busy");
					return w.registry.applyShardStatus(id, rev, st);
				},
				noteShardPending: (id: string, n: number) => w.registry.noteShardPending(id, n),
			}),
		};
		w.answers.set(URL_A, 410);
		await w.event("evt_1");
		fail.on = false;
		await w.event("evt_2");
		await w.runShards();
		expect(w.store.getEndpoint(ep.id)!.enabled).toBe(false);
		expect(w.sent.map((r) => JSON.parse(r.body).id)).toEqual(["evt_1"]);
	});
});
