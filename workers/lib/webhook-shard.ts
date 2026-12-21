/**
 * A webhook endpoint's own delivery shard: one `ConnectorDO` per endpoint,
 * named `webhook:<endpoint id>` (design §7).
 *
 * The registry (`WebhookDO`) still takes every event and decides, per
 * endpoint, whether it is new (its 14-day event dedup). For an endpoint on
 * the `shard` engine it then hands the event to this object, which queues it
 * and sends it from its own alarm, with its own subrequest budget. A slow or
 * failing receiver delays only its own endpoint.
 *
 * Sending is the registry's own code (./webhook-engine.ts) over the same
 * tables (./webhooks-store.ts), so payloads, signatures, retries, owner checks
 * and notices are identical. The endpoint's settings stay in the registry:
 * this object reads the row (secret included) before every pass, so a
 * rotated secret, a new URL, a switch-off or a pause applies to the next
 * send, and reports what its sends did (failure streak, switched off,
 * paused) after. A deleted endpoint empties its shard.
 */

import type { Env } from "../types";
import { WebhookStore, type EnqueueInput, type ForwardedEvent, type ShardStatus, type WebhookDelivery } from "./webhooks-store";
import { WebhookDeliveryEngine, type EngineHost, type RetryResult } from "./webhook-engine";

/** Storage key holding the endpoint this shard serves. */
export const SHARD_ENDPOINT_KEY = "webhook:endpoint";
/** Send passes per invocation: 3 × 10 requests, the registry read and report, owner checks and notices stay under 50. */
export const SHARD_PASSES = 3;
/** After a pass that could not read the registry, look again this long after. */
export const SHARD_REGISTRY_RETRY_MS = 5 * 60_000;
/** While the licence is locked, how often to look again. */
export const SHARD_LOCKED_RETRY_MS = 10 * 60_000;
/** A backstop alarm armed before background work starts. */
const BACKSTOP_MS = 60_000;
/** The revision of a status report that has not reached the registry yet. */
const UNREPORTED_KEY = "webhook:unreported-rev";

/** The Durable Object name of an endpoint's shard. */
export function shardName(endpointId: string): string {
	return `webhook:${endpointId}`;
}

/** Delivery ids in a shard name their endpoint: `whd_<endpoint hex>_<uuid hex>`. */
export function shardDeliveryPrefix(endpointId: string): string {
	return `whd_${endpointId.replace(/^wh_/, "")}`;
}

/** The endpoint a shard delivery id belongs to, or null for a registry (legacy) id. */
export function endpointOfShardDelivery(deliveryId: string): string | null {
	const m = /^whd_([0-9a-f]{32})_[0-9a-f]{32}$/.exec(deliveryId);
	return m ? `wh_${m[1]}` : null;
}

/** The registry's side, as a shard needs it. */
export interface ShardRegistry {
	/** The endpoint's row (secret included) and its revision; null when deleted. */
	webhookShardRow(endpointId: string): Promise<{ row: Record<string, unknown>; rev: number } | null>;
	applyShardStatus(endpointId: string, rev: number, status: ShardStatus): Promise<boolean>;
	/** How many deliveries wait in the shard, when it cannot send (licence locked). */
	noteShardPending(endpointId: string, pending: number): Promise<void>;
}

export interface ShardHost {
	ctx: DurableObjectState;
	env: Env;
	registry: () => ShardRegistry | null;
	/** Test seams, read when the engine is first built. */
	engine?: () => Partial<Pick<EngineHost, "attempt" | "locked" | "ownerVerdict">> | undefined;
}

export class WebhookShard {
	private endpointId: string | null | undefined = undefined;
	private storeInstance: WebhookStore | null = null;
	private engineInstance: WebhookDeliveryEngine | null = null;
	private running: Promise<void> | null = null;
	private again = false;
	/** An unreported revision, also kept here in case storing it failed. */
	private unreportedRev: number | null = null;

	constructor(private readonly host: ShardHost) {}

	/** Whether this object is a webhook shard (and not a connection's). */
	async isShard(): Promise<boolean> {
		return (await this.loadEndpointId()) !== null;
	}

	private async loadEndpointId(): Promise<string | null> {
		if (this.endpointId === undefined) {
			this.endpointId = (await this.host.ctx.storage.get<string>(SHARD_ENDPOINT_KEY)) ?? null;
		}
		return this.endpointId;
	}

	/** Take on `endpointId`, or check it is the one this shard serves. */
	private async bind(endpointId: string): Promise<void> {
		const current = await this.loadEndpointId();
		if (current === endpointId) return;
		if (current !== null) throw new Error(`This shard serves ${current}, not ${endpointId}`);
		await this.host.ctx.storage.put(SHARD_ENDPOINT_KEY, endpointId);
		this.endpointId = endpointId;
	}

