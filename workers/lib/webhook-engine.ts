/**
 * Sending webhook deliveries: claim what is due, check the endpoint's owner
 * still holds its authority, attempt, file the outcome, and tell the owner
 * and administrators when an endpoint is in trouble.
 *
 * Used by the registry (`WebhookDO`, the `legacy` engine) and by each
 * endpoint's own shard (./webhook-shard.ts), so both send exactly the same
 * way: the same payload, signature headers, retry schedule and notices.
 */

import type { Env } from "../types";
import type { DueDelivery, WebhookDelivery, WebhookNotice, WebhookStore } from "./webhooks-store";
import { OWNER_LOST_ACCESS_REASON } from "./webhooks-store";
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

/** Deliveries sent per drain pass. Sends run in parallel within a batch. */
export const DRAIN_BATCH = 10;
/** Passes per drain, so a large backlog yields rather than running unbounded. */
export const DRAIN_PASSES = 5;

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

export interface EngineHost {
	env: Env;
	store: () => WebhookStore;
	waitUntil(promise: Promise<unknown>): void;
	/** Test seams. */
	attempt?: typeof attemptDelivery;
	locked?: () => Promise<boolean>;
	ownerVerdict?: (owner: { id: string | null; kind: "user" | "service" | null }, mailboxes: string[] | null) => Promise<OwnerVerdict>;
}

export class WebhookDeliveryEngine {
	/** Owner authority verdicts, reused for a minute. See ./webhooks-access.ts. */
	private readonly owners: OwnerCheckCache;

	constructor(private readonly host: EngineHost) {
		this.owners = new OwnerCheckCache((owner, mailboxes) =>
			host.ownerVerdict ? host.ownerVerdict(owner, mailboxes) : checkEndpointOwner(host.env, owner, mailboxes),
		);
	}

	private get store(): WebhookStore {
		return this.host.store();
	}

	locked(): Promise<boolean> {
		return this.host.locked ? this.host.locked() : backgroundLocked(this.host.env);
	}

	/** Null when there is no such delivery. */
	async sendNow(deliveryId: string, checkOwner: boolean): Promise<RetryResult | null> {
		const current = this.store.getDelivery(deliveryId);
		if (!current) return null;
		const now = () => ({ delivery: this.store.getDelivery(deliveryId) });
		// Locked: report the delivery as it stands, send nothing.
		if (await this.locked()) return { outcome: "locked", ...now() };
		if (checkOwner) {
			const verdict = await this.ownerVerdict(current.endpointId, Date.now());
			// Paused, or the grant could not be read: send nothing now, and say which.
			if (verdict === "lost") return { outcome: "paused", ...now() };
			if (verdict === "unknown") return { outcome: "owner_check_failed", ...now() };
		}
		const due = this.store.claimOne(deliveryId, Date.now());
		// Already being sent by the scheduler; report its current state.
		if (!due) return { outcome: "sent", ...now() };
		await this.attempt(due);
		return { outcome: "sent", ...now() };
	}

	/** One attempt, filed, with the owner and admins told if the endpoint is in trouble. */
	async attempt(due: DueDelivery): Promise<void> {
		const outcome = await (this.host.attempt ?? attemptDelivery)(due);
		const at = Date.now();
		const result = this.store.recordAttempt(due.id, outcome, at);
		if (result?.notice) this.tell(due.endpointId, result.notice, result.delivery.lastError, at);
	}

	/**
	 * Whether the endpoint's owner still holds its authority. `lost` pauses it
	 * (once) and tells the administrators.
	 */
	async ownerVerdict(endpointId: string, now: number): Promise<OwnerVerdict> {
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
	tell(endpointId: string, trouble: WebhookNotice | WebhookTrouble, lastError: string | null, at: number): void {
		const endpoint = this.store.getEndpoint(endpointId);
		if (!endpoint) return;
		const notice = notifyWebhookTrouble(this.host.env, { endpoint, trouble, lastError }).catch(
			(): WebhookNoticeResult => ({ emailed: 0, pushed: 0, failed: true }),
		);
		if (trouble === "failing") {
			this.host.waitUntil(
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
		this.host.waitUntil(
			notice
				.then((result) =>
					recordAudit(this.host.env.BUCKET, {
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

	/**
	 * Send what is due, at most `passes` batches of {@link DRAIN_BATCH}. The
	 * caller handles the licence lock and the alarm.
	 */
	async drainDue(passes = DRAIN_PASSES, beforeBatch?: (pass: number) => Promise<boolean>): Promise<void> {
		try {
			const failed = this.store.failHeldDeliveries(Date.now());
			if (failed > 0) console.error(`webhook: ${failed} deliveries held by a paused endpoint expired unsent`);
		} catch (e) {
			console.error("webhook: expiring held deliveries failed:", (e as Error).message);
		}
		for (let pass = 0; pass < passes; pass++) {
			// A shard reads its endpoint again before each batch; false stops here.
			if (beforeBatch && !(await beforeBatch(pass))) break;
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
