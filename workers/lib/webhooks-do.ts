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
	OWNER_LOST_ACCESS_REASON,
	WebhookStore,
	type CreateEndpointInput,
	type DueDelivery,
	type UpdateEndpointInput,
	type EnqueueInput,
	type WebhookDelivery,
	type WebhookEndpoint,
	type WebhookNotice,
} from "./webhooks-store";
import { attemptDelivery } from "./webhooks-deliver";
import { backgroundLocked } from "./licence";
import { OWNER_CHECK_RETRY_MS, OwnerCheckCache, checkEndpointOwner, type OwnerVerdict } from "./webhooks-access";
import {
	noticeReached,
	noticeWorthRetrying,
	notifyWebhookTrouble,
	webhookHost,
	type WebhookNoticeResult,
	type WebhookTrouble,
} from "./webhooks-notice";
import { recordAudit } from "./audit";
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
import { ADAPTER_TYPES, type AdapterType, type Connection } from "../../shared/adapters";

/** Storage keys for the automation gate (see ../../shared/automation-gate.ts). */
const GATE_KEY = "automation:gate";
const GATE_PUSH_KEY = "automation:gate-push";

/** Deliveries sent per drain pass. Sends run in parallel within a batch. */
const DRAIN_BATCH = 10;
/** Passes per alarm, so a large backlog yields rather than running unbounded. */
const DRAIN_PASSES = 5;
/** While the licence is locked, how often to look again. */
const LICENCE_PAUSE_MS = 10 * 60 * 1000;

/**
 * What a manual retry did. `sent`: one attempt was made, or one already under
 * way is reported. Otherwise nothing went out: `paused`, the owner lost access
 * and an administrator must adopt the endpoint; `owner_check_failed`, the
 * owner's access could not be read, so try again shortly; `locked`, the
 * licence is locked or its state could not be read.
 */
export type RetryOutcome = "sent" | "paused" | "owner_check_failed" | "locked";

export interface RetryResult {
	outcome: RetryOutcome;
	delivery: WebhookDelivery | null;
}