	private store(): WebhookStore {
		if (!this.storeInstance) {
			const id = this.endpointId!;
			const { storage } = this.host.ctx;
			this.storeInstance = new WebhookStore(storage.sql, (fn) => storage.transactionSync(fn), {
				deliveryPrefix: shardDeliveryPrefix(id),
			});
		}
		return this.storeInstance;
	}

	private engine(): WebhookDeliveryEngine {
		if (!this.engineInstance) {
			this.engineInstance = new WebhookDeliveryEngine({
				env: this.host.env,
				store: () => this.store(),
				waitUntil: (p) => this.host.ctx.waitUntil(p),
				...this.host.engine?.(),
			});
		}
		return this.engineInstance;
	}

	/** Make sure the registry can reach this shard; it answers with the endpoint it serves. */
	async ping(endpointId: string): Promise<{ ok: true; pending: number }> {
		await this.bind(endpointId);
		return { ok: true, pending: this.store().shardStatus(endpointId)?.pending ?? 0 };
	}

	/** Events the registry handed over. Returns at once; sending happens in the background. */
	async enqueue(endpointId: string, items: ForwardedEvent[]): Promise<{ queued: number }> {
		await this.bind(endpointId);
		const queued = this.store().insertForwarded(endpointId, items, Date.now());
		// Whenever something waits (also after a repeated hand-over that added
		// nothing: an earlier one may have stored rows and then failed), a
		// backstop alarm is set before answering, so accepted rows always have a
		// wake-up. If it cannot be set, the registry hears a failure and offers again.
		if (queued > 0 || this.store().pendingCount() > 0) {
			await this.armAt(Date.now() + BACKSTOP_MS);
			this.host.ctx.waitUntil(this.pass());
		}
		return { queued };
	}

	async getDelivery(endpointId: string, deliveryId: string): Promise<WebhookDelivery | null> {
		if ((await this.loadEndpointId()) !== endpointId) return null;
		return this.store().getDelivery(deliveryId);
	}

