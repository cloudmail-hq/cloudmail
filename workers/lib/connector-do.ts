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
 * A ticket connection (GitHub Issues, Linear) keeps tickets here too: one per
 * conversation, replies as comments, no duplicates (./connector-tickets.ts).
 *
 * At most {@link SEND_BATCH} requests per invocation, notifications and ticket
 * steps together, under the Workers Free plan's 50 subrequests with room for
 * the registry and owner checks.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import { ADAPTERS, adapterHostAllowed, adapterKind, adapterListed, isConnectionId, type AdapterType, type ConnectionOptions, type NotifyEvent } from "../../shared/adapters";
import { webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_RETRY_AFTER_MAX_MS } from "../../shared/webhooks";
import { loadAdapter, type DeliveryVerdict } from "./adapters";
import { loadTicketAdapter } from "./adapters/ticket";
import { HostNotAllowedError, TicketQueue, type TicketJobRow, type TicketSummary } from "./connector-tickets";
import { connectionKeyMaterial, openConnectionSecret } from "./connection-secrets";
import { OWNER_CHECK_RETRY_MS, OwnerCheckCache, checkEndpointOwner } from "./webhooks-access";
import { backgroundLocked } from "./licence";
import { webhookStub } from "./webhooks";
import type { ConnectionForDelivery } from "./connections-store";
import type { EnqueueInput, ForwardedEvent, WebhookDelivery } from "./webhooks-store";
import { WebhookShard, type ShardHost, type ShardRegistry } from "./webhook-shard";
import type { RetryResult } from "./webhook-engine";

/** Requests per alarm. */
export const SEND_BATCH = 20;
/** Notifications that could not be sent for this long are given up. */
export const JOB_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Finished notifications kept, newest first, for the delivery log. */
export const JOBS_KEPT = 200;

/** `next_at` of a job held until {@link ConnectorDO.resume}: the alarm never fires for it. */
export const PARKED_AT = Number.MAX_SAFE_INTEGER;

/** While the deployment is locked, due jobs wait this long before the next look. */
export const LOCKED_RETRY_MS = 60 * 60_000;

/**
 * Held jobs (a paused or uninstalled connection) are looked at again this
 * often, so a lost wake-up from the registry (resume) or a lost clean-up
 * (forget) heals on its own. About 4 object requests a day per held connection.
 */
export const PARK_RECHECK_MS = 6 * 60 * 60_000;

/** A job being sent is claimed for this long, so an overlapping drain cannot send it too. */
export const CLAIM_MS = 15_000; // the 10 s send timeout and a margin
/** The same for a ticket step, which can send up to four requests one after another. */
export const TICKET_CLAIM_MS = 45_000;

/** How long a notified message's key is remembered, so a late copy of it does not notify again. */
export const SEEN_KEPT_MS = JOB_MAX_AGE_MS;

const COOLDOWN_KEY = "cooldown_until";

/** After a drain that failed before sending (a registry call threw, say), due jobs wait this long. */
export const ERROR_RETRY_MS = 5 * 60_000;

export const PAIR_FIRST_REASON = "No chat is paired yet. Message the bot, then pair the chat.";

export const NOT_TICKETS_REASON = "This connection posts notifications; it does not open tickets.";
export const NOT_NOTIFY_REASON = "This connection opens tickets; it does not post notifications.";

/** Held: a preview adapter the deployment turned off again (CLOUDMAIL_PREVIEW_ADAPTERS). */
export const NOT_LISTED_REASON = (type: AdapterType) =>
	`${ADAPTERS[type]?.label ?? type} is not turned on for this deployment, so nothing is sent through it. Held until it is turned on again.`;

export const UNREADABLE_SECRET_REASON =
	"The saved credential could not be opened (the deployment's encryption key changed). Enter it again.";