export class WebhookDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	private store!: WebhookStore;
	/** Installed adapters and their connections (./connections-store.ts). */
	private connections!: ConnectionStore;
	/** The automation gate and its push progress; undefined until first read from storage. */
	private gate: AutomationGate | null | undefined = undefined;
	private gatePush: GatePushState | null = null;
	/** Owner authority verdicts, reused for a minute. See ./webhooks-access.ts. */
	private readonly owners = new OwnerCheckCache((owner, mailboxes) => checkEndpointOwner(this.env, owner, mailboxes));

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.store = new WebhookStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
			this.connections = new ConnectionStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
		});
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
		await this.gateChanged();
		await this.rearm();
		return updated;
	}

	async rotateSecret(id: string, secret: string, now: number): Promise<WebhookEndpoint | null> {
		return this.store.rotateSecret(id, secret, now);
	}

	async deleteEndpoint(id: string): Promise<boolean> {
		const deleted = this.store.deleteEndpoint(id);
		await this.gateChanged();
		await this.rearm();
		return deleted;
	}

	/**
	 * An administrator takes over a paused endpoint: it runs on their
	 * authority from now on, and held deliveries go out.
	 */
	async adoptEndpoint(id: string, owner: { id: string | null; kind: "user" | "service" | null }, now: number): Promise<WebhookEndpoint | null> {
		const adopted = this.store.adoptEndpoint(id, owner, now);
		await this.gateChanged();
		await this.rearm();
		return adopted;
	}

	/** A mailbox was deleted. See `WebhookStore.forgetMailbox`. */
	async forgetMailbox(mailbox: string): Promise<{ deleted: string[]; updated: string[] }> {
		const result = this.store.forgetMailbox(mailbox, Date.now());
		await this.gateChanged();
		await this.rearm();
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
		if (updated?.status === "active" && (patch.secretCt !== undefined || patch.mailboxes !== undefined || patch.options?.chatId !== undefined)) {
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
	 * rows are written, before any HTTP happens.
	 */
	async enqueue(events: EnqueueInput[]): Promise<{ queued: number }> {
		let queued = 0;
		for (const event of events) queued += this.store.enqueue(event);
		if (queued > 0) {
			// Alarm first, so the rows are covered even if this object is evicted
			// before the background drain gets to them.
			await this.rearm();
			this.ctx.waitUntil(this.drain());
		}
		return { queued };
	}

	/**
	 * Send a test payload to one endpoint now and report what happened. Sample
	 * data only, so the owner check does not apply: whoever presses the button
	 * may manage the endpoint, which the route checked.
	 */
	async sendTest(endpointId: string, event: EnqueueInput): Promise<WebhookDelivery | null> {
		const id = this.store.createTestDelivery(endpointId, event);
		if (!id) return null;
		return (await this.sendNow(id, false))?.delivery ?? null;
	}

	/**
	 * Re-send one delivery now, whatever its state. Real mail, so the owner
	 * must still hold the endpoint's authority; if not, it is paused and
	 * nothing is sent. The outcome says whether anything went out.
	 */
	async retryDelivery(deliveryId: string): Promise<RetryResult | null> {
		return this.sendNow(deliveryId, true);
	}

	async getDelivery(id: string): Promise<WebhookDelivery | null> {
		return this.store.getDelivery(id);
	}

	async listDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]> {
		return this.store.listDeliveries(endpointId, limit);
	}

	/** Null when there is no such delivery. */
	private async sendNow(deliveryId: string, checkOwner: boolean): Promise<RetryResult | null> {
		const current = this.store.getDelivery(deliveryId);
		if (!current) return null;
		const now = () => ({ delivery: this.store.getDelivery(deliveryId) });
		// Locked: report the delivery as it stands, send nothing.
		if (await backgroundLocked(this.env)) return { outcome: "locked", ...now() };
		if (checkOwner) {
			const verdict = await this.ownerVerdict(current.endpointId, Date.now());
			// Paused, or the grant could not be read: send nothing now, and say which.
			if (verdict === "lost") return { outcome: "paused", ...now() };
			if (verdict === "unknown") return { outcome: "owner_check_failed", ...now() };
		}
		const due = this.store.claimOne(deliveryId, Date.now());
		// Already being sent by the scheduler; report its current state.
		if (!due) return { outcome: "sent", ...now() };
		try {
			await this.attempt(due);
		} finally {
			await this.rearm();
		}
		return { outcome: "sent", ...now() };
	}

	/** One attempt, filed, with the owner and admins told if the endpoint is in trouble. */
	private async attempt(due: DueDelivery): Promise<void> {
		const outcome = await attemptDelivery(due);
		const at = Date.now();
		const result = this.store.recordAttempt(due.id, outcome, at);
		if (result?.notice) this.tell(due.endpointId, result.notice, result.delivery.lastError, at);
	}

	/**
	 * Whether the endpoint's owner still holds its authority. `lost` pauses it
	 * (once) and tells the administrators.
	 */
	private async ownerVerdict(endpointId: string, now: number): Promise<OwnerVerdict> {
		const endpoint = this.store.getEndpoint(endpointId);
		const owner = this.store.getEndpointOwner(endpointId);
		if (!endpoint || !owner) return "lost";
		// Already paused: held until adopted, no need to ask again.
		if (endpoint.pausedAt !== null) return "lost";
		const verdict = await this.owners.verdict(owner, endpoint.mailboxes, now);
		if (verdict === "lost" && this.store.pauseEndpoint(endpointId, OWNER_LOST_ACCESS_REASON, now)) {
			this.tell(endpointId, "paused", null, now);
		}
		return verdict;
	}

	/**
	 * Background notice and audit entry; never throws, never delays a send.
	 * `at` is when the store decided to tell (it set `failing_notice_at` to it).
	 */
	private tell(endpointId: string, trouble: WebhookNotice | WebhookTrouble, lastError: string | null, at: number): void {
		const endpoint = this.store.getEndpoint(endpointId);
		if (!endpoint) return;
		const notice = notifyWebhookTrouble(this.env, { endpoint, trouble, lastError }).catch(
			(): WebhookNoticeResult => ({ emailed: 0, pushed: 0, failed: true }),
		);
		if (trouble === "failing") {
			this.ctx.waitUntil(
				notice.then((result) => {
					// Reached nobody because a send failed: forget it was sent, so
					// the next failed attempt tries again.
					if (noticeWorthRetrying(result)) this.store.clearFailingNotice(endpointId, at);
				}),
			);
			return;
		}
		// A pause or switch-off happens once, so there is no next time to try
		// again; the audit entry says whether anyone was told.
		this.ctx.waitUntil(
			notice
				.then((result) =>
					recordAudit(this.env.BUCKET, {
						action: trouble === "disabled" ? "webhook.disable" : "webhook.pause",
						actor: null,
						actorRole: "system",
						mailboxId: null,
						target: endpoint.id,
						detail: {
							webhook: endpoint.id,
							name: endpoint.name,
							host: webhookHost(endpoint.url),
							mailboxes: endpoint.mailboxes === null ? "all" : endpoint.mailboxes.join(","),
							reason: trouble === "disabled" ? endpoint.disabledReason : endpoint.pausedReason,
							notice: noticeOutcome(result),
						},
					}),
				)
				.catch(() => {}),
		);
	}

	/** Send everything that is due, then arm the alarm for the next one. */
	private async drain(): Promise<void> {
		// Licence locked: deliveries to the customer's endpoints pause. Nothing
		// is claimed, so rows and attempt counts are untouched, and the alarm is
		// pushed out a fixed interval rather than to the (already due) next
		// row, which would fire again at once.
		if (await backgroundLocked(this.env)) {
			if (this.store.nextWakeAt() !== null) await this.ctx.storage.setAlarm(Date.now() + LICENCE_PAUSE_MS);
			return;
		}
		try {
			try {
				const failed = this.store.failHeldDeliveries(Date.now());
				if (failed > 0) console.error(`webhook: ${failed} deliveries held by a paused endpoint expired unsent`);
			} catch (e) {
				console.error("webhook: expiring held deliveries failed:", (e as Error).message);
			}
			for (let pass = 0; pass < DRAIN_PASSES; pass++) {
				const now = Date.now();
				const batch = this.store.claimDue(now, DRAIN_BATCH);
				if (batch.length === 0) break;
				// One owner check per endpoint per batch.
				const verdicts = new Map<string, Promise<OwnerVerdict>>();
				const verdictFor = (endpointId: string) => {
					let v = verdicts.get(endpointId);
					if (!v) {
						v = this.ownerVerdict(endpointId, now);
						verdicts.set(endpointId, v);
					}
					return v;
				};
				await Promise.all(
					batch.map(async (due) => {
						try {
							const verdict = await verdictFor(due.endpointId);
							if (verdict === "unknown") {
								// Could not tell: ask again in a few minutes, count nothing.
								this.store.deferDeliveries([due.id], Date.now() + OWNER_CHECK_RETRY_MS);
								return;
							}
							// Paused: `pauseEndpoint` gave the claim back; it waits for adoption.
							if (verdict === "lost") return;
							await this.attempt(due);
						} catch (e) {
							console.error(`webhook: attempt for ${due.id} failed:`, (e as Error).message);
						}
					}),
				);
			}
		} catch (e) {
			console.error("webhook: drain failed:", (e as Error).message);
		} finally {
			await this.rearm();
		}
	}

	private async rearm(): Promise<void> {
		const deliveries = this.store.nextWakeAt();
		const push = this.gatePush && !this.gatePush.done ? this.gatePush.nextAt : null;
		const next = deliveries === null ? push : push === null ? deliveries : Math.min(deliveries, push);
		if (next === null) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const now = Date.now();
		const current = await this.ctx.storage.getAlarm();
		// Keep an earlier alarm that is still in the future; replace a missing,
		// later, or already-passed one (an alarm in the past may be the one that
		// is running right now, and will not fire again).
		if (current === null || current > next || current <= now) {
			await this.ctx.storage.setAlarm(Math.max(next, now));
		}
	}

	async alarm(): Promise<void> {
		// A gate push due now runs alone, so this invocation's subrequests go to
		// it; deliveries due as well get the alarm that `rearm` sets next.
		await this.loadGate();
		if (gatePushDue(this.gatePush, Date.now())) {
			await this.continueGatePush();
			await this.rearm();
			return;
		}
		await this.drain();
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
		const next = this.store.nextWakeAt();
		if (next !== null && next <= Date.now()) await this.drain();
		else await this.rearm();
	}
}

/**
 * The `notice` field of a `webhook.disable` or `webhook.pause` audit entry:
 * `sent`, `nobody to tell` (no recipient, sender or push subscription), or
 * `failed` (every channel that was tried failed).
 */
export function noticeOutcome(result: WebhookNoticeResult): "sent" | "nobody to tell" | "failed" {
	if (noticeReached(result)) return "sent";
	return result.failed ? "failed" : "nobody to tell";
}
