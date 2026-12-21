/**
 * The global webhook Durable Object (`idFromName("global")`).
 *
 * Its own object rather than tables in AuthDO: deliveries are write-heavy and
 * retried on a timer, and an alarm is the natural way to fire "in exactly five
 * minutes". AuthDO sits on every authenticated request, and it should not be
 * the thing doing outbound HTTP.
 *
 * Every send happens in here: an RPC from the Worker enqueues and returns at
 * once, then the object drains its own queue. So mail handling never waits on
 * a slow endpoint, and a retry needs no request to carry it.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import {
	WebhookStore,
	type CreateEndpointInput,
	type UpdateEndpointInput,
	type EnqueueInput,
	type ShardStatus,
	type WebhookDelivery,
	type WebhookEndpoint,
	type WebhookEngine,
} from "./webhooks-store";
import { backgroundLocked } from "./licence";
import { WebhookDeliveryEngine, type RetryResult } from "./webhook-engine";
import { endpointOfShardDelivery, shardName } from "./webhook-shard";
import type { WebhookEventType } from "../../shared/webhooks";
import {
	STREAM_GATE_REFRESH_MS,
	STREAM_GATE_WINDOW_MS,
	nextGate,
	parseGate,
	unionWebhookTypes,
	type AutomationGate,
} from "../../shared/automation-gate";
import {
	gatePushDue,
	parseGatePushState,
	pushGateChunk,
	startGatePush,
	type GatePushState,
	type GateTarget,
} from "./automation-gate-push";
import { listMailboxes } from "./email-helpers";
import { ConnectionStore, type ConnectionForDelivery } from "./connections-store";
import { ADAPTER_TYPES, optionsLiftPause, type AdapterType, type Connection } from "../../shared/adapters";

/** Storage keys for the automation gate (see ../../shared/automation-gate.ts). */
const GATE_KEY = "automation:gate";
const GATE_PUSH_KEY = "automation:gate-push";

/** While the licence is locked, how often to look again. */
const LICENCE_PAUSE_MS = 10 * 60 * 1000;

export { noticeOutcome, type RetryOutcome, type RetryResult } from "./webhook-engine";

/**
 * Which engine endpoints should run on (design §7). `shard`, the default:
 * the registry's alarm moves endpoints to their own shards one at a time.
 * `legacy`: every endpoint goes back to this object's queue at once (the
 * rollback); deliveries already in a shard still go out from there.
 */
export type WebhookEngineTarget = WebhookEngine;
export const ENGINE_TARGET_KEY = "webhooks:engine-target";

/** Endpoints moved to a shard per alarm, and the pause between moves. */
const SWITCH_EVERY_MS = 15_000;
/** Events handed to shards per invocation (one request per endpoint). */
const HANDOVER_ENDPOINTS = 20;
const HANDOVER_PER_ENDPOINT = 100;
/** A failed hand-over is tried again after this long, growing to 10 minutes. */
const HANDOVER_RETRY_MS = [15_000, 60_000, 5 * 60_000, 10 * 60_000];
/**
 * A shard that has not taken an endpoint's events for this long: they are
 * queued here instead, and the endpoint goes back to `legacy` for a while.
 */
export const SHARD_FALLBACK_MS = 15 * 60_000;
/** After a fall back, the endpoint is not moved to a shard again for this long. */
export const SHARD_HOLD_MS = 60 * 60_000;
/** Shard clean-ups (a deleted endpoint, a deleted mailbox) per invocation. */
const CLEANUP_BATCH = 10;
/** With no shard binding, a clean-up waits this long before the next try. */
const CLEANUP_NO_BINDING_RETRY_MS = 60 * 60_000;
/** Paused shards looked at per cron tick, each at most once a day, so their held deliveries expire. */
const KICK_PAUSED_SHARDS = 5;
const KICK_PAUSED_EVERY_MS = 24 * 60 * 60_000;
const KICKS_KEY = "webhooks:shard-kicks";
/** A hand-over holds its rows this long; one that never returns gives them back. */
const HANDOVER_LEASE_MS = 60_000;

/** The kinds of work the registry's alarm does, one per invocation, in turns. */
type AlarmWork = "drain" | "handover" | "cleanup" | "switch";
const ALARM_WORK_ORDER: AlarmWork[] = ["drain", "handover", "cleanup", "switch"];