	async listDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]> {
		if ((await this.loadEndpointId()) !== endpointId) return [];
		return this.store().listDeliveries(endpointId, limit);
	}

	/** A manual retry: the endpoint's current settings first, then one attempt now. */
	async retry(endpointId: string, deliveryId: string): Promise<RetryResult | null> {
		if ((await this.loadEndpointId()) !== endpointId) return null;
		// After a pass that is running: its counts are reported before this reads the endpoint again.
		await this.running?.catch(() => {});
		const rev = await this.refresh(endpointId);
		if (rev === "gone") return null;
		if (rev === "unknown") return { outcome: "owner_check_failed", delivery: this.store().getDelivery(deliveryId) };
		const result = await this.engine().sendNow(deliveryId, true);
		await this.report(endpointId, rev);
		await this.rearm();
		return result;
	}

	/** A test payload, sent now with the endpoint's current settings. */
	async sendTest(endpointId: string, event: EnqueueInput): Promise<WebhookDelivery | null> {
		await this.bind(endpointId);
		const rev = await this.refresh(endpointId);
		if (rev === "gone" || rev === "unknown") return null;
		const id = this.store().createTestDelivery(endpointId, event);
		if (!id) return null;
		const result = await this.engine().sendNow(id, false);
		await this.rearm();
		return result?.delivery ?? null;
	}

	/** The registry's daily look at a paused shard: held deliveries expire, due ones go. */
	async kick(endpointId: string): Promise<void> {
		if ((await this.loadEndpointId()) !== endpointId) return;
		await this.pass();
	}

	/** A deleted mailbox: its queued and logged deliveries go. */
	async forgetMailbox(endpointId: string, mailbox: string): Promise<void> {
		if ((await this.loadEndpointId()) !== endpointId) return;
		this.store().forgetMailboxDeliveries(mailbox);
	}

	/** The endpoint was deleted: drop everything. */
	async purge(): Promise<void> {
		await this.host.ctx.storage.deleteAlarm();
		await this.host.ctx.storage.deleteAll();
		this.endpointId = null;
		this.storeInstance = null;
		this.engineInstance = null;
	}

	async alarm(): Promise<void> {
		await this.pass();
	}

	/**
	 * Read the endpoint from the registry and take it as this shard's copy.
	 * The revision read, `gone` when the endpoint was deleted (the shard is
	 * emptied), `unknown` when the registry could not be reached.
	 */
	private async refresh(endpointId: string): Promise<number | "gone" | "unknown"> {
		const registry = this.host.registry();
		if (!registry) return "unknown";
		// A report that did not get through goes first: reading the registry's row
		// now would overwrite what it says (a switch-off, a pause, the streak).
		const unreported = this.unreportedRev ?? (await this.host.ctx.storage.get<number>(UNREPORTED_KEY));
		if (unreported !== undefined && unreported !== null && !(await this.report(endpointId, unreported))) return "unknown";
		let read: Awaited<ReturnType<ShardRegistry["webhookShardRow"]>>;
		try {
			read = await registry.webhookShardRow(endpointId);
		} catch (e) {
			console.error(`webhook shard ${endpointId}: reading the endpoint failed:`, (e as Error).message);
			return "unknown";
		}
		if (!read) {
			await this.purge();
			return "gone";
		}
		this.store().upsertEndpointRow(read.row);
		return read.rev;
	}

	/**
	 * Tell the registry what the sends did. Never throws. False when it did
	 * not get through: the revision is kept, and the report is tried again
	 * before the endpoint is next read.
	 */
	private async report(endpointId: string, rev: number): Promise<boolean> {
		const status = this.store().shardStatus(endpointId);
		if (!status) return true;
		try {
			const registry = this.host.registry();
			if (!registry) throw new Error("no registry");
			await registry.applyShardStatus(endpointId, rev, status);
			this.unreportedRev = null;
			await this.host.ctx.storage.delete(UNREPORTED_KEY);
			return true;
		} catch (e) {
			console.error(`webhook shard ${endpointId}: reporting failed:`, (e as Error).message);
			// Kept in memory as well: if storing it fails too, this instance still
			// reports before its next read (and the pass stops here either way).
			this.unreportedRev = rev;
			await this.host.ctx.storage.put(UNREPORTED_KEY, rev).catch((err) =>
				console.error(`webhook shard ${endpointId}: keeping the unreported revision failed:`, (err as Error).message),
			);
			return false;
		}
	}

	/**
	 * One send run per invocation, within its 50 subrequests. A call during a
	 * run arms the alarm for one more, in an invocation of its own.
	 */
	private pass(): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			try {
				this.again = false;
				await this.passOnce();
				if (this.again) await this.host.ctx.storage.setAlarm(Date.now());
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}

	private async passOnce(): Promise<void> {
		const endpointId = await this.loadEndpointId();
		if (endpointId === null) return;
		try {
			if (await this.engine().locked()) {
				// Counted directly: on a first hand-over this shard has no copy of the
				// endpoint yet, so `nextWakeAt` (which joins it) would see nothing.
				const pending = this.store().pendingCount();
				if (pending > 0) await this.host.ctx.storage.setAlarm(Date.now() + SHARD_LOCKED_RETRY_MS);
				// The registry shows it (`pending.shard`): a roll back waits for it to be 0.
				await this.host.registry()?.noteShardPending(endpointId, pending).catch(() => {});
				return;
			}
			// Before each batch: report what the last one did, then read the
			// endpoint again, so no batch sends with settings older than its start.
			const read: { rev: number | "gone" | "unknown" | null } = { rev: null };
			await this.engine().drainDue(SHARD_PASSES, async () => {
				// A report that fails stops the pass: the next read would overwrite it.
				if (typeof read.rev === "number" && !(await this.report(endpointId, read.rev))) {
					read.rev = "unknown";
					return false;
				}
				read.rev = await this.refresh(endpointId);
				return typeof read.rev === "number";
			});
			if (read.rev === "gone") return;
			if (read.rev === "unknown") {
				await this.armAt(Date.now() + SHARD_REGISTRY_RETRY_MS);
				return;
			}
			if (typeof read.rev === "number" && !(await this.report(endpointId, read.rev))) {
				await this.armAt(Date.now() + SHARD_REGISTRY_RETRY_MS);
				return;
			}
			await this.rearm();
		} catch (e) {
			console.error(`webhook shard ${endpointId}: pass failed:`, (e as Error).message);
			await this.armAt(Date.now() + SHARD_REGISTRY_RETRY_MS).catch(() => {});
		}
	}

	private async armAt(at: number): Promise<void> {
		const current = await this.host.ctx.storage.getAlarm();
		if (current === null || current > at || current <= Date.now()) {
			await this.host.ctx.storage.setAlarm(Math.max(at, Date.now()));
		}
	}

	private async rearm(): Promise<void> {
		if ((await this.loadEndpointId()) === null) return;
		const next = this.store().nextWakeAt();
		if (next === null) await this.host.ctx.storage.deleteAlarm();
		else await this.host.ctx.storage.setAlarm(Math.max(next, Date.now()));
	}
}
