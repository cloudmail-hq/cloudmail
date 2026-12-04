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
import { notifyWebhookTrouble, webhookHost, type WebhookTrouble } from "./webhooks-notice";
import { recordAudit } from "./audit";
import type { WebhookEventType } from "../../shared/webhooks";

/** Deliveries sent per drain pass. Sends run in parallel within a batch. */
const DRAIN_BATCH = 10;
/** Passes per alarm, so a large backlog yields rather than running unbounded. */
const DRAIN_PASSES = 5;
/** While the licence is locked, how often to look again. */
const LICENCE_PAUSE_MS = 10 * 60 * 1000;

export class WebhookDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	private store!: WebhookStore;
	/** Owner authority verdicts, reused for a minute. See ./webhooks-access.ts. */
	private readonly owners = new OwnerCheckCache((owner, mailboxes) => checkEndpointOwner(this.env, owner, mailboxes));

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.store = new WebhookStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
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
		return this.store.createEndpoint(input);
	}

	async updateEndpoint(id: string, patch: UpdateEndpointInput): Promise<WebhookEndpoint | null> {
		const updated = this.store.updateEndpoint(id, patch);
		await this.rearm();
		return updated;
	}

	async rotateSecret(id: string, secret: string, now: number): Promise<WebhookEndpoint | null> {
		return this.store.rotateSecret(id, secret, now);
	}

	async deleteEndpoint(id: string): Promise<boolean> {
		const deleted = this.store.deleteEndpoint(id);
		await this.rearm();
		return deleted;
	}

	/**
	 * An administrator takes over a paused endpoint: it runs on their
	 * authority from now on, and held deliveries go out.
	 */
	async adoptEndpoint(id: string, owner: { id: string | null; kind: "user" | "service" | null }, now: number): Promise<WebhookEndpoint | null> {
		const adopted = this.store.adoptEndpoint(id, owner, now);
		await this.rearm();
		return adopted;
	}

	/** A mailbox was deleted. See `WebhookStore.forgetMailbox`. */
	async forgetMailbox(mailbox: string): Promise<{ deleted: string[]; updated: string[] }> {
		const result = this.store.forgetMailbox(mailbox, Date.now());
		await this.rearm();
		return result;
	}

	/** Event types some enabled endpoint wants for this mailbox. Cheap pre-check. */
	async wantedTypes(mailbox: string, deliveredTo?: string): Promise<WebhookEventType[]> {
		return this.store.wantedTypes(mailbox, deliveredTo);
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
		return this.sendNow(id, false);
	}

	/**
	 * Re-send one delivery now, whatever its state. Real mail, so the owner
	 * must still hold the endpoint's authority; if not, it is paused and
	 * nothing is sent.
	 */
	async retryDelivery(deliveryId: string): Promise<WebhookDelivery | null> {
		if (!this.store.getDelivery(deliveryId)) return null;
		return this.sendNow(deliveryId, true);
	}

	async getDelivery(id: string): Promise<WebhookDelivery | null> {
		return this.store.getDelivery(id);
	}

	async listDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]> {
		return this.store.listDeliveries(endpointId, limit);
	}

	private async sendNow(deliveryId: string, checkOwner: boolean): Promise<WebhookDelivery | null> {
		// Locked: report the delivery as it stands, send nothing.
		if (await backgroundLocked(this.env)) return this.store.getDelivery(deliveryId);
		if (checkOwner) {
			const current = this.store.getDelivery(deliveryId);
			if (!current) return null;
			const verdict = await this.ownerVerdict(current.endpointId, Date.now());
			// Paused, or the grant could not be read: send nothing now.
			if (verdict !== "ok") return this.store.getDelivery(deliveryId);
		}
		const due = this.store.claimOne(deliveryId, Date.now());
		// Already being sent by the scheduler; report its current state.
		if (!due) return this.store.getDelivery(deliveryId);
		try {
			await this.attempt(due);
		} finally {
			await this.rearm();
		}
		return this.store.getDelivery(deliveryId);
	}

	/** One attempt, filed, with the owner and admins told if the endpoint is in trouble. */
	private async attempt(due: DueDelivery): Promise<void> {
		const outcome = await attemptDelivery(due);
		const result = this.store.recordAttempt(due.id, outcome, Date.now());
		if (result?.notice) this.tell(due.endpointId, result.notice, result.delivery.lastError);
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
			this.tell(endpointId, "paused", null);
		}
		return verdict;
	}

	/** Background notice and audit entry; never throws, never delays a send. */
	private tell(endpointId: string, trouble: WebhookNotice | WebhookTrouble, lastError: string | null): void {
		const endpoint = this.store.getEndpoint(endpointId);
		if (!endpoint) return;
		if (trouble === "disabled" || trouble === "paused") {
			this.ctx.waitUntil(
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
					},
				}).catch(() => {}),
			);
		}
		this.ctx.waitUntil(notifyWebhookTrouble(this.env, { endpoint, trouble, lastError }).catch(() => 0));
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
		const next = this.store.nextWakeAt();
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
		await this.drain();
	}

	/**
	 * Backstop called from the five-minute cron: send anything overdue and make
	 * sure an alarm is armed. Normally a no-op; it exists so a lost alarm delays
	 * retries by minutes rather than stranding them.
	 */
	async kick(): Promise<void> {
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