/** What the operator sees of the move to shards. */
export interface WebhookEngineState {
	target: WebhookEngineTarget;
	/** Whether shards can be used here (the CONNECTORS binding exists). */
	available: boolean;
	endpoints: { legacy: number; shard: number };
	/** Deliveries waiting in this object's queue, and in shards (as they last reported). */
	pending: { legacy: number; shard: number };
	/** Events accepted but not yet handed to a shard. */
	handingOver: number;
}

/** What the registry asks of a shard (ConnectorDO's `wh*` methods). */
interface ShardStub {
	whPing(endpointId: string): Promise<{ ok: true; pending: number }>;
	whEnqueue(endpointId: string, items: { eventId: string; type: WebhookEventType; mailbox: string; payload: string; createdAt: number }[]): Promise<{ queued: number }>;
	whGetDelivery(endpointId: string, deliveryId: string): Promise<WebhookDelivery | null>;
	whListDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]>;
	whRetry(endpointId: string, deliveryId: string): Promise<RetryResult | null>;
	whSendTest(endpointId: string, event: EnqueueInput): Promise<WebhookDelivery | null>;
	whKick(endpointId: string): Promise<void>;
	whForgetMailbox(endpointId: string, mailbox: string): Promise<void>;
	whPurge(): Promise<void>;
}

