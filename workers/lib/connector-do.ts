/**
 * One Durable Object per connection (`idFromName(connectionId)`): its queue
 * of notifications, retries with backoff, and recent history.
 *
 * Mailboxes hand it a notification and move on; it sends from its own alarm,
 * so a slow or failing service delays only its own connection. Before every
 * pass it asks the registry (WebhookDO) whether the connection still exists,
 * is active, and whose authority it runs on, and re-checks that owner, as
 * webhooks do. A connection that was deleted empties its object.
 *
 * At most {@link SEND_BATCH} requests per invocation, under the Workers Free
 * plan's 50 subrequests with room for the registry and owner checks.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import { adapterHosts, isConnectionId, type AdapterType, type NotifyEvent } from "../../shared/adapters";
import { webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS } from "../../shared/webhooks";
import { loadAdapter, type DeliveryVerdict } from "./adapters";
import { connectionKeyMaterial, openConnectionSecret } from "./connection-secrets";
import { OWNER_CHECK_RETRY_MS, OwnerCheckCache, checkEndpointOwner } from "./webhooks-access";
import { backgroundLocked } from "./licence";
import { webhookStub } from "./webhooks";
import type { ConnectionForDelivery } from "./connections-store";

/** Requests per alarm. */
export const SEND_BATCH = 40;
/** Notifications that could not be sent for this long are given up. */
export const JOB_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Finished notifications kept, newest first, for the delivery log. */
export const JOBS_KEPT = 200;

/** `next_at` of a job held until {@link ConnectorDO.resume}: the alarm never fires for it. */
export const PARKED_AT = Number.MAX_SAFE_INTEGER;

/** While the deployment is locked, due jobs wait this long before the next look. */
export const LOCKED_RETRY_MS = 60 * 60_000;
/** A request that has not answered in this long counts as failed. */
export const SEND_TIMEOUT_MS = 10_000;
/** Bytes of an answer read, for an error message or a remote id. */
const BODY_LIMIT = 16 * 1024;

export const AUTH_PAUSE_REASON = (status: number) =>
	`The service refused the credential (HTTP ${status}). Reconnect it with a new one.`;
export const OWNER_PAUSE_REASON =
	"Its owner no longer has settings access to every mailbox it covers. An administrator must adopt it.";

export type NotifyJobStatus = "pending" | "sent" | "failed";