/** A request that has not answered in this long counts as failed. */
export const SEND_TIMEOUT_MS = 10_000;
/** Bytes of an answer read, for an error message or a remote id. */
const BODY_LIMIT = 16 * 1024;
/**
 * Bytes of a ticket service's answer kept. Not 16 KB: GitHub's issue JSON
 * repeats the issue's body (up to 20,000 characters, more once escaped), and a
 * cut answer would read as "unknown", making a created issue look ambiguous.
 */
export const TICKET_BODY_LIMIT = 1024 * 1024;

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
	/** Pause unless the connection changed since `ifUpdatedAt` (a fix that landed mid-send). */
	pauseConnection(id: string, reason: string, ifUpdatedAt?: string): Promise<boolean>;
}

export interface ConnectorDeps {
	registry?: () => ConnectionRegistry | null;
	fetch?: typeof fetch;
	keyMaterial?: () => Promise<string>;
	locked?: () => Promise<boolean>;
	ownerVerdict?: (owner: ConnectionForDelivery["owner"], mailboxes: string[] | null) => Promise<"ok" | "lost" | "unknown">;
	/** Whether an adapter is offered on this deployment (see adapterListed). */
	listed?: (type: AdapterType) => boolean;
	/** A webhook shard's registry and engine seams (./webhook-shard.ts). */
	shardRegistry?: () => ShardRegistry | null;
	shardEngine?: ShardHost["engine"];
}