export class WebhookDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	private store!: WebhookStore;
	/** Installed adapters and their connections (./connections-store.ts). */
	private connections!: ConnectionStore;
	/** The automation gate and its push progress; undefined until first read from storage. */
	private gate: AutomationGate | null | undefined = undefined;
	private gatePush: GatePushState | null = null;
	/** Sends this object's own (`legacy`) deliveries. See ./webhook-engine.ts. */
	private readonly engine: WebhookDeliveryEngine;
	/** Test seam: the shard for an endpoint. */
	shardFor: ((endpointId: string) => ShardStub | null) | null = null;
	/** While the licence is locked: deliveries are not looked at again before this. */
	private lockedUntil = 0;
	/** Test seam: whether background work is locked. */
	lockedFn: (() => Promise<boolean>) | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.store = new WebhookStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
			this.connections = new ConnectionStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
		});
		this.engine = new WebhookDeliveryEngine({ env, store: () => this.store, waitUntil: (p) => ctx.waitUntil(p) });
	}

	// ── Endpoints ──────────────────────────────────────────────────

	async listEndpoints(): Promise<WebhookEndpoint[]> {
		return this.store.listEndpoints();
	}

	async getEndpoint(id: string): Promise<WebhookEndpoint | null> {
		return this.store.getEndpoint(id);
	}

	async createEndpoint(input: CreateEndpointInput): Promise<WebhookEndpoint> {
		const created = this.store.createEndpoint(input);
		await this.gateChanged();
		return created;
	}

	async updateEndpoint(id: string, patch: UpdateEndpointInput): Promise<WebhookEndpoint | null> {
		const updated = this.store.updateEndpoint(id, patch);
		// Switched off: what waits to be handed to its shard goes too (its shard
		// fails its own queue when it next reads the endpoint).
		if (updated && !updated.enabled) this.store.outboxDiscard(id);
		// Its pause lifted (a new mailbox list): a paused shard has no alarm, so tell it.
		if (updated && updated.pausedAt === null && this.store.shardUsed(id)) this.queueShardKick(id);
		await this.gateChanged();
		await this.rearm();
		return updated;
	}

	async rotateSecret(id: string, secret: string, now: number): Promise<WebhookEndpoint | null> {
		return this.store.rotateSecret(id, secret, now);
	}

	async deleteEndpoint(id: string): Promise<boolean> {
		const shardUsed = this.store.shardUsed(id);
		const deleted = this.store.deleteEndpoint(id);
		// Its shard empties itself at its next pass; told now too, and retried.
		if (deleted && shardUsed) this.store.addShardCleanup(id, "purge", null, Date.now());
		await this.gateChanged();
		await this.rearm();
		if (deleted && shardUsed) this.ctx.waitUntil(this.runShardCleanups());
		return deleted;
	}

	/**
	 * An administrator takes over a paused endpoint: it runs on their
	 * authority from now on, and held deliveries go out.
	 */
	async adoptEndpoint(id: string, owner: { id: string | null; kind: "user" | "service" | null }, now: number): Promise<WebhookEndpoint | null> {
		const adopted = this.store.adoptEndpoint(id, owner, now);
		// Held deliveries in its shard go out now: a paused shard has no alarm.
		if (adopted && this.store.shardUsed(id)) this.queueShardKick(id);
		await this.gateChanged();
		await this.rearm();
		return adopted;
	}

	/** A mailbox was deleted. See `WebhookStore.forgetMailbox`. */
	async forgetMailbox(mailbox: string): Promise<{ deleted: string[]; updated: string[] }> {
		const now = Date.now();
		// Shards that may hold this mailbox's deliveries, read before the rows go.
		const shards = this.store.shardEndpointIds();
		const result = this.store.forgetMailbox(mailbox, now);
		const deleted = new Set(result.deleted);
		for (const id of shards) {
			if (deleted.has(id)) this.store.addShardCleanup(id, "purge", null, now);
			else this.store.addShardCleanup(id, "forget", mailbox.toLowerCase(), now);
		}
		await this.gateChanged();
		await this.rearm();
		if (shards.length > 0) this.ctx.waitUntil(this.runShardCleanups());
		return result;
	}

	/** Event types some enabled endpoint wants for this mailbox. Cheap pre-check. */
	async wantedTypes(mailbox: string, deliveredTo?: string): Promise<WebhookEventType[]> {
		return this.store.wantedTypes(mailbox, deliveredTo);
	}

	// ── Adapters and connections (./connections-store.ts) ──────────
	//
	// The registry for integrations. Credentials arrive sealed by the route and
	// leave only to the connection's own ConnectorDO.

	async listAdapters(): Promise<{ type: AdapterType; installed: boolean }[]> {
		const installed = new Set(this.connections.installedAdapters());
		return ADAPTER_TYPES.map((type) => ({ type, installed: installed.has(type) }));
	}

	async installAdapter(type: AdapterType, by: string | null): Promise<void> {
		this.connections.install(type, by, Date.now());
	}

	/** Remove an adapter and its connections; each connection's object is emptied. */
	async uninstallAdapter(type: AdapterType): Promise<{ removed: string[] }> {
		const removed = this.connections.uninstall(type);
		for (const id of removed) this.ctx.waitUntil(this.forgetConnector(id));
		return { removed };
	}

	async listConnections(): Promise<Connection[]> {
		return this.connections.list();
	}

	async getConnection(id: string): Promise<Connection | null> {
		return this.connections.get(id);
	}

	async createConnection(input: Parameters<ConnectionStore["create"]>[0]): Promise<Connection> {
		return this.connections.create(input);
	}

	async updateConnection(id: string, patch: Parameters<ConnectionStore["update"]>[1]): Promise<Connection | null> {
		const updated = this.connections.update(id, patch);
		// A new credential or new mailboxes lift a pause: send what was held.
		if (updated?.status === "active" && (patch.secretCt !== undefined || patch.mailboxes !== undefined || optionsLiftPause(patch.options))) {
			this.ctx.waitUntil(this.resumeConnector(id));
		}
		return updated;
	}

	async deleteConnection(id: string, ifUpdatedAt?: string): Promise<boolean> {
		const deleted = this.connections.delete(id, ifUpdatedAt);
		if (deleted) this.ctx.waitUntil(this.forgetConnector(id));
		return deleted;
	}

	async adoptConnection(
		id: string,
		owner: { id: string | null; kind: "user" | "service" | null },
		ifUpdatedAt?: string,
	): Promise<Connection | null> {
		const adopted = this.connections.adopt(id, owner, Date.now(), ifUpdatedAt);
		if (adopted?.status === "active") this.ctx.waitUntil(this.resumeConnector(id));
		return adopted;
	}

	/** For the connection's own ConnectorDO only: includes the sealed credential. */
	async getConnectionForDelivery(id: string): Promise<ConnectionForDelivery | null> {
		return this.connections.forDelivery(id);
	}

	async pauseConnection(id: string, reason: string, ifUpdatedAt?: string): Promise<boolean> {
		const paused = this.connections.pause(id, reason, Date.now(), ifUpdatedAt);
		if (paused) console.log(`connection ${id} paused: ${reason}`);
		return paused;
	}

	private async resumeConnector(id: string): Promise<void> {
		const ns = (this.env as unknown as { CONNECTORS?: DurableObjectNamespace }).CONNECTORS;
		if (!ns) return;
		try {
			await (ns.get(ns.idFromName(id)) as unknown as { resume(): Promise<unknown> }).resume();
		} catch (e) {
			console.error(`connection ${id}: resuming its queue failed:`, (e as Error).message);
		}
	}

	private async forgetConnector(id: string): Promise<void> {
		const ns = (this.env as unknown as { CONNECTORS?: DurableObjectNamespace }).CONNECTORS;
		if (!ns) return;
		try {
			await (ns.get(ns.idFromName(id)) as unknown as { forget(): Promise<void> }).forget();
		} catch (e) {
			console.error(`connection ${id}: emptying its object failed:`, (e as Error).message);
		}
	}

	// ── Automation gate ────────────────────────────────────────────
	//
	// Whether anything listens to mailbox events: see
	// ../../shared/automation-gate.ts. Computed here from the endpoints and the
	// stream's last connection, and pushed to every mailbox in chunks.

	/** The current gate. A mailbox asks for it when it has none, or once a day. */
	async getGate(): Promise<AutomationGate> {
		return this.syncGate(Date.now());
	}

	/**
	 * A realtime stream client connected: keep the stream fed for another
	 * window. Writes and pushes only when less than half a window is left.
	 */
	async touchStream(): Promise<AutomationGate> {
		const now = Date.now();
		const current = await this.syncGate(now);
		if (current.streamUntil - now >= STREAM_GATE_REFRESH_MS) return current;
		const gate = await this.syncGate(now, now + STREAM_GATE_WINDOW_MS);
		this.ctx.waitUntil(this.continueGatePush().catch(() => {}));
		return gate;
	}

	private async loadGate(): Promise<void> {
		if (this.gate !== undefined) return;
		const [gate, push] = await Promise.all([
			this.ctx.storage.get(GATE_KEY),
			this.ctx.storage.get(GATE_PUSH_KEY),
		]);
		// Another call may have loaded it while these reads were waiting.
		if (this.gate !== undefined) return;
		this.gate = parseGate(gate);
		this.gatePush = parseGatePushState(push);
	}

	/** Recompute the gate; store it and start a push when it changed. */
	private async syncGate(now: number, streamUntil?: number): Promise<AutomationGate> {
		await this.loadGate();
		const prev = this.gate ?? null;
		const next = nextGate(
			prev,
			{ webhookTypes: unionWebhookTypes(this.store.listEndpoints()), streamUntil, lineage: crypto.randomUUID() },
			now,
		);
		if (next === prev) return next;
		this.gate = next;
		this.gatePush = startGatePush(next.epoch, now);
		await this.ctx.storage.put({ [GATE_KEY]: next, [GATE_PUSH_KEY]: this.gatePush });
		return next;
	}

	/** After an endpoint change: recompute, and tell the first mailboxes now. */
	private async gateChanged(): Promise<void> {
		try {
			const before = this.gate?.epoch;
			const gate = await this.syncGate(Date.now());
			if (gate.epoch !== before) this.ctx.waitUntil(this.continueGatePush().catch(() => {}));
		} catch (e) {
			// The cron's kick retries; mailboxes keep recording meanwhile.
			console.error("automation gate: update failed:", (e as Error).message);
		}
	}

	/** Tell the next chunk of mailboxes, when a push is due. Never throws. */
	private async continueGatePush(): Promise<void> {
		await this.loadGate();
		const gate = this.gate;
		const state = this.gatePush;
		const now = Date.now();
		if (!gate || !state || state.epoch !== gate.epoch || !gatePushDue(state, now)) return;
		const ns = this.env.MAILBOX;
		if (!ns) {
			this.gatePush = { ...state, done: true };
			return;
		}
		// Pushed before the next due time, so a second caller does not repeat this chunk.
		this.gatePush = { ...state, nextAt: now + 60_000 };
		const next = await pushGateChunk(state, gate, {
			listMailboxes: async () => (await listMailboxes(this.env.BUCKET)).map((m) => m.id),
			target: (mailbox) => ns.get(ns.idFromName(mailbox)) as unknown as GateTarget,
			now,
		});
		// A newer gate started its own push while this one ran.
		if (this.gate?.epoch !== next.epoch) return;
		this.gatePush = next;
		await this.ctx.storage.put(GATE_PUSH_KEY, next);
		await this.rearm();
	}

	// ── Deliveries ─────────────────────────────────────────────────

	/**
	 * Queue events and start sending in the background. Returns as soon as the
	 * rows are written, before any HTTP happens. An endpoint on a shard gets
	 * its events handed over from the outbox, in the background as well.
	 */
	async enqueue(events: EnqueueInput[]): Promise<{ queued: number }> {
		let legacy = 0;
		let forwarded = 0;
		for (const event of events) {
			const r = this.store.enqueueDetailed(event);
			legacy += r.legacy;
			forwarded += r.forwarded;
		}
		if (legacy + forwarded > 0) {
			// Alarm first, so the rows are covered even if this object is evicted
			// before the background work gets to them.
			await this.rearm();
			// One kind of work per invocation, within its 50 subrequests: sends
			// here, or else hand-overs; the alarm does the other at once.
			if (legacy > 0) this.ctx.waitUntil(this.drain());
			else this.ctx.waitUntil(this.handOver());
		}
		return { queued: legacy + forwarded };
	}

	/**
	 * Send a test payload to one endpoint now and report what happened. Sample
	 * data only, so the owner check does not apply: whoever presses the button
	 * may manage the endpoint, which the route checked. An endpoint on a shard
	 * is tested through its shard, the path its real deliveries take.
	 */
	async sendTest(endpointId: string, event: EnqueueInput): Promise<WebhookDelivery | null> {
		const endpoint = this.store.getEndpoint(endpointId);
		if (!endpoint) return null;
		if (endpoint.engine === "shard") {
			const shard = this.shard(endpointId);
			if (shard) return shard.whSendTest(endpointId, event);
		}
		const id = this.store.createTestDelivery(endpointId, event);
		if (!id) return null;
		try {
			return (await this.engine.sendNow(id, false))?.delivery ?? null;
		} finally {
			await this.rearm();
		}
	}

	/**
	 * Re-send one delivery now, whatever its state. Real mail, so the owner
	 * must still hold the endpoint's authority; if not, it is paused and
	 * nothing is sent. The outcome says whether anything went out. A shard's
	 * delivery (its id names the endpoint) is retried by that shard.
	 */
	async retryDelivery(deliveryId: string): Promise<RetryResult | null> {
		const sharded = endpointOfShardDelivery(deliveryId);
		if (sharded) return (await this.shard(sharded)?.whRetry(sharded, deliveryId)) ?? null;
		try {
			return await this.engine.sendNow(deliveryId, true);
		} finally {
			await this.rearm();
		}
	}

	async getDelivery(id: string): Promise<WebhookDelivery | null> {
		const sharded = endpointOfShardDelivery(id);
		if (sharded) {
			if (!this.store.getEndpoint(sharded)) return null;
			return (await this.shard(sharded)?.whGetDelivery(sharded, id)) ?? null;
		}
		return this.store.getDelivery(id);
	}

	/**
	 * The endpoint's newest deliveries: this object's log and, once it has
	 * used a shard, the shard's, merged newest first.
	 */
	async listDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]> {
		const own = this.store.listDeliveries(endpointId, limit);
		if (!this.store.shardUsed(endpointId)) return own;
		let theirs: WebhookDelivery[] = [];
		try {
			theirs = (await this.shard(endpointId)?.whListDeliveries(endpointId, limit)) ?? [];
		} catch (e) {
			console.error(`webhook ${endpointId}: reading its shard's log failed:`, (e as Error).message);
		}
		const cap = Math.max(1, Math.min(limit ?? 50, 100));
		return [...own, ...theirs]
			.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
			.slice(0, cap);
	}

	/** Send everything that is due, then arm the alarm for the next one. */
	private async drain(): Promise<void> {
		// Licence locked: deliveries to the customer's endpoints pause. Nothing
		// is claimed, so rows and attempt counts are untouched, and the alarm is
		// pushed out a fixed interval rather than to the (already due) next
		// row, which would fire again at once.
		if (this.lockedFn ? await this.lockedFn() : await backgroundLocked(this.env)) {
			// Deliveries wait; other work (hand-overs, clean-ups, moves) still
			// runs at its own time. `rearm` takes this into account.
			this.lockedUntil = Date.now() + LICENCE_PAUSE_MS;
			await this.rearm();
			return;
		}
		this.lockedUntil = 0;
		try {
			await this.engine.drainDue();
		} catch (e) {
			console.error("webhook: drain failed:", (e as Error).message);
		} finally {
			await this.rearm();
		}
	}

	// ── Delivery shards (./webhook-shard.ts) ───────────────────────

	private shard(endpointId: string): ShardStub | null {
		if (this.shardFor) return this.shardFor(endpointId);
		const ns = (this.env as unknown as { CONNECTORS?: DurableObjectNamespace }).CONNECTORS;
		if (!ns) return null;
		return ns.get(ns.idFromName(shardName(endpointId))) as unknown as ShardStub;
	}

	private shardsAvailable(): boolean {
		return this.shardFor !== null || Boolean((this.env as unknown as { CONNECTORS?: unknown }).CONNECTORS);
	}

	/** A shard reads its endpoint before every pass: the whole row and its revision. */
	async webhookShardRow(endpointId: string): Promise<{ row: Record<string, unknown>; rev: number } | null> {
		const row = this.store.exportEndpointRow(endpointId);
		if (!row) return null;
		return { row, rev: Number(row.rev ?? 0) };
	}

	/** A shard reports what its sends did. Ignored when the endpoint changed since it read it. */
	async applyShardStatus(endpointId: string, rev: number, status: ShardStatus): Promise<boolean> {
		const before = this.store.getEndpoint(endpointId);
		const result = this.store.applyShardStatus(endpointId, rev, status);
		const after = this.store.getEndpoint(endpointId);
		// Switched off or paused by its shard: the gate may change.
		if (before && after && (before.enabled !== after.enabled || (before.pausedAt === null) !== (after.pausedAt === null))) {
			await this.gateChanged();
		}
		return result.applied;
	}

	/** A locked shard's count of waiting deliveries, so `pending.shard` stays true. */
	async noteShardPending(endpointId: string, pending: number): Promise<void> {
		this.store.noteShardPending(endpointId, pending);
	}

	async getEngine(): Promise<WebhookEngineState> {
		const summary = this.store.engineSummary();
		return {
			target: await this.engineTarget(),
			available: this.shardsAvailable(),
			endpoints: { legacy: summary.legacy, shard: summary.shard },
			pending: { legacy: summary.legacyPending, shard: summary.shardPending },
			handingOver: summary.handingOver,
		};
	}

	/**
	 * Set where endpoints should run. `legacy` moves them all back at once:
	 * new events queue here, events never offered to a shard too, and each
	 * shard still sends what it already has. An event offered to a shard whose
	 * answer was lost keeps being offered to it (it may hold it already).
	 */
	async setEngineTarget(target: WebhookEngineTarget): Promise<WebhookEngineState> {
		await this.ctx.storage.put(ENGINE_TARGET_KEY, target);
		if (target === "legacy") {
			const now = Date.now();
			for (const endpoint of this.store.listEndpoints()) {
				if (endpoint.engine !== "shard") continue;
				this.store.setEngine(endpoint.id, "legacy", { note: "Moved back by an administrator" });
				this.store.outboxToLegacy(endpoint.id, now);
			}
		}
		await this.rearm();
		return this.getEngine();
	}

	private async engineTarget(): Promise<WebhookEngineTarget> {
		return (await this.ctx.storage.get<string>(ENGINE_TARGET_KEY)) === "legacy" ? "legacy" : "shard";
	}

	/**
	 * Move one endpoint to its shard, when the target says so. The shard is
	 * reached first; only then does the switch happen, atomically, here.
	 * Events queued before stay in this object's queue and drain from here.
	 */
	private async switchOne(now: number): Promise<boolean> {
		if (!this.shardsAvailable() || (await this.engineTarget()) !== "shard") return false;
		const id = this.store.nextEndpointToShard(now);
		if (!id) return false;
		try {
			await this.shard(id)!.whPing(id);
			// A roll back (or a deletion) may have happened while the shard answered.
			if ((await this.engineTarget()) !== "shard" || this.store.getEndpoint(id)?.engine !== "legacy") return true;
			this.store.setEngine(id, "shard");
			console.log(`webhook ${id}: now sent from its own shard`);
		} catch (e) {
			this.store.setEngine(id, "legacy", { holdUntil: now + SHARD_HOLD_MS, note: `Its shard could not be reached: ${(e as Error).message}`.slice(0, 300) });
			console.error(`webhook ${id}: its shard could not be reached; staying here for now:`, (e as Error).message);
		}
		return true;
	}

	/**
	 * Hand waiting events to their shards: one request per endpoint. An
	 * endpoint whose shard has not taken them for {@link SHARD_FALLBACK_MS}
	 * falls back: its events are queued here and it stays here for a while.
	 */
	private async handOver(): Promise<void> {
		const now = Date.now();
		// Claimed (leased): a roll back or a second hand-over leaves these to
		// this one, which decides when the shard answers.
		const due = this.store.outboxDue(now, HANDOVER_ENDPOINTS, HANDOVER_PER_ENDPOINT, HANDOVER_LEASE_MS);
		await Promise.all(
			[...due].map(async ([endpointId, claimed]) => {
				let rows = claimed;
				// Moved back to legacy (a roll back) since these were queued: those
				// never offered to the shard go home; any offered before keep going to
				// the shard, which may already hold them and sends what it has.
				if (this.store.getEndpoint(endpointId)?.engine !== "shard") {
					const fresh = rows.filter((r) => !r.offered).map((r) => r.id);
					if (fresh.length > 0) this.store.outboxToLegacy(endpointId, now, fresh);
					rows = rows.filter((r) => r.offered);
					if (rows.length === 0) return;
				}
				const ids = rows.map((r) => r.id);
				// Before the call: if this object stops during it, they stay the shard's.
				this.store.outboxMarkOffered(ids);
				try {
					const shard = this.shard(endpointId);
					if (!shard) throw new Error("no shard binding");
					await shard.whEnqueue(
						endpointId,
						rows.map((r) => ({ eventId: r.eventId, type: r.type, mailbox: r.mailbox, payload: r.payload, createdAt: r.createdAt })),
					);
					// The shard has them, whatever happened here meanwhile.
					this.store.outboxAck(ids);
				} catch (e) {
					// Ambiguous: the shard may have taken them before the answer was
					// lost. So they are offered again (the shard drops repeats), and
					// only a shard unreachable for the whole fall-back window loses them
					// to this object's queue.
					const at = Date.now();
					const oldest = this.store.outboxOldest(endpointId) ?? at;
					if (at - oldest >= SHARD_FALLBACK_MS) {
						if (this.store.getEndpoint(endpointId)?.engine === "shard") {
							this.store.setEngine(endpointId, "legacy", {
								holdUntil: at + SHARD_HOLD_MS,
								note: `Its shard did not take events for ${Math.round(SHARD_FALLBACK_MS / 60_000)} minutes: ${(e as Error).message}`.slice(0, 300),
							});
						}
						const moved = this.store.outboxToLegacy(endpointId, at, ids) + this.store.outboxToLegacy(endpointId, at);
						console.error(`webhook ${endpointId}: shard unreachable, ${moved} events queued here instead`);
					} else {
						const attempts = Math.max(...rows.map((r) => r.attempts));
						this.store.outboxDefer(ids, at + HANDOVER_RETRY_MS[Math.min(attempts, HANDOVER_RETRY_MS.length - 1)]);
					}
				}
			}),
		);
		// Anything queued here meanwhile (a fall back) is sent by the alarm, in its own invocation.
		await this.rearm();
	}

	/** Tell an endpoint's shard to look at its queue (after adoption or an unpause); retried until it answers. */
	private queueShardKick(endpointId: string): void {
		this.store.addShardCleanup(endpointId, "kick", null, Date.now());
		this.ctx.waitUntil(this.runShardCleanups());
	}

	/** Purge deleted endpoints' shards and forget deleted mailboxes in them. Never throws. */
	private async runShardCleanups(): Promise<void> {
		const now = Date.now();
		for (const task of this.store.shardCleanupDue(now, CLEANUP_BATCH)) {
			try {
				const shard = this.shard(task.endpointId);
				// No binding (removed, or not exposed yet): kept, and tried again
				// hourly, so the shard is cleaned when it can be reached again.
				if (!shard) {
					this.store.shardCleanupDefer(task.id, now + CLEANUP_NO_BINDING_RETRY_MS);
					continue;
				}
				if (task.action === "purge") await shard.whPurge();
				else if (task.action === "kick") await shard.whKick(task.endpointId);
				else await shard.whForgetMailbox(task.endpointId, task.arg ?? "");
				this.store.shardCleanupDone(task.id);
			} catch (e) {
				const wait = HANDOVER_RETRY_MS[Math.min(task.attempts, HANDOVER_RETRY_MS.length - 1)];
				this.store.shardCleanupDefer(task.id, now + wait);
				console.error(`webhook ${task.endpointId}: shard ${task.action} failed:`, (e as Error).message);
			}
		}
		await this.rearm().catch(() => {});
	}

	/** When deliveries are next due, after any licence-lock wait. */
	private deliveriesDueAt(): number | null {
		const at = this.store.nextWakeAt();
		return at === null ? null : Math.max(at, this.lockedUntil);
	}

	private async rearm(): Promise<void> {
		const times = [
			this.deliveriesDueAt(),
			this.gatePush && !this.gatePush.done ? this.gatePush.nextAt : null,
			this.store.outboxNextAt(),
			this.store.shardCleanupNextAt(),
			await this.switchWakeAt(),
		].filter((t): t is number => t !== null);
		if (times.length === 0) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const next = Math.min(...times);
		const now = Date.now();
		const current = await this.ctx.storage.getAlarm();
		// Keep an earlier alarm that is still in the future; replace a missing,
		// later, or already-passed one (an alarm in the past may be the one that
		// is running right now, and will not fire again).
		if (current === null || current > next || current <= now) {
			await this.ctx.storage.setAlarm(Math.max(next, now));
		}
	}

	/** When the next endpoint may move to a shard, or null when none will. */
	private async switchWakeAt(): Promise<number | null> {
		if (!this.shardsAvailable() || (await this.engineTarget()) !== "shard") return null;
		const now = Date.now();
		if (this.store.nextEndpointToShard(now)) {
			const last = (await this.ctx.storage.get<number>("webhooks:last-switch")) ?? 0;
			return Math.max(now, last + SWITCH_EVERY_MS);
		}
		return this.store.nextEngineHoldAt();
	}

	/**
	 * One kind of work per invocation, so each gets the whole subrequest
	 * budget: a gate push, then due deliveries, then hand-overs, clean-ups,
	 * and moving the next endpoint to its shard. The alarm comes back for the rest.
	 */
	async alarm(): Promise<void> {
		await this.loadGate();
		const now = Date.now();
		if (gatePushDue(this.gatePush, now)) {
			await this.continueGatePush();
			await this.rearm();
			return;
		}
		// Due work, taken in turns, so a long backlog of one kind (a slow
		// receiver's retries) cannot hold the others back, the move included.
		const at = (t: number | null) => t !== null && t <= now;
		const due: AlarmWork[] = [];
		if (at(this.deliveriesDueAt())) due.push("drain");
		if (at(this.store.outboxNextAt())) due.push("handover");
		if (at(this.store.shardCleanupNextAt())) due.push("cleanup");
		if (at(await this.switchWakeAt())) due.push("switch");
		if (due.length === 0) {
			await this.rearm();
			return;
		}
		// The starting kind rotates with the clock (not with state held in this
		// instance, which an eviction would reset), so each due kind gets turns.
		const order = ALARM_WORK_ORDER;
		const start = Math.floor(now / SWITCH_EVERY_MS) % order.length;
		const work = [...order.slice(start), ...order.slice(0, start)].find((w) => due.includes(w))!;
		if (work === "drain") {
			await this.drain();
			return;
		}
		if (work === "handover") {
			await this.handOver();
			return;
		}
		if (work === "cleanup") {
			await this.runShardCleanups();
			return;
		}
		if (await this.switchOne(now)) await this.ctx.storage.put("webhooks:last-switch", now);
		await this.rearm();
	}

	/**
	 * Backstop called from the five-minute cron: send anything overdue and make
	 * sure an alarm is armed. Normally a no-op; it exists so a lost alarm delays
	 * retries by minutes rather than stranding them.
	 */
	async kick(): Promise<void> {
		// The gate: computed on the first tick after an upgrade, and a push that
		// stalled is resumed. Never throws.
		try {
			await this.syncGate(Date.now());
			await this.continueGatePush();
		} catch (e) {
			console.error("automation gate: kick failed:", (e as Error).message);
		}
		// Paused endpoints arm no alarm, so their held deliveries expire here.
		try {
			this.store.failHeldDeliveries(Date.now());
		} catch (e) {
			console.error("webhook: expiring held deliveries failed:", (e as Error).message);
		}
		const next = this.deliveriesDueAt();
		if (next !== null && next <= Date.now()) {
			await this.drain();
			return;
		}
		// Paused endpoints' shards arm no alarm either: each is looked at about
		// once a day, a few per tick, oldest look first.
		await this.kickPausedShards(Date.now());
		await this.rearm();
	}

	private async kickPausedShards(now: number): Promise<void> {
		const kicked = ((await this.ctx.storage.get<Record<string, number>>(KICKS_KEY)) ?? {}) as Record<string, number>;
		const paused = this.store.listEndpoints().filter((e) => e.pausedAt !== null && this.store.shardUsed(e.id));
		const due = paused
			.filter((e) => now - (kicked[e.id] ?? 0) >= KICK_PAUSED_EVERY_MS)
			.sort((a, b) => (kicked[a.id] ?? 0) - (kicked[b.id] ?? 0))
			.slice(0, KICK_PAUSED_SHARDS);
		if (due.length === 0) return;
		for (const endpoint of due) {
			try {
				await this.shard(endpoint.id)?.whKick(endpoint.id);
				kicked[endpoint.id] = now;
			} catch (e) {
				console.error(`webhook ${endpoint.id}: kicking its shard failed:`, (e as Error).message);
			}
		}
		const live = new Set(paused.map((e) => e.id));
		for (const id of Object.keys(kicked)) if (!live.has(id)) delete kicked[id];
		await this.ctx.storage.put(KICKS_KEY, kicked);
	}
}