export interface NotifyDelivery {
	id: string;
	status: NotifyJobStatus;
	attempts: number;
	subject: string;
	mailbox: string;
	lastStatus: number | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

interface JobRow {
	id: string;
	payload: string;
	status: string;
	attempts: number;
	next_at: number;
	last_status: number | null;
	last_error: string | null;
	created_at: number;
	updated_at: number;
}

/** The registry's side of a delivery, as this object needs it. */
export interface ConnectionRegistry {
	getConnectionForDelivery(id: string): Promise<ConnectionForDelivery | null>;
	pauseConnection(id: string, reason: string): Promise<boolean>;
}

export interface ConnectorDeps {
	registry?: () => ConnectionRegistry | null;
	fetch?: typeof fetch;
	keyMaterial?: () => Promise<string>;
	locked?: () => Promise<boolean>;
	ownerVerdict?: (owner: ConnectionForDelivery["owner"], mailboxes: string[] | null) => Promise<"ok" | "lost" | "unknown">;
}

export class ConnectorDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	/** Test seams; production uses the defaults. */
	deps: ConnectorDeps = {};
	private readonly owners = new OwnerCheckCache((owner, mailboxes) => checkEndpointOwner(this.env, owner, mailboxes));

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS notify_jobs (
			id TEXT PRIMARY KEY,
			payload TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			next_at INTEGER NOT NULL,
			last_status INTEGER,
			last_error TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`);
		ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_notify_jobs_due ON notify_jobs (status, next_at)`);
	}

	private connectionId(): string | null {
		const name = (this.ctx.id as { name?: string }).name;
		return name && isConnectionId(name) ? name : null;
	}

	private registry(): ConnectionRegistry | null {
		if (this.deps.registry) return this.deps.registry();
		return webhookStub(this.env) as unknown as ConnectionRegistry | null;
	}

	/**
	 * Queue notifications. An id already queued or sent is ignored, so a
	 * mailbox retrying a hand-off, or several mailboxes handing over the same
	 * group message, cause one message.
	 */
	async enqueue(jobs: { id: string; event: NotifyEvent }[]): Promise<{ queued: number }> {
		const now = Date.now();
		let queued = 0;
		for (const job of jobs.slice(0, 50)) {
			if (typeof job?.id !== "string" || job.id.length === 0 || job.id.length > 300) continue;
			queued += this.ctx.storage.sql.exec(
				`INSERT OR IGNORE INTO notify_jobs (id, payload, status, attempts, next_at, created_at, updated_at)
				 VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
				job.id,
				JSON.stringify(job.event),
				now,
				now,
				now,
			).rowsWritten;
		}
		if (queued > 0) await this.armAt(now);
		return { queued };
	}

	/** Send one test notification now and say what happened. Sample data only. */
	async sendTest(event: NotifyEvent): Promise<{ ok: boolean; status: number | null; error: string | null }> {
		const id = `test:${crypto.randomUUID()}`;
		this.ctx.storage.sql.exec(
			`INSERT INTO notify_jobs (id, payload, status, attempts, next_at, created_at, updated_at) VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
			id,
			JSON.stringify(event),
			PARKED_AT,
			Date.now(),
			Date.now(),
		);
		await this.drain([id]);
		// A sample is sent now or never: one left waiting (a paused or refused
		// credential) must not go out later as if it were mail.
		this.ctx.storage.sql.exec(
			`UPDATE notify_jobs SET status = 'failed', last_error = COALESCE(last_error, 'Not sent'), updated_at = ? WHERE id = ? AND status = 'pending'`,
			Date.now(),
			id,
		);
		const row = this.row(id);
		return { ok: row?.status === "sent", status: row?.last_status ?? null, error: row?.last_error ?? null };
	}

	async listDeliveries(limit = 50): Promise<NotifyDelivery[]> {
		const rows = this.ctx.storage.sql
			.exec(`SELECT * FROM notify_jobs ORDER BY updated_at DESC LIMIT ?`, Math.min(Math.max(Math.floor(limit) || 50, 1), JOBS_KEPT))
			.toArray() as unknown as JobRow[];
		return rows.map(toDelivery);
	}

	/** Send one again now: a failed one, or one still waiting. */
	async retry(id: string): Promise<NotifyDelivery | null> {
		const row = this.row(id);
		if (!row) return null;
		this.ctx.storage.sql.exec(`UPDATE notify_jobs SET status = 'pending', next_at = ?, updated_at = ? WHERE id = ?`, Date.now(), Date.now(), id);
		await this.drain([id]);
		const after = this.row(id);
		return after ? toDelivery(after) : null;
	}

	/**
	 * The connection works again (a new credential, new mailboxes, or adopted):
	 * send what was held. Samples from {@link sendTest} are never held.
	 */
	async resume(): Promise<{ resumed: number }> {
		const now = Date.now();
		const resumed = this.ctx.storage.sql.exec(
			`UPDATE notify_jobs SET next_at = ? WHERE status = 'pending' AND next_at = ? AND id NOT LIKE 'test:%'`,
			now,
			PARKED_AT,
		).rowsWritten;
		if (resumed > 0) await this.armAt(now);
		return { resumed };
	}

	/** Hold every waiting job until {@link resume}, so no alarm fires for a connection that cannot send. */
	private park(): void {
		this.ctx.storage.sql.exec(`UPDATE notify_jobs SET next_at = ? WHERE status = 'pending'`, PARKED_AT);
	}

	/** The connection was deleted: drop everything. */
	async forget(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	async alarm(): Promise<void> {
		await this.drain();
	}

	private row(id: string): JobRow | null {
		return (this.ctx.storage.sql.exec(`SELECT * FROM notify_jobs WHERE id = ?`, id).toArray()[0] as unknown as JobRow) ?? null;
	}

	private async armAt(at: number): Promise<void> {
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > at || current <= Date.now()) await this.ctx.storage.setAlarm(Math.max(at, Date.now()));
	}

	private async rearm(): Promise<void> {
		const next = this.ctx.storage.sql
			.exec(`SELECT MIN(next_at) AS at FROM notify_jobs WHERE status = 'pending' AND next_at < ?`, PARKED_AT)
			.toArray()[0] as { at: number | null } | undefined;
		if (next?.at == null) await this.ctx.storage.deleteAlarm();
		else await this.armAt(Number(next.at));
	}

	private prune(now: number): void {
		this.ctx.storage.sql.exec(
			`UPDATE notify_jobs SET status = 'failed', last_error = 'Not sent within 3 days', updated_at = ?
			  WHERE status = 'pending' AND created_at < ?`,
			now,
			now - JOB_MAX_AGE_MS,
		);
		this.ctx.storage.sql.exec(
			`DELETE FROM notify_jobs WHERE status != 'pending' AND id IN
			   (SELECT id FROM notify_jobs WHERE status != 'pending' ORDER BY updated_at DESC LIMIT -1 OFFSET ?)`,
			JOBS_KEPT,
		);
	}

	/**
	 * Send what is due (or `only` these ids now). Stops early on a rate limit or
	 * a refused credential. Always re-arms for what is left.
	 */
	private async drain(only?: string[]): Promise<void> {
		const now = Date.now();
		try {
			this.prune(now);
			const id = this.connectionId();
			const registry = this.registry();
			if (!id || !registry) return;
			if (await (this.deps.locked ?? (() => backgroundLocked(this.env)))()) {
				this.ctx.storage.sql.exec(
					`UPDATE notify_jobs SET next_at = ? WHERE status = 'pending' AND next_at <= ?`,
					now + LOCKED_RETRY_MS,
					now,
				);
				return;
			}

			const found = await registry.getConnectionForDelivery(id);
			if (!found) {
				// Deleted: nothing here will ever be sent.
				await this.forget();
				return;
			}
			// Paused or uninstalled: hold until a person fixes it (resume) or 3 days pass.
			if (found.connection.status !== "active" || !found.installed) {
				this.park();
				return;
			}

			const verdict = await (this.deps.ownerVerdict ?? ((o, m) => this.owners.verdict(o, m, now)))(found.owner, found.connection.mailboxes);
			if (verdict === "lost") {
				await registry.pauseConnection(id, OWNER_PAUSE_REASON);
				this.park();
				return;
			}
			if (verdict === "unknown") {
				this.ctx.storage.sql.exec(
					`UPDATE notify_jobs SET next_at = ? WHERE status = 'pending' AND next_at <= ?`,
					now + OWNER_CHECK_RETRY_MS,
					now,
				);
				return;
			}

			const rows = (
				only
					? only.map((jobId) => this.row(jobId)).filter((r): r is JobRow => !!r && r.status === "pending")
					: (this.ctx.storage.sql
							.exec(`SELECT * FROM notify_jobs WHERE status = 'pending' AND next_at <= ? ORDER BY next_at ASC LIMIT ?`, now, SEND_BATCH)
							.toArray() as unknown as JobRow[])
			).slice(0, SEND_BATCH);
			if (rows.length === 0) return;

			const secret = await openConnectionSecret(found.secretCt, await (this.deps.keyMaterial ?? (() => connectionKeyMaterial(this.env)))(), id);
			const adapter = await loadAdapter(found.connection.adapter);
			for (const row of rows) {
				const verdict = await this.sendOne(found.connection.adapter, adapter, secret, row, found.connection.mailboxes);
				if (verdict.kind === "auth") {
					await registry.pauseConnection(id, AUTH_PAUSE_REASON(verdict.status));
					this.park();
					break;
				}
				// Rate limited: the rest wait for the time the service asked for.
				if (verdict.kind === "retry" && verdict.retryAfterMs !== null) break;
			}
		} catch (e) {
			console.error("connector: drain failed:", (e as Error).message);
		} finally {
			await this.rearm().catch(() => {});
		}
	}

	private async sendOne(
		type: AdapterType,
		adapter: Awaited<ReturnType<typeof loadAdapter>>,
		secret: string,
		row: JobRow,
		mailboxes: string[] | null,
	): Promise<DeliveryVerdict> {
		const now = Date.now();
		const attempts = Number(row.attempts) + 1;
		let verdict: DeliveryVerdict;
		try {
			const event = JSON.parse(row.payload) as NotifyEvent;
			const request = adapter.render(event, secret);
			// Checked at send time: the connection's mailboxes may have been narrowed
			// since the rule queued this, and then that mailbox's mail stays out.
			if (mailboxes !== null && !mailboxes.includes(String(event.mailbox).toLowerCase())) {
				verdict = { kind: "reject", status: 0, error: `This connection no longer covers ${event.mailbox}.` };
			} else if (!adapterHosts(type).includes(new URL(request.url).hostname)) {
				// The adapter may only call its own service.
				verdict = { kind: "reject", status: 0, error: "The adapter tried to call a host it may not." };
			} else {
				const response = await (this.deps.fetch ?? fetch)(request, { redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
				const body = (await response.text().catch(() => "")).slice(0, BODY_LIMIT);
				verdict =
					response.status >= 300 && response.status < 400
						? { kind: "retry", status: response.status, error: "The service answered with a redirect", retryAfterMs: null }
						: adapter.classify(response.status, response.headers, body);
			}
		} catch (e) {
			verdict = { kind: "retry", status: 0, error: (e as Error).message || "request failed", retryAfterMs: null };
		}

		if (verdict.kind === "ok") {
			this.ctx.storage.sql.exec(
				`UPDATE notify_jobs SET status = 'sent', attempts = ?, last_status = 200, last_error = NULL, updated_at = ? WHERE id = ?`,
				attempts,
				now,
				row.id,
			);
		} else if (verdict.kind === "retry") {
			const backoff = webhookRetryDelayMs(attempts);
			const wait = verdict.retryAfterMs !== null ? Math.max(verdict.retryAfterMs, 1000) : backoff;
			const giveUp = attempts >= WEBHOOK_MAX_ATTEMPTS || wait === null;
			this.ctx.storage.sql.exec(
				`UPDATE notify_jobs SET status = ?, attempts = ?, next_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
				giveUp ? "failed" : "pending",
				attempts,
				now + (wait ?? 0),
				verdict.status || null,
				verdict.error,
				now,
				row.id,
			);
		} else {
			// `auth` keeps the job waiting for the reconnect; `reject` fails it.
			this.ctx.storage.sql.exec(
				`UPDATE notify_jobs SET status = ?, attempts = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
				verdict.kind === "auth" ? "pending" : "failed",
				attempts,
				verdict.status,
				verdict.error,
				now,
				row.id,
			);
		}
		return verdict;
	}
}

function toDelivery(row: JobRow): NotifyDelivery {
	let subject = "";
	let mailbox = "";
	try {
		const event = JSON.parse(row.payload) as Partial<NotifyEvent>;
		subject = String(event.subject ?? "");
		mailbox = String(event.mailbox ?? "");
	} catch {
		// keep the row
	}
	return {
		id: row.id,
		status: (row.status === "sent" ? "sent" : row.status === "failed" ? "failed" : "pending") as NotifyJobStatus,
		attempts: Number(row.attempts),
		subject,
		mailbox,
		lastStatus: row.last_status === null ? null : Number(row.last_status),
		lastError: row.last_error,
		createdAt: new Date(Number(row.created_at)).toISOString(),
		updatedAt: new Date(Number(row.updated_at)).toISOString(),
	};
}