export class ConnectorDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	/** Test seams; production uses the defaults. */
	deps: ConnectorDeps = {};
	private readonly owners = new OwnerCheckCache((owner, mailboxes) => checkEndpointOwner(this.env, owner, mailboxes));
	/**
	 * When this object is a webhook endpoint's delivery shard
	 * (`idFromName("webhook:<endpoint id>")`), its work. A connection's object
	 * never becomes one.
	 */
	private readonly shard: WebhookShard;
	/** A ticket connection's tickets (./connector-tickets.ts). */
	private readonly tickets: TicketQueue;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.tickets = new TicketQueue(ctx.storage.sql);
		this.ensureSchema();
		this.shard = new WebhookShard({
			ctx,
			env,
			registry: () =>
				this.deps.shardRegistry ? this.deps.shardRegistry() : ((webhookStub(env) as unknown as ShardRegistry | null) ?? null),
			engine: () => this.deps.shardEngine?.(),
		});
	}

	// ── Webhook shard (./webhook-shard.ts) ──────────────────────────

	private shardHost(): WebhookShard {
		return this.shard;
	}

	async whPing(endpointId: string): Promise<{ ok: true; pending: number }> {
		return this.shardHost().ping(endpointId);
	}

	async whEnqueue(endpointId: string, items: ForwardedEvent[]): Promise<{ queued: number }> {
		return this.shardHost().enqueue(endpointId, items);
	}

	async whGetDelivery(endpointId: string, deliveryId: string): Promise<WebhookDelivery | null> {
		return this.shardHost().getDelivery(endpointId, deliveryId);
	}

	async whListDeliveries(endpointId: string, limit?: number): Promise<WebhookDelivery[]> {
		return this.shardHost().listDeliveries(endpointId, limit);
	}

	async whRetry(endpointId: string, deliveryId: string): Promise<RetryResult | null> {
		return this.shardHost().retry(endpointId, deliveryId);
	}

	async whSendTest(endpointId: string, event: EnqueueInput): Promise<WebhookDelivery | null> {
		return this.shardHost().sendTest(endpointId, event);
	}

	async whKick(endpointId: string): Promise<void> {
		return this.shardHost().kick(endpointId);
	}

	async whForgetMailbox(endpointId: string, mailbox: string): Promise<void> {
		return this.shardHost().forgetMailbox(endpointId, mailbox);
	}

	async whPurge(): Promise<void> {
		await this.shardHost().purge();
		this.ensureSchema();
	}

	/** Also after {@link forget}: `deleteAll()` drops the table while this instance may stay warm. */
	private ensureSchema(): void {
		this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS notify_jobs (
			id TEXT PRIMARY KEY,
			payload TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			next_at INTEGER NOT NULL,
			last_status INTEGER,
			last_error TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			-- Start of the 3-day window: created_at, or the time of an explicit retry.
			window_at INTEGER
		)`);
		this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_notify_jobs_due ON notify_jobs (status, next_at)`);
		// Keys of messages already queued, kept apart from the 200-row history so
		// a late group copy of an old message is still recognised.
		this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS notify_seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`);
		this.tickets.ensureSchema();
	}

	private connectionId(): string | null {
		const name = (this.ctx.id as { name?: string }).name;
		return name && isConnectionId(name) ? name : null;
	}

	private listed(type: AdapterType): boolean {
		return this.deps.listed ? this.deps.listed(type) : adapterListed(type, this.env);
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
			if (typeof job?.id !== "string" || job.id.length === 0 || job.id.length > 300 || job.id.startsWith("test:")) continue;
			const fresh = this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO notify_seen (id, at) VALUES (?, ?)`, job.id, now).rowsWritten;
			if (!fresh) continue;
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
		// Armed even when nothing new was written: a hand-off retried after an
		// alarm call failed must not leave the first copy stranded.
		await this.rearm();
		return { queued };
	}

	/**
	 * Take received messages for a ticket connection: a new conversation opens
	 * a ticket, a reply becomes a comment on its ticket, a message already
	 * known (a group copy, a repeated hand-off) is ignored.
	 */
	async enqueueTicket(events: unknown[]): Promise<{ queued: number }> {
		const result = await this.tickets.enqueue(Array.isArray(events) ? events : [], Date.now(), this.connectionId() ?? "");
		await this.rearm();
		return result;
	}

	/** Recent tickets, newest first; only those for `covered` mailboxes when given. */
	async listTickets(limit = 50, covered: string[] | null = null): Promise<TicketSummary[]> {
		return this.tickets.list(limit, covered);
	}

	/** Try a failed ticket again now (or a linked one's failed replies). */
	async retryTicket(id: string, covered: string[] | null = null): Promise<TicketSummary | { refused: string; ticket: TicketSummary } | null> {
		const retried = this.tickets.retry(String(id), Date.now(), covered);
		if (!retried || "refused" in retried) return retried;
		await this.drain();
		const after = this.tickets.ticket(retried.id);
		return after ? this.tickets.summary(after) : retried;
	}

	/**
	 * A ticket connection's test: a read-only call that proves the credential
	 * and the repository or team. Creates nothing.
	 */
	async checkTickets(): Promise<{ ok: boolean; status: number | null; error: string | null; detail?: string }> {
		const id = this.connectionId();
		const registry = this.registry();
		if (!id || !registry) return { ok: false, status: null, error: "Integrations are not set up on this deployment." };
		const found = await registry.getConnectionForDelivery(id);
		if (!found) return { ok: false, status: null, error: "Connection not found" };
		const adapter = await loadTicketAdapter(found.connection.adapter);
		if (!adapter) return { ok: false, status: null, error: NOT_TICKETS_REASON };
		if (!this.listed(found.connection.adapter)) return { ok: false, status: null, error: NOT_LISTED_REASON(found.connection.adapter) };
		let secret: string;
		try {
			secret = await openConnectionSecret(found.secretCt, await (this.deps.keyMaterial ?? (() => connectionKeyMaterial(this.env)))(), id);
		} catch {
			return { ok: false, status: null, error: UNREADABLE_SECRET_REASON };
		}
		try {
			const answer = await this.sendTicketRequest(found.connection.adapter, secret, adapter.check(secret, found.connection.options ?? {}));
			const result = adapter.parseCheck(answer.status, answer.headers, answer.body);
			// The test can tell that new issues will lose their marker label: remember it, so an unclear create is never guessed.
			if (result.ok && result.markerDropped) this.tickets.setMarkerDropped(true, found.connection.updatedAt);
			return result.ok
				? { ok: true, status: answer.status, error: null, detail: result.detail }
				: { ok: false, status: result.status, error: result.error.split(secret).join("…") };
		} catch (e) {
			return { ok: false, status: null, error: ((e as Error).message || "request failed").split(secret).join("…") };
		}
	}

	/** One ticket request: only to the adapter's own hosts, with the send timeout. Redirects are the step's to follow. */
	private async sendTicketRequest(type: AdapterType, secret: string, request: Request): Promise<{ status: number; headers: Headers; body: string }> {
		if (!adapterHostAllowed(type, new URL(request.url).hostname, secret)) throw new HostNotAllowedError();
		const response = await (this.deps.fetch ?? fetch)(request, { redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
		const body = (await response.text().catch(() => "")).slice(0, TICKET_BODY_LIMIT);
		return { status: response.status, headers: response.headers, body };
	}

	/** Send one test notification now and say what happened. Sample data only. */
	async sendTest(event: NotifyEvent): Promise<{ ok: boolean; status: number | null; error: string | null }> {
		const cooldown = await this.cooldownUntil();
		if (cooldown > Date.now()) {
			return { ok: false, status: 429, error: `The service asked us to wait. Try again in ${Math.ceil((cooldown - Date.now()) / 1000)} s.` };
		}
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

	/**
	 * Send a failed one again now. A sent one is never sent twice, a waiting one
	 * goes at its time, and a sample from {@link sendTest} is never resent.
	 */
	async retry(id: string, covered?: string[] | null): Promise<NotifyDelivery | null> {
		const row = this.row(id);
		if (!row) return null;
		// One for a mailbox the connection no longer covers is not the caller's to see.
		if (covered && !covered.includes(toDelivery(row).mailbox.toLowerCase())) return null;
		if (row.status !== "failed" || id.startsWith("test:")) return toDelivery(row);
		// An explicit retry starts a new 3-day window, so an old failure can be sent
		// too; the original creation time stays in the history.
		this.ctx.storage.sql.exec(
			`UPDATE notify_jobs SET status = 'pending', next_at = ?, window_at = ?, updated_at = ? WHERE id = ?`,
			Date.now(),
			Date.now(),
			Date.now(),
			id,
		);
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
		let resumed = 0;
		for (const table of JOB_TABLES) {
			resumed += this.ctx.storage.sql.exec(
				// Held jobs only: a job a running drain has claimed (next_at within the claim) keeps its claim.
				`UPDATE ${table} SET next_at = ? WHERE status = 'pending' AND next_at > ? AND id NOT LIKE 'test:%'`,
				now,
				now + (table === "ticket_jobs" ? TICKET_CLAIM_MS : CLAIM_MS),
			).rowsWritten;
		}
		await this.rearm();
		return { resumed };
	}

	/**
	 * Telegram pairing: the chats that wrote to the bot lately (getUpdates),
	 * newest first, so a person picks theirs. Only this object opens the token.
	 */
	async pairChats(): Promise<{ ok: true; chats: { id: string; name: string; type: string }[] } | { ok: false; status: number | null; error: string }> {
		const id = this.connectionId();
		const registry = this.registry();
		if (!id || !registry) return { ok: false, status: null, error: "Integrations are not set up on this deployment." };
		const found = await registry.getConnectionForDelivery(id);
		if (!found) return { ok: false, status: null, error: "Connection not found" };
		if (found.connection.adapter !== "telegram") return { ok: false, status: null, error: "Only Telegram connections are paired." };
		let token: string;
		try {
			token = await openConnectionSecret(found.secretCt, await (this.deps.keyMaterial ?? (() => connectionKeyMaterial(this.env)))(), id);
		} catch {
			return { ok: false, status: null, error: UNREADABLE_SECRET_REASON };
		}
		const { telegramUpdatesRequest, chatsFromUpdates } = await import("./adapters/telegram");
		try {
			const response = await (this.deps.fetch ?? fetch)(telegramUpdatesRequest(token), { redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
			// A body that fails to read is a failure (caught below), never "no chats".
			const body = await response.text();
			// Never cut and parse: a cut answer would read as "no chats".
			if (body.length > 4 * 1024 * 1024) return { ok: false, status: 413, error: "Telegram's answer was too large to read. Try again in a minute." };
			if (response.status === 409) {
				return { ok: false, status: 409, error: "This bot has a webhook set, so its messages cannot be read here. Remove the webhook (deleteWebhook) or use another bot." };
			}
			if (response.status === 401 || response.status === 404) return { ok: false, status: response.status, error: "Telegram refused the bot token." };
			if (!response.ok) return { ok: false, status: response.status, error: `Telegram answered ${response.status}. Try again in a minute.` };
			const chats = chatsFromUpdates(body);
			if (!chats) return { ok: false, status: null, error: "Telegram's answer could not be read. Try again in a minute." };
			return { ok: true, chats };
		} catch (e) {
			return { ok: false, status: null, error: ((e as Error).message || "request failed").split(token).join("…") };
		}
	}

	/**
	 * Hold every waiting job until {@link resume}, or the next look in
	 * {@link PARK_RECHECK_MS}, so the alarm does not spin for a connection that
	 * cannot send.
	 */
	private park(): void {
		const until = Date.now() + PARK_RECHECK_MS;
		for (const table of JOB_TABLES) {
			this.ctx.storage.sql.exec(
				`UPDATE ${table} SET next_at = ? WHERE status = 'pending' AND id NOT LIKE 'test:%' AND next_at < ?`,
				until,
				until,
			);
		}
	}

	/**
	 * Pause the connection and hold its jobs. When the registry refuses (a fix
	 * landed since this drain read the connection), hold nothing: look again
	 * shortly with the new state.
	 */
	private async pauseAndHold(registry: ConnectionRegistry, id: string, reason: string, readAt: string): Promise<void> {
		if (await registry.pauseConnection(id, reason, readAt)) this.park();
		else this.defer(Date.now(), 1000);
	}

	private async cooldownUntil(): Promise<number> {
		return Number((await this.ctx.storage.get<number>(COOLDOWN_KEY)) ?? 0);
	}

	/** The connection was deleted: drop everything. */
	async forget(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		this.ensureSchema();
	}

	/** Push every due job out by `ms`, so a failing drain is not re-run at once by {@link rearm}. */
	private defer(now: number, ms: number): void {
		for (const table of JOB_TABLES) {
			this.ctx.storage.sql.exec(`UPDATE ${table} SET next_at = ? WHERE status = 'pending' AND next_at < ?`, now + ms, now + ms);
		}
	}

	/** Every job due by `now` waits until `until` (the deployment is locked, the owner check is unsure). */
	private holdDue(now: number, until: number): void {
		for (const table of JOB_TABLES) {
			this.ctx.storage.sql.exec(`UPDATE ${table} SET next_at = ? WHERE status = 'pending' AND next_at <= ?`, until, now);
		}
	}

	async alarm(): Promise<void> {
		if (await this.shardHost().isShard()) {
			await this.shardHost().alarm();
			return;
		}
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
			.exec(
				`SELECT MIN(at) AS at FROM (
				   SELECT MIN(next_at) AS at FROM notify_jobs WHERE status = 'pending' AND next_at < ?1
				   UNION ALL
				   SELECT MIN(next_at) AS at FROM ticket_jobs WHERE status = 'pending' AND next_at < ?1
				 )`,
				PARKED_AT,
			)
			.toArray()[0] as { at: number | null } | undefined;
		// Exactly the next due time (not merely earlier): a claim's alarm must not outlive the claim.
		if (next?.at == null) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(Math.max(Number(next.at), Date.now()));
	}

	private prune(now: number): void {
		this.tickets.prune(now, JOB_MAX_AGE_MS);
		this.ctx.storage.sql.exec(`DELETE FROM notify_seen WHERE at < ?`, now - SEEN_KEPT_MS);
		this.ctx.storage.sql.exec(
			`UPDATE notify_jobs SET status = 'failed', last_error = 'Not sent within 3 days', updated_at = ?
			  WHERE status = 'pending' AND COALESCE(window_at, created_at) < ?`,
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
			if (!id || !registry) {
				this.defer(now, ERROR_RETRY_MS);
				return;
			}
			if (await (this.deps.locked ?? (() => backgroundLocked(this.env)))()) {
				this.holdDue(now, now + LOCKED_RETRY_MS);
				return;
			}

			// The service asked us to wait (a rate limit): new jobs wait too.
			const cooldown = await this.cooldownUntil();
			if (cooldown > now) {
				this.defer(now, cooldown - now);
				return;
			}

			const found = await registry.getConnectionForDelivery(id);
			if (!found) {
				// Deleted: nothing here will ever be sent.
				await this.forget();
				return;
			}
			// Paused or uninstalled: hold until a person fixes it (resume), looking again every few hours, or 3 days pass.
			if (found.connection.status !== "active" || !found.installed) {
				this.park();
				return;
			}
			// A preview adapter turned off again: send nothing, hold its work with the reason, look again later.
			if (!this.listed(found.connection.adapter)) {
				const reason = NOT_LISTED_REASON(found.connection.adapter);
				for (const table of JOB_TABLES) {
					this.ctx.storage.sql.exec(`UPDATE ${table} SET last_error = ? WHERE status = 'pending' AND id NOT LIKE 'test:%'`, reason);
				}
				this.park();
				return;
			}
			// Telegram: nothing can be sent until a chat is paired; hold until then.
			if (ADAPTERS[found.connection.adapter].needsPairing && !found.connection.options?.chatId) {
				await this.pauseAndHold(registry, id, PAIR_FIRST_REASON, found.connection.updatedAt);
				return;
			}

			const verdict = await (this.deps.ownerVerdict ?? ((o, m) => this.owners.verdict(o, m, now)))(found.owner, found.connection.mailboxes);
			if (verdict === "lost") {
				await this.pauseAndHold(registry, id, OWNER_PAUSE_REASON, found.connection.updatedAt);
				return;
			}
			if (verdict === "unknown") {
				this.holdDue(now, now + OWNER_CHECK_RETRY_MS);
				return;
			}

			let rows = (
				only
					? only.map((jobId) => this.row(jobId)).filter((r): r is JobRow => !!r && r.status === "pending")
					: (this.ctx.storage.sql
							.exec(
									`SELECT * FROM notify_jobs WHERE status = 'pending' AND next_at <= ? AND id NOT LIKE 'test:%' ORDER BY next_at ASC LIMIT ?`,
									now,
									SEND_BATCH,
								)
							.toArray() as unknown as JobRow[])
			).slice(0, SEND_BATCH);
			// A test or a retry of one notification runs only that one.
			let ticketRows = only ? [] : this.tickets.due(now, SEND_BATCH);
			// Work this connection cannot do (a rule pointed the wrong kind of action at it): fail it, never loop.
			const kind = adapterKind(found.connection.adapter);
			if (kind === "ticket" && rows.length > 0) {
				for (const row of rows) {
					this.ctx.storage.sql.exec(
						`UPDATE notify_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
						NOT_NOTIFY_REASON,
						now,
						row.id,
					);
				}
				rows = [];
			}
			if (kind === "notify" && ticketRows.length > 0) {
				this.tickets.failAll(now, NOT_TICKETS_REASON);
				ticketRows = [];
			}
			if (rows.length === 0 && ticketRows.length === 0) return;

			let secret: string;
			try {
				secret = await openConnectionSecret(found.secretCt, await (this.deps.keyMaterial ?? (() => connectionKeyMaterial(this.env)))(), id);
			} catch {
				// Not a passing fault: the key changed (AUTH_SECRET set or rotated). Wait for a person.
				await this.pauseAndHold(registry, id, UNREADABLE_SECRET_REASON, found.connection.updatedAt);
				return;
			}
			// Subrequests left for this pass: each send is two (the registry read before it, and the request).
			let budget = SEND_BATCH * 2;
			const adapter = rows.length > 0 ? await loadAdapter(found.connection.adapter) : null;
			for (const row of adapter ? rows : []) {
				// Claim it, so an overlapping drain (a manual retry during the alarm's) cannot send it too.
				// A sample keeps PARKED_AT, so a crash mid-send can never turn it into a real notification later.
				const claimed = this.ctx.storage.sql.exec(
					`UPDATE notify_jobs SET next_at = CASE WHEN id LIKE 'test:%' THEN next_at ELSE ? END
					  WHERE id = ? AND status = 'pending' AND (next_at <= ? OR next_at = ?)`,
					Date.now() + CLAIM_MS,
					row.id,
					Date.now(),
					PARKED_AT,
				).rowsWritten;
				if (!claimed) continue;
				budget -= 2;
				// If the object dies during the send, the alarm picks the job up when the claim ends.
				await this.armAt(Date.now() + CLAIM_MS);
				// Last, right before the request (nothing awaited in between), read the
				// connection again: its mailboxes or credential may have changed during
				// the owner check, the decryption, the alarm call or the previous send.
				// If so, give the claim back and stop; the next drain starts at once with
				// the new state. Batches of 20 keep sends and reads under 50 subrequests.
				const fresh = await registry.getConnectionForDelivery(id);
				if (!fresh || fresh.connection.updatedAt !== found.connection.updatedAt || fresh.connection.status !== "active" || !fresh.installed) {
					this.ctx.storage.sql.exec(
						`UPDATE notify_jobs SET next_at = ? WHERE id = ? AND status = 'pending' AND id NOT LIKE 'test:%'`,
						Date.now(),
						row.id,
					);
					return;
				}
				const verdict = await this.sendOne(found.connection.adapter, adapter!, secret, found.connection.options ?? {}, row, found.connection.mailboxes);
				if (verdict.kind === "auth") {
					await this.pauseAndHold(registry, id, AUTH_PAUSE_REASON(verdict.status), found.connection.updatedAt);
					return;
				}
				// Rate limited: everything due, and anything queued meanwhile, waits for the time the service asked for.
				if (verdict.kind === "retry" && verdict.retryAfterMs !== null) {
					await this.coolDown(verdict.retryAfterMs);
					return;
				}
			}
			if (ticketRows.length > 0) await this.drainTickets(ticketRows, found, registry, id, secret, budget);
		} catch (e) {
			console.error("connector: drain failed:", (e as Error).message);
			try {
				this.defer(Date.now(), ERROR_RETRY_MS);
			} catch {
				// the finally below still re-arms
			}
		} finally {
			await this.rearm().catch(() => {});
		}
	}

	/** The service asked us to wait: everything due, and anything queued meanwhile, waits that long. */
	private async coolDown(ms: number): Promise<void> {
		const wait = Math.min(Math.max(ms, 1000), WEBHOOK_RETRY_AFTER_MAX_MS);
		await this.ctx.storage.put(COOLDOWN_KEY, Date.now() + wait);
		this.defer(Date.now(), wait);
	}

	/**
	 * One step for each due ticket job (./connector-tickets.ts), within what is
	 * left of the batch. Each step that calls out re-reads the connection first,
	 * as a notification does, and stops the pass when it changed.
	 */
	private async drainTickets(
		listed: TicketJobRow[],
		found: ConnectionForDelivery,
		registry: ConnectionRegistry,
		id: string,
		secret: string,
		budget: number,
	): Promise<void> {
		const type = found.connection.adapter;
		const adapter = await loadTicketAdapter(type);
		if (!adapter) {
			this.tickets.failAll(Date.now(), NOT_TICKETS_REASON);
			return;
		}
		const scrub = (text: string) => (secret ? String(text).split(secret).join("…") : String(text));
		for (const item of listed) {
			// Room for the registry read and a step's calls: at most four (a search by label
			// and one by text, each following a renamed repository's redirect).
			if (budget < 5) break;
			const row = this.tickets.job(item.id);
			if (!row || row.status !== "pending" || Number(row.next_at) > Date.now()) continue;
			// A reply waiting for its ticket, or a job that can only fail: no call.
			if (this.tickets.settleWithoutCall(row, Date.now())) continue;
			if (!this.tickets.claim(row.id, Date.now(), TICKET_CLAIM_MS)) continue;
			// If the object dies during the step, the alarm picks the job up when the claim ends.
			await this.armAt(Date.now() + TICKET_CLAIM_MS);
			// Last, right before the call: the connection may have changed (see the notify loop).
			const fresh = await registry.getConnectionForDelivery(id);
			budget -= 1;
			// Also the preview switch (read from the environment, fixed per deployed version; checked again all the same).
			if (!fresh || fresh.connection.updatedAt !== found.connection.updatedAt || fresh.connection.status !== "active" || !fresh.installed || !this.listed(fresh.connection.adapter)) {
				this.tickets.release(row.id, Date.now());
				return;
			}
			const outcome = await this.tickets.step(row, {
				adapter,
				secret,
				options: found.connection.options ?? {},
				mailboxes: found.connection.mailboxes,
				revision: found.connection.updatedAt,
				send: (request) => this.sendTicketRequest(type, secret, request),
				scrub,
				now: () => Date.now(),
			});
			budget -= outcome.calls;
			if (outcome.kind === "auth") {
				await this.pauseAndHold(registry, id, AUTH_PAUSE_REASON(outcome.status), found.connection.updatedAt);
				return;
			}
			if (outcome.kind === "rate") {
				await this.coolDown(outcome.ms);
				return;
			}
		}
	}

	private async sendOne(
		type: AdapterType,
		adapter: Awaited<ReturnType<typeof loadAdapter>>,
		secret: string,
		options: ConnectionOptions,
		row: JobRow,
		mailboxes: string[] | null,
	): Promise<DeliveryVerdict> {
		const now = Date.now();
		let attempts = Number(row.attempts) + 1;
		let verdict: DeliveryVerdict;
		try {
			const event = JSON.parse(row.payload) as NotifyEvent;
			const request = adapter.render(event, secret, options);
			// Checked at send time: the connection's mailboxes may have been narrowed
			// since the rule queued this, and then that mailbox's mail stays out.
			if (mailboxes !== null && !mailboxes.includes(String(event.mailbox).toLowerCase())) {
				verdict = { kind: "reject", status: 0, error: `This connection no longer covers ${event.mailbox}.` };
			} else if (!adapterHostAllowed(type, new URL(request.url).hostname, secret)) {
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
		// A credential can sit in a request URL (Telegram's bot token): never store it in an error.
		if (verdict.kind !== "ok" && secret) verdict = { ...verdict, error: verdict.error.split(secret).join("…") };

		if (verdict.kind === "ok") {
			this.ctx.storage.sql.exec(
				`UPDATE notify_jobs SET status = 'sent', attempts = ?, last_status = 200, last_error = NULL, updated_at = ? WHERE id = ?`,
				attempts,
				now,
				row.id,
			);
		} else if (verdict.kind === "retry") {
			// A rate limit is the service pacing us, not a failure: it costs no attempt
			// (the 3-day limit still ends it).
			if (verdict.status === 429) attempts = Number(row.attempts);
			const backoff = webhookRetryDelayMs(Math.max(attempts, 1));
			const wait =
				verdict.retryAfterMs !== null ? Math.min(Math.max(verdict.retryAfterMs, 1000), WEBHOOK_RETRY_AFTER_MAX_MS) : backoff;
			const giveUp = attempts >= WEBHOOK_MAX_ATTEMPTS || wait === null;
			this.ctx.storage.sql.exec(
				`UPDATE notify_jobs SET status = ?, attempts = ?, next_at = CASE WHEN id LIKE 'test:%' THEN ? ELSE ? END,
				        last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
				giveUp ? "failed" : "pending",
				attempts,
				PARKED_AT,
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

/** Tables of jobs the alarm sends from. */
const JOB_TABLES = ["notify_jobs", "ticket_jobs"] as const;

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
