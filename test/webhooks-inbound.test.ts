/**
 * Reliable inbound webhooks (phase 1): the `message.received` event id, the
 * MailboxDO outbox, the store's dedup and delivery policy, the owner re-check
 * and the trouble notices.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	INBOUND_EVENT_ID_RE,
	WEBHOOK_RETRY_AFTER_MAX_MS,
	WEBHOOK_RETRY_JITTER,
	bareMessageId,
	inboundEventId,
	jitterDelayMs,
	parseRetryAfterMs,
} from "../shared/webhooks";
import {
	OUTBOX_GRACE_MS,
	OUTBOX_MAX_AGE_MS,
	expireOutbox,
	flushOutbox,
	outboxNextAt,
	outboxRetryDelayMs,
	outboxSize,
	streamEventId,
	validInboundContext,
	writeOutboxRow,
	type InboundContext,
} from "../workers/durableObject/webhook-events";
import {
	DELIVERIES_KEPT_PER_ENDPOINT,
	WEBHOOK_EVENT_DEDUP_MS,
	WEBHOOK_HELD_MAX_MS,
	WebhookStore,
	type EnqueueInput,
	type WebhookEndpoint,
	type WebhookSql,
} from "../workers/lib/webhooks-store";
import { attemptDelivery } from "../workers/lib/webhooks-deliver";
import { OwnerCheckCache, checkEndpointOwner } from "../workers/lib/webhooks-access";
import {
	WEBHOOK_SETTINGS_PATH,
	buildWebhookNotice,
	notifyWebhookTrouble,
	webhookNoticeRecipients,
} from "../workers/lib/webhooks-notice";
import { webhookTroublePayload } from "../shared/push-policy";
import type { AccessIdentity, Principal } from "../workers/lib/authz";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 24, 12);

const bytes = (s: string) => new TextEncoder().encode(s);

afterEach(() => {
	vi.restoreAllMocks();
});

// ── Event id ────────────────────────────────────────────────────────

describe("inboundEventId", () => {
	it("is the same for every copy and redelivery of one message at one address", async () => {
		const a = await inboundEventId("Team@Example.com", "<abc.123@mail.example.org>", bytes("raw one"));
		const b = await inboundEventId("team@example.com", "abc.123@mail.example.org", bytes("raw two"));
		expect(a).toBe(b);
		expect(a).toMatch(INBOUND_EVENT_ID_RE);
	});

	it("differs per address and per message", async () => {
		const base = await inboundEventId("team@example.com", "<m1@x>", bytes("r"));
		expect(await inboundEventId("sales@example.com", "<m1@x>", bytes("r"))).not.toBe(base);
		expect(await inboundEventId("team@example.com", "<m2@x>", bytes("r"))).not.toBe(base);
	});

	it("falls back to the raw MIME when there is no Message-ID", async () => {
		const a = await inboundEventId("team@example.com", null, bytes("same raw"));
		const b = await inboundEventId("team@example.com", "", bytes("same raw"));
		const c = await inboundEventId("team@example.com", null, bytes("other raw"));
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(INBOUND_EVENT_ID_RE);
		// A Message-ID equal to the raw text must not collide with the raw form.
		expect(await inboundEventId("team@example.com", "same raw", bytes("x"))).not.toBe(a);
	});

	it("strips angle brackets from a Message-ID", () => {
		expect(bareMessageId(" <a@b> ")).toBe("a@b");
		expect(bareMessageId("a@b (comment)")).toBe("a@b");
		expect(bareMessageId("")).toBeNull();
		expect(bareMessageId(null)).toBeNull();
	});
});

// ── Retry helpers ───────────────────────────────────────────────────

describe("retry helpers", () => {
	it("moves a wait by at most ±20%", () => {
		expect(WEBHOOK_RETRY_JITTER).toBe(0.2);
		expect(jitterDelayMs(1000, () => 0)).toBe(800);
		expect(jitterDelayMs(1000, () => 0.5)).toBe(1000);
		expect(jitterDelayMs(1000, () => 0.999999)).toBe(1200);
		for (let i = 0; i < 200; i++) {
			const d = jitterDelayMs(HOUR);
			expect(d).toBeGreaterThanOrEqual(0.8 * HOUR);
			expect(d).toBeLessThanOrEqual(1.2 * HOUR);
		}
	});

	it("reads Retry-After as seconds or a date, clamped to one minute .. one day", () => {
		expect(parseRetryAfterMs("120", T0)).toBe(120_000);
		expect(parseRetryAfterMs("0", T0)).toBe(MIN);
		expect(parseRetryAfterMs("9999999", T0)).toBe(WEBHOOK_RETRY_AFTER_MAX_MS);
		expect(parseRetryAfterMs(new Date(T0 + 2 * HOUR).toUTCString(), T0)).toBe(2 * HOUR);
		expect(parseRetryAfterMs(new Date(T0 - HOUR).toUTCString(), T0)).toBe(MIN);
		expect(parseRetryAfterMs("soon", T0)).toBeNull();
		expect(parseRetryAfterMs(null, T0)).toBeNull();
	});
});

// ── Outbox ──────────────────────────────────────────────────────────

describe("inbound outbox", () => {
	const ID1 = `evt_recv_${"1".repeat(32)}`;
	const ID2 = `evt_recv_${"2".repeat(32)}`;
	const inbound = (eventId: string, over: Partial<InboundContext> = {}): InboundContext => ({
		eventId,
		mailbox: "support@example.com",
		deliveredTo: "team@example.com",
		via: "group",
		...over,
	});
	const hooksWith = (enqueue: (events: EnqueueInput[]) => Promise<{ queued: number }>) => ({
		enqueue,
		wantedTypes: async () => [],
	});

	it("forwards rows past the grace period, and the ones asked for now, then deletes them", async () => {
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "m1", subject: "Printer on fire" });
		insert({ id: "m2" });
		writeOutboxRow(ctx, "m1", inbound(ID1), T0);
		writeOutboxRow(ctx, "m2", inbound(ID2), T0 + 20_000);
		const enqueue = vi.fn(async (events: EnqueueInput[]) => ({ queued: events.length }));
		const hooks = hooksWith(enqueue);

		expect(await flushOutbox(ctx, { hooks, stream: null }, { readyBefore: T0 - 1 })).toBe(0);
		expect(enqueue).not.toHaveBeenCalled();

		expect(await flushOutbox(ctx, { hooks, stream: null }, { readyBefore: T0 - 1, emailIds: ["m2"] })).toBe(1);
		expect(outboxSize(ctx)).toBe(1);
		const forced = enqueue.mock.calls[0][0][0];
		expect(forced.eventId).toBe(ID2);
		expect(forced.deliveredTo).toBe("team@example.com");
		expect(JSON.parse(forced.payload)).toMatchObject({
			id: ID2,
			type: "message.received",
			mailbox: "support@example.com",
			delivered_to: "team@example.com",
			via: "group",
			data: { id: "m2" },
		});

		expect(await flushOutbox(ctx, { hooks, stream: null }, { readyBefore: T0 })).toBe(1);
		expect(JSON.parse(enqueue.mock.calls[1][0][0].payload).data.subject).toBe("Printer on fire");
		expect(outboxSize(ctx)).toBe(0);
	});

	it("keeps rows the webhook object refused, and never lets the stream hold them back", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "m1" });
		writeOutboxRow(ctx, "m1", inbound(ID1), T0);

		const publish = vi.fn(async (events: EnqueueInput[]) => ({ published: events.length }));
		const down = hooksWith(async () => {
			throw new Error("down");
		});
		await expect(flushOutbox(ctx, { hooks: down, stream: { publish } }, { readyBefore: T0 })).rejects.toThrow("down");
		expect(outboxSize(ctx)).toBe(1);
		// Each member copy is its own stream event; the payload id is unchanged.
		const streamed = publish.mock.calls[0][0][0];
		expect(streamed.eventId).toBe(streamEventId(ID1, "support@example.com"));
		expect(JSON.parse(streamed.payload).id).toBe(ID1);

		const broken = {
			publish: vi.fn(async () => {
				throw new Error("stream down");
			}),
		};
		const enqueue = vi.fn(async () => ({ queued: 1 }));
		expect(await flushOutbox(ctx, { hooks: hooksWith(enqueue), stream: broken }, { readyBefore: T0 })).toBe(1);
		expect(enqueue).toHaveBeenCalledTimes(1);
		expect(outboxSize(ctx)).toBe(0);
	});

	it("ignores a repeated event id and drops a row whose message is gone", async () => {
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "m1" });
		writeOutboxRow(ctx, "m1", inbound(ID1), T0);
		writeOutboxRow(ctx, "m1", inbound(ID1), T0 + 5);
		expect(outboxSize(ctx)).toBe(1);
		writeOutboxRow(ctx, "deleted-before-flush", inbound(ID2), T0);

		const enqueue = vi.fn(async (events: EnqueueInput[]) => ({ queued: events.length }));
		expect(await flushOutbox(ctx, { hooks: hooksWith(enqueue), stream: null }, { readyBefore: T0 + 10 })).toBe(1);
		expect(enqueue.mock.calls[0][0]).toHaveLength(1);
		expect(outboxSize(ctx)).toBe(0);
	});

	it("knows when the next row is ready, expires old rows, and backs off failed flushes", () => {
		const { ctx, insert } = mailboxSqlite();
		insert({ id: "m1" });
		expect(outboxNextAt(ctx)).toBeNull();
		writeOutboxRow(ctx, "m1", inbound(ID1), T0);
		expect(outboxNextAt(ctx)).toBe(T0 + OUTBOX_GRACE_MS);
		expect(expireOutbox(ctx, T0 + OUTBOX_MAX_AGE_MS)).toBe(0);
		expect(expireOutbox(ctx, T0 + OUTBOX_MAX_AGE_MS + 1)).toBe(1);
		expect(outboxSize(ctx)).toBe(0);

		expect(outboxRetryDelayMs(0)).toBe(MIN);
		expect(outboxRetryDelayMs(1)).toBe(MIN);
		expect(outboxRetryDelayMs(2)).toBe(5 * MIN);
		expect(outboxRetryDelayMs(3)).toBe(15 * MIN);
		expect(outboxRetryDelayMs(40)).toBe(15 * MIN);
	});

	it("accepts only a well-formed inbound context, normalised", () => {
		expect(validInboundContext({ eventId: ID1, mailbox: " Support@Example.com ", deliveredTo: "TEAM@example.com", via: "alias" })).toEqual({
			eventId: ID1,
			mailbox: "support@example.com",
			deliveredTo: "team@example.com",
			via: "alias",
		});
		const good = inbound(ID1);
		expect(validInboundContext(null)).toBeNull();
		expect(validInboundContext({ ...good, eventId: "evt_recv_short" })).toBeNull();
		expect(validInboundContext({ ...good, via: "carrier pigeon" })).toBeNull();
		expect(validInboundContext({ ...good, mailbox: "not an address" })).toBeNull();
		expect(validInboundContext({ ...good, deliveredTo: `${"a".repeat(320)}@x.com` })).toBeNull();
	});
});

// ── Store ───────────────────────────────────────────────────────────

function sqliteAdapter(db: DatabaseSync): { sql: WebhookSql; tx: <T>(fn: () => T) => T } {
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

describe("WebhookStore, reliable inbound", () => {
	let db: DatabaseSync;
	let store: WebhookStore;

	beforeEach(() => {
		db = new DatabaseSync(":memory:");
		const { sql, tx } = sqliteAdapter(db);
		store = new WebhookStore(sql, tx, { random: () => 0.5 });
	});

	function endpoint(overrides: Partial<Parameters<WebhookStore["createEndpoint"]>[0]> = {}) {
		return store.createEndpoint({
			name: "Jira",
			url: "https://hooks.example.com/",
			secret: "whsec_abcd1234",
			events: ["message.received"],
			mailboxes: null,
			enabled: true,
			createdBy: "owner@x.com",
			createdByKind: "user",
			now: T0,
			...overrides,
		});
	}

	function event(id: string, mailbox = "a@x.com", now = T0, deliveredTo?: string): EnqueueInput {
		return {
			eventId: id,
			type: "message.received",
			mailbox,
			...(deliveredTo ? { deliveredTo } : {}),
			payload: `{"id":"${id}"}`,
			now,
		};
	}

	/** Queue one fresh event and record one attempt on it. */
	function attemptOn(ep: WebhookEndpoint, id: string, now: number, outcome: Parameters<WebhookStore["recordAttempt"]>[1]) {
		store.enqueue(event(id, "a@x.com", now));
		const delivery = store.listDeliveries(ep.id, 1)[0];
		const due = store.claimOne(delivery.id, now)!;
		return store.recordAttempt(due.id, outcome, now)!;
	}

	it("remembers a sent event after its delivery row is pruned, for 14 days", () => {
		endpoint();
		expect(store.enqueue(event("e1"))).toBe(1);
		db.exec("DELETE FROM webhook_deliveries");
		expect(store.enqueue(event("e1"))).toBe(0);
		expect(store.enqueue(event("e1", "a@x.com", T0 + WEBHOOK_EVENT_DEDUP_MS - 1))).toBe(0);
		expect(store.enqueue(event("e1", "a@x.com", T0 + WEBHOOK_EVENT_DEDUP_MS + 1))).toBe(1);
	});

	it("matches an endpoint on the group address and sends a group message to it once", () => {
		const group = endpoint({ mailboxes: ["team@x.com"] });
		const alice = endpoint({ mailboxes: ["alice@x.com"] });
		const bob = endpoint({ mailboxes: ["bob@x.com"] });
		// The same event id on every member copy.
		expect(store.enqueue(event("g1", "alice@x.com", T0, "Team@x.com"))).toBe(2);
		expect(store.enqueue(event("g1", "bob@x.com", T0, "team@x.com"))).toBe(1);
		expect(store.listDeliveries(group.id)).toHaveLength(1);
		expect(store.listDeliveries(alice.id)).toHaveLength(1);
		expect(store.listDeliveries(bob.id)).toHaveLength(1);
		expect(store.wantedTypes("alice@x.com", "TEAM@x.com")).toEqual(["message.received"]);
		expect(store.wantedTypes("carol@x.com")).toEqual([]);
		expect(store.wantedTypes("carol@x.com", "team@x.com")).toEqual(["message.received"]);
	});

	it("switches an endpoint off at once on 410 Gone, but not for a test", () => {
		const ep = endpoint();
		const test = store.createTestDelivery(ep.id, event("t1"))!;
		const testResult = store.recordAttempt(store.claimOne(test, T0)!.id, { statusCode: 410, durationMs: 1, error: null }, T0)!;
		expect(testResult.endpointDisabled).toBe(false);
		expect(store.getEndpoint(ep.id)!.enabled).toBe(true);

		store.enqueue(event("waiting", "a@x.com", T0));
		const result = attemptOn(ep, "e1", T0 + 1, { statusCode: 410, durationMs: 1, error: null });
		expect(result.delivery.status).toBe("failed");
		expect(result.endpointDisabled).toBe(true);
		expect(result.notice).toBe("disabled");
		const off = store.getEndpoint(ep.id)!;
		expect(off.enabled).toBe(false);
		expect(off.disabledReason).toMatch(/410 Gone/);
		expect(store.listDeliveries(ep.id, 10).every((d) => d.status === "failed")).toBe(true);
	});

	it("does not retry a delivery the receiver aborted, and ends the failure streak", () => {
		const ep = endpoint();
		attemptOn(ep, "e1", T0, { statusCode: 500, durationMs: 1, error: null });
		expect(store.getEndpoint(ep.id)!.consecutiveFailures).toBe(1);
		const { delivery, notice } = attemptOn(ep, "e2", T0 + 1, {
			statusCode: 422,
			durationMs: 1,
			error: null,
			abort: true,
		});
		expect(delivery.status).toBe("failed");
		expect(delivery.nextAttemptAt).toBeNull();
		expect(delivery.lastError).toMatch(/asked not to retry/);
		expect(notice).toBeNull();
		const after = store.getEndpoint(ep.id)!;
		expect(after.consecutiveFailures).toBe(0);
		expect(after.enabled).toBe(true);
	});

	it("waits as long as Retry-After asks on 429 and 503, up to a day, and ignores it otherwise", () => {
		const ep = endpoint();
		const r429 = attemptOn(ep, "e1", T0, { statusCode: 429, durationMs: 1, error: null, retryAfterMs: 10 * MIN });
		expect(r429.delivery.nextAttemptAt).toBe(T0 + 10 * MIN);
		const r503 = attemptOn(ep, "e2", T0 + 1, { statusCode: 503, durationMs: 1, error: null, retryAfterMs: 5 * DAY });
		expect(r503.delivery.nextAttemptAt).toBe(T0 + 1 + DAY);
		const r500 = attemptOn(ep, "e3", T0 + 2, { statusCode: 500, durationMs: 1, error: null, retryAfterMs: 10 * MIN });
		expect(r500.delivery.nextAttemptAt).toBe(T0 + 2 + MIN);
	});

	it("puts jitter on scheduled retries", () => {
		const { sql, tx } = sqliteAdapter(new DatabaseSync(":memory:"));
		const low = new WebhookStore(sql, tx, { random: () => 0 });
		low.createEndpoint({
			name: "x",
			url: "https://hooks.example.com/",
			secret: "whsec_1234",
			events: ["message.received"],
			mailboxes: null,
			enabled: true,
			createdBy: null,
			now: T0,
		});
		low.enqueue(event("e1"));
		const [due] = low.claimDue(T0, 1);
		const { delivery } = low.recordAttempt(due.id, { statusCode: 500, durationMs: 1, error: null }, T0)!;
		expect(delivery.nextAttemptAt).toBe(T0 + 0.8 * MIN);
	});

	it("leaves the failure streak alone on test sends, pass or fail", () => {
		const ep = endpoint();
		attemptOn(ep, "e1", T0, { statusCode: 500, durationMs: 1, error: null });
		const test = (id: string, statusCode: number, now: number) => {
			const deliveryId = store.createTestDelivery(ep.id, event(id))!;
			return store.recordAttempt(store.claimOne(deliveryId, now)!.id, { statusCode, durationMs: 1, error: null }, now)!;
		};
		expect(test("t1", 500, T0 + 2 * HOUR).notice).toBeNull();
		expect(store.getEndpoint(ep.id)!.consecutiveFailures).toBe(1);
		test("t2", 204, T0 + 3 * HOUR);
		expect(store.getEndpoint(ep.id)!.consecutiveFailures).toBe(1);
		expect(store.getEndpoint(ep.id)!.lastSuccessAt).toBeNull();
	});

	it("says once per streak, after an hour, that an endpoint is failing", () => {
		const ep = endpoint();
		const fail = { statusCode: 500, durationMs: 1, error: null };
		expect(attemptOn(ep, "e1", T0, fail).notice).toBeNull();
		expect(attemptOn(ep, "e2", T0 + 30 * MIN, fail).notice).toBeNull();
		expect(attemptOn(ep, "e3", T0 + HOUR, fail).notice).toBe("failing");
		expect(attemptOn(ep, "e4", T0 + 2 * HOUR, fail).notice).toBeNull();
		attemptOn(ep, "ok", T0 + 3 * HOUR, { statusCode: 200, durationMs: 1, error: null });
		expect(attemptOn(ep, "e5", T0 + 4 * HOUR, fail).notice).toBeNull();
		expect(attemptOn(ep, "e6", T0 + 5 * HOUR, fail).notice).toBe("failing");
	});

	it("holds a paused endpoint's deliveries, still queues new events, and resumes on adopt", () => {
		const ep = endpoint({ createdByKind: undefined });
		expect(store.getEndpointOwner(ep.id)).toEqual({ id: "owner@x.com", kind: "user" });
		// An endpoint created before its owner's kind was recorded.
		db.prepare(`UPDATE webhook_endpoints SET created_by_kind = NULL WHERE id = ?`).run(ep.id);
		expect(store.getEndpointOwner(ep.id)).toEqual({ id: "owner@x.com", kind: null });
		store.enqueue(event("e1"));
		expect(store.claimDue(T0, 10)).toHaveLength(1);

		expect(store.pauseEndpoint(ep.id, "Owner lost access", T0 + 1)).toBe(true);
		expect(store.pauseEndpoint(ep.id, "Owner lost access", T0 + 2)).toBe(false);
		const paused = store.getEndpoint(ep.id)!;
		expect(paused.pausedAt).toBe(T0 + 1);
		expect(paused.pausedReason).toBe("Owner lost access");
		expect(store.enqueue(event("e2"))).toBe(1);
		expect(store.claimDue(T0 + 3, 10)).toHaveLength(0);
		expect(store.nextWakeAt()).toBeNull();

		const adopted = store.adoptEndpoint(ep.id, { id: "admin@x.com", kind: "user" }, T0 + 4)!;
		expect(adopted.pausedAt).toBeNull();
		expect(adopted.createdBy).toBe("admin@x.com");
		expect(store.getEndpointOwner(ep.id)).toEqual({ id: "admin@x.com", kind: "user" });
		// The pause gave the first claim back, so both are due now.
		expect(store.claimDue(T0 + 5, 10)).toHaveLength(2);
	});

	it("lifts a pause only when the mailbox list really changes", () => {
		const ep = endpoint({ mailboxes: ["a@x.com", "b@x.com"] });
		store.pauseEndpoint(ep.id, "Owner lost access", T0);
		expect(store.updateEndpoint(ep.id, { name: "Renamed", now: T0 + 1 })!.pausedAt).toBe(T0);
		expect(store.updateEndpoint(ep.id, { mailboxes: ["b@x.com", "a@x.com"], now: T0 + 2 })!.pausedAt).toBe(T0);
		expect(store.updateEndpoint(ep.id, { mailboxes: ["a@x.com"], now: T0 + 3 })!.pausedAt).toBeNull();
	});

	it("defers claimed deliveries without counting an attempt", () => {
		endpoint();
		store.enqueue(event("e1"));
		const [due] = store.claimDue(T0, 10);
		store.deferDeliveries([due.id], T0 + 5 * MIN);
		expect(store.claimDue(T0 + 1, 10)).toHaveLength(0);
		expect(store.nextWakeAt()).toBe(T0 + 5 * MIN);
		const [again] = store.claimDue(T0 + 5 * MIN, 10);
		expect(again.attempt).toBe(1);
	});

	it("fails deliveries a paused endpoint held for more than three days", () => {
		const paused = endpoint({ mailboxes: ["a@x.com"] });
		const running = endpoint({ mailboxes: ["a@x.com"], enabled: true });
		store.enqueue(event("e1"));
		store.pauseEndpoint(paused.id, "Owner lost access", T0);
		expect(store.failHeldDeliveries(T0 + WEBHOOK_HELD_MAX_MS - 1)).toBe(0);
		expect(store.failHeldDeliveries(T0 + WEBHOOK_HELD_MAX_MS + 1)).toBe(1);
		const [held] = store.listDeliveries(paused.id);
		expect(held.status).toBe("failed");
		expect(held.lastError).toMatch(/paused/);
		expect(store.listDeliveries(running.id)[0].status).toBe("pending");
	});

	it("holds a delivery queued before the pause for three days from the pause", () => {
		const ep = endpoint();
		store.enqueue(event("e1"));
		store.pauseEndpoint(ep.id, "Owner lost access", T0 + 2 * DAY);
		expect(store.failHeldDeliveries(T0 + WEBHOOK_HELD_MAX_MS + 1)).toBe(0);
		expect(store.failHeldDeliveries(T0 + 2 * DAY + WEBHOOK_HELD_MAX_MS - 1)).toBe(0);
		expect(store.failHeldDeliveries(T0 + 2 * DAY + WEBHOOK_HELD_MAX_MS + 1)).toBe(1);
	});

	it("trims a paused endpoint's log once its held deliveries fail", () => {
		const ep = endpoint();
		store.pauseEndpoint(ep.id, "Owner lost access", T0);
		for (let i = 0; i < DELIVERIES_KEPT_PER_ENDPOINT + 30; i++) store.enqueue(event(`held${i}`, "a@x.com", T0 + i));
		expect(store.failHeldDeliveries(T0 + DELIVERIES_KEPT_PER_ENDPOINT + 30 + WEBHOOK_HELD_MAX_MS)).toBe(DELIVERIES_KEPT_PER_ENDPOINT + 30);
		const left = db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ?`).get(ep.id) as { n: number };
		expect(Number(left.n)).toBe(DELIVERIES_KEPT_PER_ENDPOINT);
	});

	it("adopts only an endpoint that exists", () => {
		expect(store.adoptEndpoint("wh_missing", { id: "admin@x.com", kind: "user" }, T0)).toBeNull();
	});

	it("forgets a deleted mailbox: its endpoints, its address on shared ones, and its deliveries", () => {
		const only = endpoint({ mailboxes: ["gone@x.com"] });
		const shared = endpoint({ mailboxes: ["gone@x.com", "keep@x.com"] });
		const all = endpoint({ mailboxes: null });
		expect(store.enqueue(event("e1", "gone@x.com"))).toBe(3);
		expect(store.enqueue(event("e2", "keep@x.com"))).toBe(2);

		const result = store.forgetMailbox("Gone@x.com", T0 + 1);
		expect(result).toEqual({ deleted: [only.id], updated: [shared.id] });
		expect(store.getEndpoint(only.id)).toBeNull();
		expect(store.getEndpoint(shared.id)!.mailboxes).toEqual(["keep@x.com"]);
		expect(store.getEndpoint(all.id)!.mailboxes).toBeNull();
		expect(store.listDeliveries(all.id).map((d) => d.mailbox)).toEqual(["keep@x.com"]);
		expect(store.listDeliveries(shared.id).map((d) => d.mailbox)).toEqual(["keep@x.com"]);
		const left = db.prepare(`SELECT COUNT(*) AS n FROM webhook_event_dedup WHERE endpoint_id = ?`).get(only.id) as { n: number };
		expect(Number(left.n)).toBe(0);
	});

	it("seeds the dedup table from existing deliveries when migrating", () => {
		const ep = endpoint();
		store.enqueue(event("old"));
		store.createTestDelivery(ep.id, event("t1"));
		// Back to the state before 0002.
		db.exec(`DROP TABLE webhook_event_dedup`);
		for (const col of ["created_by_kind", "paused_at", "paused_reason", "failing_notice_at"]) {
			db.exec(`ALTER TABLE webhook_endpoints DROP COLUMN ${col}`);
		}
		db.exec(`DELETE FROM applied_migrations WHERE name = '0002_reliable_inbound'`);

		const { sql, tx } = sqliteAdapter(db);
		const migrated = new WebhookStore(sql, tx, { random: () => 0.5 });
		const seeded = db.prepare(`SELECT event_id FROM webhook_event_dedup ORDER BY event_id`).all() as { event_id: string }[];
		expect(seeded.map((r) => r.event_id)).toEqual(["old"]);
		expect(migrated.enqueue(event("old"))).toBe(0);
		expect(migrated.getEndpoint(ep.id)!.pausedAt).toBeNull();
	});
});

// ── Delivery attempt headers ────────────────────────────────────────

describe("attemptDelivery answers", () => {
	const due = {
		id: "whd_1",
		endpointId: "wh_1",
		url: "https://hooks.example.com/in",
		secret: "whsec_k",
		eventType: "message.received" as const,
		payload: '{"id":"evt_1"}',
		attempt: 1,
	};
	const answer = (status: number, headers: Record<string, string>) =>
		attemptDelivery(due, { fetch: (async () => new Response("no", { status, headers })) as never, now: () => T0 });

	it("reads Retry-After on 429 and 503 only", async () => {
		expect((await answer(429, { "Retry-After": "120" })).retryAfterMs).toBe(120_000);
		expect((await answer(503, { "Retry-After": "30" })).retryAfterMs).toBe(MIN);
		expect(await answer(500, { "Retry-After": "120" })).not.toHaveProperty("retryAfterMs");
	});

	it("reads webhook-delivery: abort-message", async () => {
		expect((await answer(422, { "webhook-delivery": "Abort-Message" })).abort).toBe(true);
		expect(await answer(422, { "webhook-delivery": "retry" })).not.toHaveProperty("abort");
	});

	it("adds nothing to a success", async () => {
		const ok = await attemptDelivery(due, {
			fetch: (async () => new Response("ok", { status: 200, headers: { "Retry-After": "5", "webhook-delivery": "abort-message" } })) as never,
			now: () => T0,
		});
		expect(ok).toEqual({ statusCode: 200, durationMs: 0, error: null });
	});
});

// ── Owner re-check ──────────────────────────────────────────────────

describe("checkEndpointOwner", () => {
	const admin = (id: string): Principal => ({
		identity: { kind: "user", id, subject: null },
		role: "admin",
		mailboxes: null,
		access: null,
		enforced: true,
		developmentBypass: false,
	});
	const memberOwning = (id: string, mailbox: string): Principal => ({
		identity: { kind: "user", id, subject: null },
		role: "member",
		mailboxes: [mailbox],
		access: [{ id: mailbox, role: "owner" }],
		enforced: true,
		developmentBypass: false,
	});
	const stranger = (identity: AccessIdentity | null): Principal => ({
		identity,
		role: "member",
		mailboxes: [],
		access: [],
		enforced: true,
		developmentBypass: false,
	});
	const env = {} as never;

	it("keeps an endpoint whose owner still manages every mailbox it covers", async () => {
		const verdict = await checkEndpointOwner(env, { id: "a@x.com", kind: "user" }, ["a@x.com"], {
			principalFor: async () => memberOwning("a@x.com", "a@x.com"),
		});
		expect(verdict).toBe("ok");
	});

	it("loses a demoted administrator's all-mailbox endpoint and a removed member's", async () => {
		const demoted = await checkEndpointOwner(env, { id: "a@x.com", kind: "user" }, null, {
			principalFor: async () => memberOwning("a@x.com", "a@x.com"),
		});
		expect(demoted).toBe("lost");
		const removed = await checkEndpointOwner(env, { id: "a@x.com", kind: "user" }, ["support@x.com"], {
			principalFor: async (identity) => stranger(identity),
		});
		expect(removed).toBe("lost");
	});

	it("answers unknown, not lost, when authority cannot be read", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const verdict = await checkEndpointOwner(env, { id: "a@x.com", kind: "user" }, ["a@x.com"], {
			principalFor: async () => {
				throw new Error("R2 unavailable");
			},
		});
		expect(verdict).toBe("unknown");
	});

	it("tries a person, then a service token, for an owner stored without its kind", async () => {
		const seen: (AccessIdentity | null)[] = [];
		const verdict = await checkEndpointOwner(env, { id: "ci-bot", kind: null }, null, {
			principalFor: async (identity) => {
				seen.push(identity);
				return identity?.kind === "service" ? { ...admin("ci-bot"), identity } : stranger(identity);
			},
		});
		expect(verdict).toBe("ok");
		expect(seen.map((i) => i?.kind)).toEqual(["user", "service"]);
	});

	it("judges an endpoint with no owner as nobody", async () => {
		const seen: (AccessIdentity | null)[] = [];
		const verdict = await checkEndpointOwner(env, { id: null, kind: null }, ["a@x.com"], {
			principalFor: async (identity) => {
				seen.push(identity);
				return stranger(identity);
			},
		});
		expect(verdict).toBe("lost");
		expect(seen).toEqual([null]);
	});

	it("caches ok for a minute per owner and mailbox list, and never caches lost", async () => {
		let answer: "ok" | "lost" = "ok";
		const check = vi.fn(async () => answer);
		const cache = new OwnerCheckCache(check);
		const owner = { id: "a@x.com", kind: "user" as const };
		expect(await cache.verdict(owner, ["a@x.com"], T0)).toBe("ok");
		expect(await cache.verdict(owner, ["a@x.com"], T0 + 30_000)).toBe("ok");
		expect(check).toHaveBeenCalledTimes(1);
		expect(await cache.verdict(owner, ["a@x.com", "b@x.com"], T0 + 30_000)).toBe("ok");
		expect(check).toHaveBeenCalledTimes(2);
		answer = "lost";
		expect(await cache.verdict(owner, ["a@x.com"], T0 + 61_000)).toBe("lost");
		expect(await cache.verdict(owner, ["a@x.com"], T0 + 62_000)).toBe("lost");
		expect(check).toHaveBeenCalledTimes(4);
	});
});

// ── Notices ─────────────────────────────────────────────────────────

describe("webhook trouble notices", () => {
	const endpoint: WebhookEndpoint = {
		id: "wh_1",
		name: "Jira <b>tickets</b>",
		url: "https://hooks.slack.com/services/T000/B000/SECRETTOKEN?key=SECRETKEY",
		events: ["message.received"],
		mailboxes: ["support@x.com"],
		enabled: true,
		disabledReason: null,
		pausedReason: null,
		pausedAt: null,
		secretHint: "1234",
		createdBy: "owner@x.com",
		createdAt: T0,
		updatedAt: T0,
		consecutiveFailures: 3,
		lastSuccessAt: null,
		lastFailureAt: T0,
	};

	it("names the host but never the URL's path or query", () => {
		const notice = buildWebhookNotice({ endpoint, trouble: "failing", lastError: "HTTP 500: boom", url: "https://mail.x.com/settings/webhooks" });
		const all = `${notice.subject}\n${notice.text}\n${notice.html}`;
		expect(all).toContain("hooks.slack.com");
		expect(all).not.toContain("SECRETTOKEN");
		expect(all).not.toContain("SECRETKEY");
		expect(notice.subject).toBe("Webhook failing: Jira <b>tickets</b>");
		expect(notice.text).toContain("Last error: HTTP 500: boom");
		expect(notice.html).toContain("Jira &lt;b&gt;tickets&lt;/b&gt;");
		expect(notice.html).not.toContain("<b>tickets</b>");
	});

	it("links only to an http(s) settings page", () => {
		const notice = buildWebhookNotice({ endpoint, trouble: "failing", lastError: null, url: "javascript:alert(1)" });
		expect(notice.html).not.toContain("javascript:");
		expect(notice.text).toContain("Open Settings -> Webhooks.");
	});

	it("words each kind of trouble and falls back when the origin is unknown", () => {
		const disabled = buildWebhookNotice({
			endpoint: { ...endpoint, enabled: false, disabledReason: "Disabled because the endpoint answered 410 Gone." },
			trouble: "disabled",
			lastError: null,
			url: null,
		});
		expect(disabled.subject).toMatch(/^Webhook switched off/);
		expect(disabled.text).toContain("Reason: Disabled because the endpoint answered 410 Gone.");
		expect(disabled.text).toContain("Open Settings -> Webhooks.");
		expect(buildWebhookNotice({ endpoint, trouble: "paused", lastError: null, url: null }).subject).toMatch(/^Webhook paused/);
	});

	it("builds a push payload that opens webhook settings", () => {
		const payload = webhookTroublePayload({ endpointId: "wh_1", name: "Jira", trouble: "paused", path: WEBHOOK_SETTINGS_PATH });
		expect(payload).toMatchObject({ kind: "webhook", tag: "webhook:wh_1:paused", url: "/settings/webhooks" });
		expect(payload.body).toContain("Jira");
	});

	function grantsBucket(grants: Record<string, unknown>[]) {
		const objects = grants.map((g, i) => ({ key: `access/users/${i}.json`, record: g }));
		return {
			list: async () => ({ objects: objects.map((o) => ({ key: o.key })), truncated: false }),
			get: async (key: string) => {
				const found = objects.find((o) => o.key === key);
				return found ? { json: async () => found.record } : null;
			},
		};
	}

	it("tells the administrators and the owner, but only administrators about a pause", async () => {
		const env = {
			AUTH_MODE: "access",
			ADMIN_EMAILS: "admin@x.com",
			BUCKET: grantsBucket([
				{ id: "granted-admin@x.com", role: "admin", mailboxes: [] },
				{ id: "member@x.com", role: "member", mailboxes: ["support@x.com"] },
			]),
		} as never;
		const failing = await webhookNoticeRecipients(env, { endpoint, trouble: "failing", lastError: null });
		expect(failing.sort()).toEqual(["admin@x.com", "granted-admin@x.com", "owner@x.com"]);
		const paused = await webhookNoticeRecipients(env, { endpoint, trouble: "paused", lastError: null });
		expect(paused.sort()).toEqual(["admin@x.com", "granted-admin@x.com"]);
	});

	it("keeps the endpoint's owner when there are ten or more administrators", async () => {
		const admins = Array.from({ length: 12 }, (_, i) => `admin${i}@x.com`).join(",");
		const env = { AUTH_MODE: "access", ADMIN_EMAILS: admins, BUCKET: grantsBucket([]) } as never;
		const to = await webhookNoticeRecipients(env, { endpoint, trouble: "failing", lastError: null });
		expect(to).toHaveLength(10);
		expect(to[0]).toBe("owner@x.com");
	});

	it("adds the password-mode owner account and leaves disabled accounts out", async () => {
		const users = [
			{ email: "boss@x.com", isOwner: true, disabled: false },
			{ email: "owner@x.com", isOwner: false, disabled: true },
		];
		const env = {
			AUTH_MODE: "password",
			BUCKET: grantsBucket([]),
			AUTH_STORE: { idFromName: () => "global", get: () => ({ listUsers: async () => users }) },
		} as never;
		const to = await webhookNoticeRecipients(env, { endpoint, trouble: "disabled", lastError: null });
		expect(to).toEqual(["boss@x.com"]);
	});

	it("pushes to every recipient, emails nobody without a sender, and never throws", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const push = vi.fn(async () => {
			throw new Error("push down");
		});
		const emailed = await notifyWebhookTrouble(
			{} as never,
			{ endpoint, trouble: "failing", lastError: null },
			{ recipients: async () => ["admin@x.com", "owner@x.com"], push: push as never, origin: "https://mail.x.com" },
		);
		expect(emailed).toBe(0);
		expect(push).toHaveBeenCalledTimes(1);
		const [, keys, payload] = push.mock.calls[0] as unknown as [unknown, string[], { tag: string; url: string }];
		expect(keys).toEqual(["admin@x.com", "owner@x.com"]);
		expect(payload.tag).toBe("webhook:wh_1:failing");
		expect(payload.url).toBe(WEBHOOK_SETTINGS_PATH);

		const nobody = vi.fn();
		expect(await notifyWebhookTrouble({} as never, { endpoint, trouble: "failing", lastError: null }, { recipients: async () => [], push: nobody as never })).toBe(0);
		expect(nobody).not.toHaveBeenCalled();
	});
});
