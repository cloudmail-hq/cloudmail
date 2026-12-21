/**
 * Storage for outbound webhooks: endpoints, deliveries and the attempt log.
 *
 * Runs over a minimal SQL interface, like `AuthStore`, so the same code backs
 * `WebhookDO` and the unit tests (`node:sqlite`). No network here: the Durable
 * Object fetches, then hands each outcome back to {@link WebhookStore.recordAttempt},
 * which owns every scheduling decision.
 *
 * One global instance. Volume is "a few events per message", and keeping
 * endpoints and their deliveries in one SQLite database is what makes
 * "enqueue once per matching endpoint" and the auto-disable counter plain
 * transactions.
 */

import {
	WEBHOOK_FAILING_NOTICE_AFTER_MS,
	WEBHOOK_MAX_ATTEMPTS,
	WEBHOOK_RETRY_AFTER_MAX_MS,
	isWebhookEventType,
	jitterDelayMs,
	shouldAutoDisable,
	webhookRetryDelayMs,
	type WebhookEventType,
} from "../../shared/webhooks";

export interface WebhookSql {
	exec(query: string, ...bindings: unknown[]): { toArray(): any[] };
}

export type WebhookTransaction = <T>(fn: () => T) => T;

export type DeliveryStatus = "pending" | "retrying" | "delivered" | "failed";

export interface WebhookEndpoint {
	id: string;
	name: string;
	url: string;
	events: WebhookEventType[];
	/** Mailbox addresses this endpoint hears about, or null for all of them. */
	mailboxes: string[] | null;
	enabled: boolean;
	/** Why it is off when the system switched it off; null when a person did. */
	disabledReason: string | null;
	/**
	 * Set when its owner no longer holds the authority it needs. Nothing is
	 * sent and new events are held until an administrator adopts it.
	 */
	pausedReason: string | null;
	pausedAt: number | null;
	/** Last four characters of the secret, so a person can tell two apart. */
	secretHint: string;
	/** The account whose authority it runs on: its creator, or the admin who adopted it. */
	createdBy: string | null;
	createdAt: number;
	updatedAt: number;
	consecutiveFailures: number;
	lastSuccessAt: number | null;
	lastFailureAt: number | null;
	/**
	 * Which engine sends its deliveries: `legacy`, this registry's own queue,
	 * or `shard`, a Durable Object of its own (./webhook-shard.ts).
	 */
	engine: WebhookEngine;
}

export type WebhookEngine = "legacy" | "shard";

export interface WebhookAttempt {
	attempt: number;
	statusCode: number | null;
	durationMs: number;
	error: string | null;
	at: number;
}

export interface WebhookDelivery {
	id: string;
	endpointId: string;
	eventId: string;
	eventType: WebhookEventType;
	mailbox: string;
	status: DeliveryStatus;
	attempts: number;
	nextAttemptAt: number | null;
	lastStatusCode: number | null;
	lastError: string | null;
	lastDurationMs: number | null;
	createdAt: number;
	updatedAt: number;
	test: boolean;
	attemptLog?: WebhookAttempt[];
}

/** What the DO needs to send one delivery. */
export interface DueDelivery {
	id: string;
	endpointId: string;
	url: string;
	secret: string;
	eventType: WebhookEventType;
	payload: string;
	attempt: number;
}

export interface AttemptOutcome {
	statusCode: number | null;
	durationMs: number;
	error: string | null;
	/** From `Retry-After` on a 429 or 503, already clamped. */
	retryAfterMs?: number | null;
	/** The receiver sent `webhook-delivery: abort-message`: fail this one, do not retry. */
	abort?: boolean;
}

/** What the owner and admins should be told after an attempt, if anything. */
export type WebhookNotice = "failing" | "disabled";

/** Who an endpoint's authority comes from. `kind` is null on rows from before it was stored. */
export interface EndpointOwner {
	id: string | null;
	kind: "user" | "service" | null;
}

/** Deliveries kept per endpoint; older finished ones are pruned. */
export const DELIVERIES_KEPT_PER_ENDPOINT = 100;

/**
 * How long a claimed delivery is held before another run may take it.
 * Comfortably above the 10 s request timeout, so a delivery is never sent twice
 * concurrently, while one abandoned by an evicted object is picked up again.
 */
export const CLAIM_LEASE_MS = 2 * 60_000;

const MAX_ERROR_LENGTH = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long an event id is remembered per endpoint, so a late re-send (an
 * outbox retry, a redelivered message) is not posted twice. Kept apart from
 * the delivery rows, which are pruned by count.
 */
export const WEBHOOK_EVENT_DEDUP_MS = 14 * DAY_MS;

/** Deliveries held for a paused endpoint longer than this fail unsent. */
export const WEBHOOK_HELD_MAX_MS = 3 * DAY_MS;

export const OWNER_LOST_ACCESS_REASON =
	"Its owner no longer has settings access to every mailbox it covers. An administrator must adopt it.";

const MIGRATIONS: { name: string; statements: string[] }[] = [
	{
		name: "0001_webhooks",
		statements: [
			`CREATE TABLE IF NOT EXISTS webhook_endpoints (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				url TEXT NOT NULL,
				secret TEXT NOT NULL,
				events TEXT NOT NULL,
				mailboxes TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				disabled_reason TEXT,
				created_by TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				consecutive_failures INTEGER NOT NULL DEFAULT 0,
				failing_since INTEGER,
				last_success_at INTEGER,
				last_failure_at INTEGER
			)`,
			`CREATE TABLE IF NOT EXISTS webhook_deliveries (
				id TEXT PRIMARY KEY,
				endpoint_id TEXT NOT NULL,
				event_id TEXT NOT NULL,
				event_type TEXT NOT NULL,
				mailbox TEXT NOT NULL,
				payload TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER,
				last_status_code INTEGER,
				last_error TEXT,
				last_duration_ms INTEGER,
				is_test INTEGER NOT NULL DEFAULT 0,
				-- Held while an attempt is in flight. Separate from next_attempt_at
				-- so a manual retry during a long backoff is not mistaken for a
				-- concurrent send, and disabling an endpoint cannot clear it.
				lease_until INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
			// One delivery per event per endpoint: a re-sent event (a retried
			// handler, a double-reported bounce) is a no-op, not a second POST.
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_deliveries_event
				ON webhook_deliveries(endpoint_id, event_id)`,
			`CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
				ON webhook_deliveries(status, next_attempt_at)`,
			`CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint
				ON webhook_deliveries(endpoint_id, created_at DESC)`,
			`CREATE TABLE IF NOT EXISTS webhook_attempts (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				delivery_id TEXT NOT NULL,
				attempt INTEGER NOT NULL,
				status_code INTEGER,
				duration_ms INTEGER NOT NULL,
				error TEXT,
				at INTEGER NOT NULL
			)`,
			`CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery
				ON webhook_attempts(delivery_id)`,
		],
	},
	{
		name: "0002_reliable_inbound",
		statements: [
			// Event ids already sent per endpoint, kept 14 days. Seeded from
			// the delivery rows so nothing queued before this is sent again.
			`CREATE TABLE IF NOT EXISTS webhook_event_dedup (
				endpoint_id TEXT NOT NULL,
				event_id TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				PRIMARY KEY (endpoint_id, event_id)
			)`,
			`CREATE INDEX IF NOT EXISTS idx_webhook_event_dedup_expiry
				ON webhook_event_dedup(expires_at)`,
			`INSERT OR IGNORE INTO webhook_event_dedup (endpoint_id, event_id, expires_at)
				SELECT endpoint_id, event_id, created_at + ${WEBHOOK_EVENT_DEDUP_MS}
				  FROM webhook_deliveries WHERE is_test = 0`,
			// 'user' or 'service'; NULL on endpoints created before this.
			`ALTER TABLE webhook_endpoints ADD COLUMN created_by_kind TEXT`,
			`ALTER TABLE webhook_endpoints ADD COLUMN paused_at INTEGER`,
			`ALTER TABLE webhook_endpoints ADD COLUMN paused_reason TEXT`,
			// When the owner was told it has been failing; cleared by a success.
			`ALTER TABLE webhook_endpoints ADD COLUMN failing_notice_at INTEGER`,
		],
	},
	{
		// Installable integrations (shared/adapters.ts): which adapters an
		// administrator installed, and the connections made with them. The
		// credential is stored encrypted (../lib/connection-secrets.ts).
		name: "0003_connections",
		statements: [
			`CREATE TABLE IF NOT EXISTS adapter_installs (
				type TEXT PRIMARY KEY,
				installed_by TEXT,
				installed_at INTEGER NOT NULL
			)`,
			`CREATE TABLE IF NOT EXISTS connections (
				id TEXT PRIMARY KEY,
				adapter TEXT NOT NULL,
				name TEXT NOT NULL,
				mailboxes TEXT,
				secret_ct TEXT NOT NULL,
				secret_hint TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active',
				paused_reason TEXT,
				created_by TEXT,
				created_by_kind TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`,
		],
	},
	{
		// Per-adapter settings that are not secret (Telegram's paired chat).
		name: "0004_connection_options",
		statements: [`ALTER TABLE connections ADD COLUMN options TEXT`],
	},
	{
		// Delivery shards (./webhook-shard.ts): which engine sends an endpoint's
		// deliveries, a revision that every change to the row moves on (so a
		// shard's status report never overwrites a newer change), the events
		// waiting to be handed to a shard, and shard clean-ups still to do.
		name: "0005_webhook_shards",
		statements: [
			`ALTER TABLE webhook_endpoints ADD COLUMN engine TEXT NOT NULL DEFAULT 'legacy'`,
			`ALTER TABLE webhook_endpoints ADD COLUMN rev INTEGER NOT NULL DEFAULT 0`,
			// Set once a shard has been used, so its log is read and it is cleaned up.
			`ALTER TABLE webhook_endpoints ADD COLUMN shard_used INTEGER NOT NULL DEFAULT 0`,
			// Deliveries waiting in the shard, as it last reported.
			`ALTER TABLE webhook_endpoints ADD COLUMN shard_pending INTEGER NOT NULL DEFAULT 0`,
			// After a fall back to legacy, not switched again before this.
			`ALTER TABLE webhook_endpoints ADD COLUMN engine_hold_until INTEGER`,
			`ALTER TABLE webhook_endpoints ADD COLUMN engine_note TEXT`,
			`CREATE TABLE IF NOT EXISTS webhook_shard_outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				endpoint_id TEXT NOT NULL,
				event_id TEXT NOT NULL,
				event_type TEXT NOT NULL,
				mailbox TEXT NOT NULL,
				payload TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_at INTEGER NOT NULL,
				-- Held while a hand-over is in flight, so a roll back or a second
				-- hand-over cannot also queue it.
				lease_until INTEGER,
				-- Set just before it is first sent to the shard. From then on the shard
				-- may hold it (an answer can be lost), so it is never queued here by a
				-- roll back, only by the fall back.
				offered INTEGER NOT NULL DEFAULT 0
			)`,
			`CREATE INDEX IF NOT EXISTS idx_webhook_shard_outbox_due ON webhook_shard_outbox(next_at)`,
			`CREATE TABLE IF NOT EXISTS webhook_shard_cleanup (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				endpoint_id TEXT NOT NULL,
				action TEXT NOT NULL,
				arg TEXT,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_at INTEGER NOT NULL
			)`,
		],
	},
];

export const WEBHOOK_MIGRATION_NAMES = MIGRATIONS.map((m) => m.name);

function parseJsonArray(value: unknown): string[] {
	if (typeof value !== "string") return [];
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

function rowToEndpoint(row: any): WebhookEndpoint {
	const mailboxes = row.mailboxes == null ? null : parseJsonArray(row.mailboxes);
	return {
		id: String(row.id),
		name: String(row.name),
		url: String(row.url),
		events: parseJsonArray(row.events).filter(isWebhookEventType),
		mailboxes,
		enabled: Number(row.enabled) === 1,
		disabledReason: row.disabled_reason ?? null,
		pausedReason: row.paused_at == null ? null : (row.paused_reason ?? OWNER_LOST_ACCESS_REASON),
		pausedAt: row.paused_at == null ? null : Number(row.paused_at),
		secretHint: String(row.secret).slice(-4),
		createdBy: row.created_by ?? null,
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
		consecutiveFailures: Number(row.consecutive_failures ?? 0),
		lastSuccessAt: row.last_success_at == null ? null : Number(row.last_success_at),
		lastFailureAt: row.last_failure_at == null ? null : Number(row.last_failure_at),
		engine: row.engine === "shard" ? "shard" : "legacy",
	};
}

function rowToDelivery(row: any): WebhookDelivery {
	return {
		id: String(row.id),
		endpointId: String(row.endpoint_id),
		eventId: String(row.event_id),
		eventType: row.event_type as WebhookEventType,
		mailbox: String(row.mailbox),
		status: row.status as DeliveryStatus,
		attempts: Number(row.attempts),
		nextAttemptAt: row.next_attempt_at == null ? null : Number(row.next_attempt_at),
		lastStatusCode: row.last_status_code == null ? null : Number(row.last_status_code),
		lastError: row.last_error ?? null,
		lastDurationMs: row.last_duration_ms == null ? null : Number(row.last_duration_ms),
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
		test: Number(row.is_test) === 1,
	};
}

function newId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

export interface CreateEndpointInput {
	name: string;
	url: string;
	secret: string;
	events: WebhookEventType[];
	mailboxes: string[] | null;
	enabled: boolean;
	createdBy: string | null;
	createdByKind?: "user" | "service" | null;
	now: number;
}

export interface UpdateEndpointInput {
	name?: string;
	url?: string;
	events?: WebhookEventType[];
	mailboxes?: string[] | null;
	enabled?: boolean;
	now: number;
}

export interface EnqueueInput {
	eventId: string;
	type: WebhookEventType;
	mailbox: string;
	/**
	 * `message.received` only: the address the message was sent to (a group,
	 * an alias). An endpoint naming this address matches too.
	 */
	deliveredTo?: string;
	/** The complete JSON body, identical for every endpoint and every retry. */
	payload: string;
	now: number;
}

/** What a shard must still be told: empty itself, forget a mailbox, or look at its queue again. */
export type ShardCleanupAction = "purge" | "forget" | "kick";

/** What a shard reports back about its endpoint. */
export interface ShardStatus {
	enabled: boolean;
	disabledReason: string | null;
	pausedAt: number | null;
	pausedReason: string | null;
	consecutiveFailures: number;
	failingSince: number | null;
	lastSuccessAt: number | null;
	lastFailureAt: number | null;
	failingNoticeAt: number | null;
	/** Deliveries waiting in the shard. */
	pending: number;
	/** The shard's copy's `updated_at`: when it switched the endpoint off or paused it, if it did. */
	updatedAt: number;
}

/** What the registry made of a shard's report. */
export interface ShardStatusResult {
	/** The whole report was taken (the row had not changed since the shard read it). */
	applied: boolean;
	/** The endpoint was switched off, or paused, by this report. */
	disabled: boolean;
	paused: boolean;
}

/** An event waiting in the registry to be handed to a shard. */
export interface OutboxRow {
	id: number;
	endpointId: string;
	eventId: string;
	type: WebhookEventType;
	mailbox: string;
	payload: string;
	createdAt: number;
	attempts: number;
	/** Sent to the shard before: it may hold it. */
	offered: boolean;
}

/** An event as handed to a shard. */
export interface ForwardedEvent {
	eventId: string;
	type: WebhookEventType;
	mailbox: string;
	payload: string;
	createdAt: number;
}

/** Whether an endpoint's mailbox filter covers this event. */
function endpointCovers(endpoint: WebhookEndpoint, mailbox: string, deliveredTo: string | null): boolean {
	if (endpoint.mailboxes === null) return true;
	return endpoint.mailboxes.includes(mailbox) || (deliveredTo !== null && endpoint.mailboxes.includes(deliveredTo));
}

export interface WebhookStoreOptions {
	/** Source of retry jitter, [0, 1). Tests pin it. */
	random?: () => number;
	/**
	 * Prefix of new delivery ids. A shard's ids name its endpoint
	 * (`whd_<endpoint>_<uuid>`), so the registry can find one by id alone.
	 */
	deliveryPrefix?: string;
}

export class WebhookStore {
	private readonly random: () => number;
	private readonly deliveryPrefix: string;

	constructor(
		private readonly sql: WebhookSql,
		private readonly transaction: WebhookTransaction,
		options: WebhookStoreOptions = {},
	) {
		this.random = options.random ?? Math.random;
		this.deliveryPrefix = options.deliveryPrefix ?? "whd";
		this.migrate();
	}

	private migrate(): void {
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`,
		);
		const applied = new Set(
			this.sql.exec(`SELECT name FROM applied_migrations`).toArray().map((r) => String(r.name)),
		);
		for (const m of MIGRATIONS) {
			if (applied.has(m.name)) continue;
			this.transaction(() => {
				for (const stmt of m.statements) this.sql.exec(stmt);
				this.sql.exec(`INSERT INTO applied_migrations (name, applied_at) VALUES (?, ?)`, m.name, Date.now());
			});
		}
	}

	private one(query: string, ...bindings: unknown[]): any | undefined {
		return this.sql.exec(query, ...bindings).toArray()[0];
	}

	// ── Endpoints ──────────────────────────────────────────────────

	listEndpoints(): WebhookEndpoint[] {
		return this.sql
			.exec(`SELECT * FROM webhook_endpoints ORDER BY created_at ASC`)
			.toArray()
			.map(rowToEndpoint);
	}

	getEndpoint(id: string): WebhookEndpoint | null {
		const row = this.one(`SELECT * FROM webhook_endpoints WHERE id = ?`, id);
		return row ? rowToEndpoint(row) : null;
	}

	createEndpoint(input: CreateEndpointInput): WebhookEndpoint {
		const id = newId("wh");
		this.sql.exec(
			`INSERT INTO webhook_endpoints
				(id, name, url, secret, events, mailboxes, enabled, created_by, created_by_kind, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			input.name,
			input.url,
			input.secret,
			JSON.stringify(input.events),
			input.mailboxes === null ? null : JSON.stringify(input.mailboxes),
			input.enabled ? 1 : 0,
			input.createdBy,
			input.createdBy === null ? null : (input.createdByKind ?? "user"),
			input.now,
			input.now,
		);
		return this.getEndpoint(id)!;
	}

	updateEndpoint(id: string, patch: UpdateEndpointInput): WebhookEndpoint | null {
		return this.transaction(() => {
			const current = this.getEndpoint(id);
			if (!current) return null;
			const enabled = patch.enabled ?? current.enabled;
			// Turning an endpoint back on is a person saying "it works now", so the
			// failure streak that switched it off starts over.
			const reEnabled = enabled && !current.enabled;
			// A different mailbox list may be one the owner does hold. The pause
			// lifts; the check before the next attempt pauses it again if not.
			// Any other edit leaves it paused.
			const sorted = (list: string[] | null) => (list === null ? null : [...list].sort());
			const unpause =
				patch.mailboxes !== undefined && JSON.stringify(sorted(patch.mailboxes)) !== JSON.stringify(sorted(current.mailboxes));
			this.sql.exec(
				`UPDATE webhook_endpoints
				    SET rev = rev + 1, name = ?, url = ?, events = ?, mailboxes = ?, enabled = ?,
				        disabled_reason = CASE WHEN ? = 1 THEN NULL ELSE disabled_reason END,
				        consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures END,
				        failing_since = CASE WHEN ? = 1 THEN NULL ELSE failing_since END,
				        failing_notice_at = CASE WHEN ? = 1 THEN NULL ELSE failing_notice_at END,
				        paused_at = CASE WHEN ? = 1 THEN NULL ELSE paused_at END,
				        paused_reason = CASE WHEN ? = 1 THEN NULL ELSE paused_reason END,
				        updated_at = ?
				  WHERE id = ?`,
				patch.name ?? current.name,
				patch.url ?? current.url,
				JSON.stringify(patch.events ?? current.events),
				patch.mailboxes === undefined
					? current.mailboxes === null
						? null
						: JSON.stringify(current.mailboxes)
					: patch.mailboxes === null
						? null
						: JSON.stringify(patch.mailboxes),
				enabled ? 1 : 0,
				enabled ? 1 : 0,
				reEnabled ? 1 : 0,
				reEnabled ? 1 : 0,
				reEnabled ? 1 : 0,
				unpause ? 1 : 0,
				unpause ? 1 : 0,
				patch.now,
				id,
			);
			// Switched off by hand: nothing queued should go out afterwards.
			if (!enabled && current.enabled) this.abandonQueued(id, "Endpoint disabled", patch.now);
			return this.getEndpoint(id);
		});
	}

	/** Whose authority the endpoint runs on. */
	getEndpointOwner(id: string): EndpointOwner | null {
		const row = this.one(`SELECT created_by, created_by_kind FROM webhook_endpoints WHERE id = ?`, id);
		if (!row) return null;
		const kind = row.created_by_kind === "user" || row.created_by_kind === "service" ? row.created_by_kind : null;
		return { id: row.created_by ?? null, kind };
	}

	/**
	 * Hold everything for an endpoint whose owner lost the authority it needs.
	 * Returns true when this call paused it (it was running before).
	 */
	pauseEndpoint(id: string, reason: string, now: number): boolean {
		const rows = this.sql
			.exec(
				`UPDATE webhook_endpoints SET rev = rev + 1, paused_at = ?, paused_reason = ?, updated_at = ?
				  WHERE id = ? AND paused_at IS NULL RETURNING id`,
				now,
				reason,
				now,
				id,
			)
			.toArray();
		if (rows.length === 0) return false;
		// In-flight claims are given back; nothing is sent while paused.
		this.sql.exec(
			`UPDATE webhook_deliveries SET lease_until = NULL
			  WHERE endpoint_id = ? AND status IN ('pending', 'retrying')`,
			id,
		);
		return true;
	}

	/** An administrator takes the endpoint over: it runs on their authority from now on. */
	adoptEndpoint(id: string, owner: { id: string | null; kind: "user" | "service" | null }, now: number): WebhookEndpoint | null {
		const updated = this.sql
			.exec(
				`UPDATE webhook_endpoints
				    SET rev = rev + 1, created_by = ?, created_by_kind = ?, paused_at = NULL, paused_reason = NULL, updated_at = ?
				  WHERE id = ? RETURNING id`,
				owner.id,
				owner.kind,
				now,
				id,
			)
			.toArray();
		return updated.length === 0 ? null : this.getEndpoint(id);
	}

	rotateSecret(id: string, secret: string, now: number): WebhookEndpoint | null {
		this.sql.exec(`UPDATE webhook_endpoints SET rev = rev + 1, secret = ?, updated_at = ? WHERE id = ?`, secret, now, id);
		return this.getEndpoint(id);
	}

	deleteEndpoint(id: string): boolean {
		return this.transaction(() => {
			if (!this.getEndpoint(id)) return false;
			this.deleteEndpointRows(id);
			return true;
		});
	}

	/** Every row of one endpoint. Call inside a transaction. */
	private deleteEndpointRows(id: string): void {
		this.sql.exec(
			`DELETE FROM webhook_attempts WHERE delivery_id IN
				(SELECT id FROM webhook_deliveries WHERE endpoint_id = ?)`,
			id,
		);
		this.sql.exec(`DELETE FROM webhook_deliveries WHERE endpoint_id = ?`, id);
		this.sql.exec(`DELETE FROM webhook_event_dedup WHERE endpoint_id = ?`, id);
		this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE endpoint_id = ?`, id);
		this.sql.exec(`DELETE FROM webhook_endpoints WHERE id = ?`, id);
	}

	/** Event types any enabled endpoint wants for this mailbox (or the address mail was sent to). */
	wantedTypes(mailbox: string, deliveredTo?: string): WebhookEventType[] {
		const address = mailbox.toLowerCase();
		const to = deliveredTo ? deliveredTo.toLowerCase() : null;
		const out = new Set<WebhookEventType>();
		for (const endpoint of this.listEndpoints()) {
			if (!endpoint.enabled) continue;
			if (!endpointCovers(endpoint, address, to)) continue;
			for (const type of endpoint.events) out.add(type);
		}
		return [...out];
	}

	/**
	 * Remove a deleted mailbox: endpoints that covered only it are deleted, it
	 * is dropped from the others, and its queued and logged deliveries go.
	 * Otherwise an endpoint would start receiving a re-created address's mail.
	 */
	forgetMailbox(mailbox: string, now: number): { deleted: string[]; updated: string[] } {
		const address = mailbox.toLowerCase();
		return this.transaction(() => {
			const deleted: string[] = [];
			const updated: string[] = [];
			for (const endpoint of this.listEndpoints()) {
				if (endpoint.mailboxes === null || !endpoint.mailboxes.includes(address)) continue;
				const rest = endpoint.mailboxes.filter((m) => m !== address);
				if (rest.length === 0) {
					this.deleteEndpointRows(endpoint.id);
					deleted.push(endpoint.id);
				} else {
					this.sql.exec(
						`UPDATE webhook_endpoints SET rev = rev + 1, mailboxes = ?, updated_at = ? WHERE id = ?`,
						JSON.stringify(rest),
						now,
						endpoint.id,
					);
					updated.push(endpoint.id);
				}
			}
			this.sql.exec(
				`DELETE FROM webhook_attempts WHERE delivery_id IN
					(SELECT id FROM webhook_deliveries WHERE mailbox = ?)`,
				address,
			);
			this.sql.exec(`DELETE FROM webhook_deliveries WHERE mailbox = ?`, address);
			this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE mailbox = ?`, address);
			return { deleted, updated };
		});
	}

	// ── Deliveries ─────────────────────────────────────────────────

	/**
	 * Queue one event for every enabled endpoint subscribed to it. Returns how
	 * many deliveries were created. An event id an endpoint already had in the
	 * last 14 days is skipped, so replaying an event is safe, and every member
	 * copy of a group message reaches each endpoint once. A paused endpoint
	 * still queues: its deliveries are held until it is adopted.
	 */
	enqueue(input: EnqueueInput): number {
		const { legacy, forwarded } = this.enqueueDetailed(input);
		return legacy + forwarded;
	}

	/** As {@link enqueue}, split into deliveries queued here and events waiting for a shard. */
	enqueueDetailed(input: EnqueueInput): { legacy: number; forwarded: number } {
		const address = input.mailbox.toLowerCase();
		const deliveredTo = input.deliveredTo ? input.deliveredTo.toLowerCase() : null;
		return this.transaction(() => {
			this.sql.exec(
				`DELETE FROM webhook_event_dedup WHERE rowid IN
					(SELECT rowid FROM webhook_event_dedup WHERE expires_at < ? LIMIT 200)`,
				input.now,
			);
			let created = 0;
			let forwarded = 0;
			for (const endpoint of this.listEndpoints()) {
				if (!endpoint.enabled || !endpoint.events.includes(input.type)) continue;
				if (!endpointCovers(endpoint, address, deliveredTo)) continue;
				const fresh = this.sql
					.exec(
						`INSERT INTO webhook_event_dedup (endpoint_id, event_id, expires_at) VALUES (?, ?, ?)
						 ON CONFLICT(endpoint_id, event_id) DO NOTHING RETURNING endpoint_id`,
						endpoint.id,
						input.eventId,
						input.now + WEBHOOK_EVENT_DEDUP_MS,
					)
					.toArray();
				if (fresh.length === 0) continue;
				// The delivery row's own unique index is the second guard.
				const exists = this.one(
					`SELECT 1 AS x FROM webhook_deliveries WHERE endpoint_id = ? AND event_id = ?`,
					endpoint.id,
					input.eventId,
				);
				if (exists) continue;
				if (endpoint.engine === "shard") {
					// Sent by the endpoint's own shard: handed over from the outbox
					// after this transaction, and kept here until the shard has it.
					this.sql.exec(
						`INSERT INTO webhook_shard_outbox (endpoint_id, event_id, event_type, mailbox, payload, created_at, next_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?)`,
						endpoint.id,
						input.eventId,
						input.type,
						address,
						input.payload,
						input.now,
						input.now,
					);
					forwarded += 1;
					continue;
				}
				this.sql.exec(
					`INSERT INTO webhook_deliveries
						(id, endpoint_id, event_id, event_type, mailbox, payload, status, attempts,
						 next_attempt_at, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
					newId(this.deliveryPrefix),
					endpoint.id,
					input.eventId,
					input.type,
					address,
					input.payload,
					input.now,
					input.now,
					input.now,
				);
				created += 1;
			}
			return { legacy: created, forwarded };
		});
	}

	/** A test delivery for one endpoint, regardless of its event list. */
	createTestDelivery(endpointId: string, input: EnqueueInput): string | null {
		if (!this.getEndpoint(endpointId)) return null;
		const id = newId(this.deliveryPrefix);
		this.sql.exec(
			`INSERT INTO webhook_deliveries
				(id, endpoint_id, event_id, event_type, mailbox, payload, status, attempts,
				 next_attempt_at, is_test, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, 1, ?, ?)`,
			id,
			endpointId,
			input.eventId,
			input.type,
			input.mailbox.toLowerCase(),
			input.payload,
			input.now,
			input.now,
		);
		return id;
	}

	/**
	 * Take up to `limit` due deliveries and lease them, so a concurrent run (an
	 * alarm overlapping a manual retry) cannot send the same one twice.
	 */
	claimDue(now: number, limit: number): DueDelivery[] {
		return this.transaction(() => {
			const rows = this.sql
				.exec(
					`SELECT d.id, d.endpoint_id, d.event_type, d.payload, d.attempts, e.url, e.secret
					   FROM webhook_deliveries d
					   JOIN webhook_endpoints e ON e.id = d.endpoint_id
					  WHERE d.status IN ('pending', 'retrying')
					    AND d.next_attempt_at IS NOT NULL AND d.next_attempt_at <= ?
					    AND (d.lease_until IS NULL OR d.lease_until <= ?)
					    AND e.enabled = 1 AND e.paused_at IS NULL
					  ORDER BY d.next_attempt_at ASC
					  LIMIT ?`,
					now,
					now,
					limit,
				)
				.toArray();
			for (const row of rows) {
				this.sql.exec(`UPDATE webhook_deliveries SET lease_until = ? WHERE id = ?`, now + CLAIM_LEASE_MS, row.id);
			}
			return rows.map((row) => ({
				id: String(row.id),
				endpointId: String(row.endpoint_id),
				url: String(row.url),
				secret: String(row.secret),
				eventType: row.event_type as WebhookEventType,
				payload: String(row.payload),
				attempt: Number(row.attempts) + 1,
			}));
		});
	}

	/** Claim one delivery for an immediate send (test, manual retry). */
	claimOne(deliveryId: string, now: number): DueDelivery | null {
		return this.transaction(() => {
			const row = this.one(
				`SELECT d.id, d.endpoint_id, d.event_type, d.payload, d.attempts, d.lease_until,
				        e.url, e.secret
				   FROM webhook_deliveries d
				   JOIN webhook_endpoints e ON e.id = d.endpoint_id
				  WHERE d.id = ?`,
				deliveryId,
			);
			if (!row) return null;
			// Being sent right now by another run, whatever its status says.
			if (row.lease_until != null && Number(row.lease_until) > now) return null;
			this.sql.exec(`UPDATE webhook_deliveries SET lease_until = ? WHERE id = ?`, now + CLAIM_LEASE_MS, deliveryId);
			return {
				id: String(row.id),
				endpointId: String(row.endpoint_id),
				url: String(row.url),
				secret: String(row.secret),
				eventType: row.event_type as WebhookEventType,
				payload: String(row.payload),
				attempt: Number(row.attempts) + 1,
			};
		});
	}

	/** Give claimed deliveries back without counting an attempt, due again at `until`. */
	deferDeliveries(ids: string[], until: number): void {
		if (ids.length === 0) return;
		this.sql.exec(
			`UPDATE webhook_deliveries SET lease_until = NULL, next_attempt_at = ?
			  WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'retrying')`,
			until,
			JSON.stringify(ids),
		);
	}

	/**
	 * Fail deliveries a paused endpoint has held for too long. Returns how many.
	 * Counted from the pause or from when the delivery was queued, whichever is
	 * later, so one already queued when the pause came is held as long as a new one.
	 */
	failHeldDeliveries(now: number): number {
		return this.transaction(() => {
			const failed = this.sql
				.exec(
					`UPDATE webhook_deliveries
					    SET status = 'failed', next_attempt_at = NULL, lease_until = NULL, updated_at = ?,
					        last_error = COALESCE(last_error, 'Held too long while the webhook was paused')
					  WHERE status IN ('pending', 'retrying')
					    AND endpoint_id IN (SELECT id FROM webhook_endpoints WHERE paused_at IS NOT NULL)
					    AND MAX(created_at, (SELECT e.paused_at FROM webhook_endpoints e
					                          WHERE e.id = webhook_deliveries.endpoint_id)) < ?
					 RETURNING id, endpoint_id`,
					now,
					now - WEBHOOK_HELD_MAX_MS,
				)
				.toArray();
			// A paused endpoint never reaches recordAttempt, which is where the
			// log is normally trimmed, so trim it here.
			for (const endpointId of new Set(failed.map((r) => String(r.endpoint_id)))) this.prune(endpointId);
			return failed.length;
		});
	}

	/**
	 * File the outcome of one attempt and decide what happens next.
	 *
	 * - 2xx: delivered.
	 * - 410 Gone: failed, and the endpoint is switched off at once (not for a test).
	 * - `webhook-delivery: abort-message`: failed, not retried; the receiver is alive.
	 * - 429 and 503 with `Retry-After`: retried when the receiver asked.
	 * - anything else, timeouts included: retried on the schedule with ±20% jitter.
	 *
	 * Also keeps the endpoint's failure streak, switches it off when the streak
	 * says it is dead, and says when the owner should be told.
	 */
	recordAttempt(
		deliveryId: string,
		outcome: AttemptOutcome,
		now: number,
	): { delivery: WebhookDelivery; endpointDisabled: boolean; notice: WebhookNotice | null } | null {
		return this.transaction(() => {
			const row = this.one(`SELECT * FROM webhook_deliveries WHERE id = ?`, deliveryId);
			if (!row) return null;
			const attempts = Number(row.attempts) + 1;
			const code = outcome.statusCode;
			const ok = outcome.error === null && code !== null && code >= 200 && code < 300;
			const gone = !ok && code === 410;
			const aborted = !ok && !gone && outcome.abort === true;
			let error = ok ? null : (outcome.error ?? `HTTP ${code}`);
			if (aborted) error = `${error} (the receiver asked not to retry)`;
			if (error !== null) error = error.slice(0, MAX_ERROR_LENGTH);
			const isTest = Number(row.is_test) === 1;
			const endpointEnabled =
				Number(this.one(`SELECT enabled FROM webhook_endpoints WHERE id = ?`, row.endpoint_id)?.enabled) === 1;

			let status: DeliveryStatus;
			let nextAttemptAt: number | null = null;
			if (ok) {
				status = "delivered";
			} else if (isTest || !endpointEnabled || gone || aborted) {
				// A test is a question asked now; retrying it later answers nobody.
				// A manual retry on a disabled endpoint gets one try: the scheduler
				// skips disabled endpoints, so "retrying" would never resolve.
				status = "failed";
			} else {
				const delay = webhookRetryDelayMs(attempts);
				if (delay === null) {
					status = "failed";
				} else {
					status = "retrying";
					const asked =
						(code === 429 || code === 503) && outcome.retryAfterMs != null && outcome.retryAfterMs > 0
							? Math.min(outcome.retryAfterMs, WEBHOOK_RETRY_AFTER_MAX_MS)
							: null;
					nextAttemptAt = now + (asked ?? jitterDelayMs(delay, this.random));
				}
			}

			this.sql.exec(
				`UPDATE webhook_deliveries
				    SET status = ?, attempts = ?, next_attempt_at = ?, last_status_code = ?,
				        last_error = ?, last_duration_ms = ?, updated_at = ?, lease_until = NULL
				  WHERE id = ?`,
				status,
				attempts,
				nextAttemptAt,
				outcome.statusCode,
				error,
				Math.round(outcome.durationMs),
				now,
				deliveryId,
			);
			this.sql.exec(
				`INSERT INTO webhook_attempts (delivery_id, attempt, status_code, duration_ms, error, at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				deliveryId,
				attempts,
				outcome.statusCode,
				Math.round(outcome.durationMs),
				error,
				now,
			);

			// A test sends sample data and skips the owner check, so it says
			// nothing about real deliveries: it leaves the streak alone and never
			// sends a notice or switches the endpoint off.
			const health = ok ? "ok" : aborted ? "answered" : gone ? "gone" : "failed";
			const notice = isTest ? null : this.trackEndpointHealth(String(row.endpoint_id), health, now);
			this.prune(String(row.endpoint_id));
			return {
				delivery: rowToDelivery(this.one(`SELECT * FROM webhook_deliveries WHERE id = ?`, deliveryId)),
				endpointDisabled: notice === "disabled",
				notice,
			};
		});
	}

	/**
	 * `answered`: the receiver refused this one event on purpose, so it is up,
	 * and the streak ends without counting a success. `gone`: switch it off now.
	 */
	private trackEndpointHealth(
		endpointId: string,
		health: "ok" | "answered" | "gone" | "failed",
		now: number,
	): WebhookNotice | null {
		if (health === "ok" || health === "answered") {
			this.sql.exec(
				`UPDATE webhook_endpoints
				    SET rev = rev + 1, consecutive_failures = 0, failing_since = NULL, failing_notice_at = NULL,
				        last_success_at = CASE WHEN ? = 1 THEN ? ELSE last_success_at END
				  WHERE id = ?`,
				health === "ok" ? 1 : 0,
				now,
				endpointId,
			);
			return null;
		}
		this.sql.exec(
			`UPDATE webhook_endpoints
			    SET rev = rev + 1, consecutive_failures = consecutive_failures + 1,
			        failing_since = COALESCE(failing_since, ?),
			        last_failure_at = ?
			  WHERE id = ?`,
			now,
			now,
			endpointId,
		);
		const row = this.one(
			`SELECT enabled, consecutive_failures, failing_since, failing_notice_at FROM webhook_endpoints WHERE id = ?`,
			endpointId,
		);
		if (!row || Number(row.enabled) !== 1) return null;
		const failingSince = row.failing_since == null ? null : Number(row.failing_since);
		const reason =
			health === "gone"
				? "Disabled because the endpoint answered 410 Gone."
				: shouldAutoDisable(Number(row.consecutive_failures), failingSince, now)
					? `Disabled automatically after ${row.consecutive_failures} consecutive failed deliveries over at least three days.`
					: null;
		if (reason) {
			this.sql.exec(
				`UPDATE webhook_endpoints SET rev = rev + 1, enabled = 0, disabled_reason = ?, updated_at = ? WHERE id = ?`,
				reason,
				now,
				endpointId,
			);
			this.abandonQueued(endpointId, reason, now);
			return "disabled";
		}
		// Told once per streak, once it has lasted an hour.
		if (failingSince !== null && row.failing_notice_at == null && now - failingSince >= WEBHOOK_FAILING_NOTICE_AFTER_MS) {
			this.sql.exec(`UPDATE webhook_endpoints SET rev = rev + 1, failing_notice_at = ? WHERE id = ?`, now, endpointId);
			return "failing";
		}
		return null;
	}

	/**
	 * The "failing" notice sent at `noticeAt` reached nobody: forget it, so the
	 * next failed attempt sends it again. A mark set later, by a new streak, is
	 * left alone.
	 */
	clearFailingNotice(endpointId: string, noticeAt: number): void {
		this.sql.exec(
			`UPDATE webhook_endpoints SET rev = rev + 1, failing_notice_at = NULL WHERE id = ? AND failing_notice_at = ?`,
			endpointId,
			noticeAt,
		);
	}

	/** Fail everything still queued for an endpoint that has been switched off. */
	private abandonQueued(endpointId: string, reason: string, now: number): void {
		this.sql.exec(
			`UPDATE webhook_deliveries
			    SET status = 'failed', next_attempt_at = NULL,
			        last_error = COALESCE(last_error, ?), updated_at = ?
			  WHERE endpoint_id = ? AND status IN ('pending', 'retrying')`,
			reason,
			now,
			endpointId,
		);
	}

	/** Keep the newest {@link DELIVERIES_KEPT_PER_ENDPOINT} finished deliveries. */
	private prune(endpointId: string): void {
		const stale = this.sql
			.exec(
				`SELECT id FROM webhook_deliveries
				  WHERE endpoint_id = ? AND status IN ('delivered', 'failed')
				  ORDER BY created_at DESC, id DESC
				  LIMIT -1 OFFSET ?`,
				endpointId,
				DELIVERIES_KEPT_PER_ENDPOINT,
			)
			.toArray()
			.map((r) => String(r.id));
		for (const id of stale) {
			this.sql.exec(`DELETE FROM webhook_attempts WHERE delivery_id = ?`, id);
			this.sql.exec(`DELETE FROM webhook_deliveries WHERE id = ?`, id);
		}
	}

	getDelivery(id: string): WebhookDelivery | null {
		const row = this.one(`SELECT * FROM webhook_deliveries WHERE id = ?`, id);
		if (!row) return null;
		return { ...rowToDelivery(row), attemptLog: this.attemptsFor([id]).get(id) ?? [] };
	}

	listDeliveries(endpointId: string, limit = 50): WebhookDelivery[] {
		const capped = Math.max(1, Math.min(limit, DELIVERIES_KEPT_PER_ENDPOINT));
		const deliveries = this.sql
			.exec(
				`SELECT * FROM webhook_deliveries WHERE endpoint_id = ?
				  ORDER BY created_at DESC, id DESC LIMIT ?`,
				endpointId,
				capped,
			)
			.toArray()
			.map(rowToDelivery);
		const log = this.attemptsFor(deliveries.map((d) => d.id));
		return deliveries.map((d) => ({ ...d, attemptLog: log.get(d.id) ?? [] }));
	}

	private attemptsFor(ids: string[]): Map<string, WebhookAttempt[]> {
		const out = new Map<string, WebhookAttempt[]>();
		if (ids.length === 0) return out;
		const placeholders = ids.map(() => "?").join(",");
		const rows = this.sql
			.exec(
				`SELECT delivery_id, attempt, status_code, duration_ms, error, at
				   FROM webhook_attempts WHERE delivery_id IN (${placeholders})
				  ORDER BY id ASC`,
				...ids,
			)
			.toArray();
		for (const row of rows) {
			const list = out.get(String(row.delivery_id)) ?? [];
			list.push({
				attempt: Number(row.attempt),
				statusCode: row.status_code == null ? null : Number(row.status_code),
				durationMs: Number(row.duration_ms),
				error: row.error ?? null,
				at: Number(row.at),
			});
			out.set(String(row.delivery_id), list);
		}
		return out;
	}

	// ── Delivery shards: the registry's side (./webhook-shard.ts) ──

	/** The endpoint's whole row, secret included, for its shard. Never leaves the Durable Objects. */
	exportEndpointRow(id: string): Record<string, unknown> | null {
		const row = this.one(`SELECT * FROM webhook_endpoints WHERE id = ?`, id);
		return row ? { ...row } : null;
	}

	/**
	 * A shard's report of what its sends did to the endpoint (failure streak,
	 * switched off, paused). Taken whole when the row has not changed since the
	 * shard read it (`rev`). Otherwise only a switch-off or pause it made is
	 * taken, and only if nobody changed the endpoint's settings after it made
	 * it (`updated_at`): a person's later change, such as turning it back on or
	 * adopting it, wins, and the shard reads it before its next send.
	 */
	applyShardStatus(id: string, rev: number, status: ShardStatus): ShardStatusResult {
		return this.transaction(() => {
			const updated = this.sql
				.exec(
					`UPDATE webhook_endpoints
					    SET enabled = ?, disabled_reason = ?, paused_at = ?, paused_reason = ?,
					        consecutive_failures = ?, failing_since = ?, last_success_at = ?, last_failure_at = ?,
					        failing_notice_at = ?, shard_pending = ?
					  WHERE id = ? AND rev = ? RETURNING id`,
					status.enabled ? 1 : 0,
					status.disabledReason,
					status.pausedAt,
					status.pausedReason,
					status.consecutiveFailures,
					status.failingSince,
					status.lastSuccessAt,
					status.lastFailureAt,
					status.failingNoticeAt,
					status.pending,
					id,
					rev,
				)
				.toArray();
			if (updated.length > 0) {
				if (!status.enabled) this.dropForDisabled(id, status.disabledReason ?? "Endpoint disabled", status.updatedAt);
				return { applied: true, disabled: !status.enabled, paused: status.pausedAt !== null };
			}
			// The count of waiting deliveries is the shard's alone: keep it current either way.
			this.sql.exec(`UPDATE webhook_endpoints SET shard_pending = ? WHERE id = ?`, status.pending, id);
			// The row moved on (a leftover legacy attempt, a rename). A switch-off or
			// pause the shard made still stands, unless a person changed the endpoint
			// since: they may have just turned it back on or adopted it.
			const row = this.one(`SELECT enabled, paused_at, updated_at FROM webhook_endpoints WHERE id = ?`, id);
			if (!row || Number(row.updated_at) > status.updatedAt) return { applied: false, disabled: false, paused: false };
			let disabled = false;
			let paused = false;
			if (!status.enabled && Number(row.enabled) === 1) {
				this.sql.exec(
					`UPDATE webhook_endpoints SET rev = rev + 1, enabled = 0, disabled_reason = ?, updated_at = ? WHERE id = ?`,
					status.disabledReason,
					status.updatedAt,
					id,
				);
				this.dropForDisabled(id, status.disabledReason ?? "Endpoint disabled", status.updatedAt);
				disabled = true;
			}
			if (status.pausedAt !== null && row.paused_at == null) {
				this.sql.exec(
					`UPDATE webhook_endpoints SET rev = rev + 1, paused_at = ?, paused_reason = ?, updated_at = ? WHERE id = ?`,
					status.pausedAt,
					status.pausedReason,
					status.updatedAt,
					id,
				);
				paused = true;
			}
			return { applied: false, disabled, paused };
		});
	}

	/** Switched off: this object's queue for it is failed, and nothing waits to be handed over. */
	private dropForDisabled(id: string, reason: string, now: number): void {
		this.abandonQueued(id, reason, now);
		this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE endpoint_id = ?`, id);
	}

	/** A shard's count of waiting deliveries, when it cannot report the rest (licence locked). */
	noteShardPending(id: string, pending: number): void {
		this.sql.exec(`UPDATE webhook_endpoints SET shard_pending = ? WHERE id = ?`, pending, id);
	}

	/** Switch an endpoint's engine. Not a change to its settings, so `rev` stays. */
	setEngine(id: string, engine: WebhookEngine, opts: { holdUntil?: number | null; note?: string | null } = {}): void {
		this.sql.exec(
			`UPDATE webhook_endpoints
			    SET engine = ?, shard_used = CASE WHEN ? = 'shard' THEN 1 ELSE shard_used END,
			        engine_hold_until = ?, engine_note = ?
			  WHERE id = ?`,
			engine,
			engine,
			opts.holdUntil ?? null,
			opts.note ?? null,
			id,
		);
	}

	/** The next endpoint to move to a shard: oldest first, not held back after a fall back. */
	nextEndpointToShard(now: number): string | null {
		const row = this.one(
			`SELECT id FROM webhook_endpoints
			  WHERE engine = 'legacy' AND (engine_hold_until IS NULL OR engine_hold_until <= ?)
			  ORDER BY created_at ASC LIMIT 1`,
			now,
		);
		return row ? String(row.id) : null;
	}

	/** When a held-back endpoint may be tried again, or null. */
	nextEngineHoldAt(): number | null {
		const row = this.one(`SELECT MIN(engine_hold_until) AS at FROM webhook_endpoints WHERE engine = 'legacy' AND engine_hold_until IS NOT NULL`);
		return row?.at == null ? null : Number(row.at);
	}

	engineSummary(): { legacy: number; shard: number; shardPending: number; legacyPending: number; handingOver: number } {
		const e = this.one(
			`SELECT SUM(CASE WHEN engine = 'shard' THEN 0 ELSE 1 END) AS legacy,
			        SUM(CASE WHEN engine = 'shard' THEN 1 ELSE 0 END) AS shard,
			        SUM(CASE WHEN shard_used = 1 THEN shard_pending ELSE 0 END) AS sp
			   FROM webhook_endpoints`,
		);
		const lp = this.one(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending', 'retrying')`);
		const ob = this.one(`SELECT COUNT(*) AS n FROM webhook_shard_outbox`);
		return {
			legacy: Number(e?.legacy ?? 0),
			shard: Number(e?.shard ?? 0),
			shardPending: Number(e?.sp ?? 0),
			legacyPending: Number(lp?.n ?? 0),
			handingOver: Number(ob?.n ?? 0),
		};
	}

	/** Endpoints whose shard has been used: it may hold deliveries or a log. */
	shardEndpointIds(): string[] {
		return this.sql
			.exec(`SELECT id FROM webhook_endpoints WHERE shard_used = 1 ORDER BY created_at ASC`)
			.toArray()
			.map((r) => String(r.id));
	}

	/** Deliveries waiting (pending or retrying), whatever the endpoint's state: a shard's backstop. */
	pendingCount(): number {
		return Number(this.one(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending', 'retrying')`)?.n ?? 0);
	}

	/** Whether the endpoint ever used a shard (its log and queue may live there). */
	shardUsed(id: string): boolean {
		return Number(this.one(`SELECT shard_used FROM webhook_endpoints WHERE id = ?`, id)?.shard_used ?? 0) === 1;
	}

	/** Outbox rows due now, grouped by endpoint: at most `maxEndpoints`, `perEndpoint` each. */
	outboxDue(now: number, maxEndpoints: number, perEndpoint: number, leaseMs: number): Map<string, OutboxRow[]> {
		return this.transaction(() => this.claimOutbox(now, maxEndpoints, perEndpoint, leaseMs));
	}

	private claimOutbox(now: number, maxEndpoints: number, perEndpoint: number, leaseMs: number): Map<string, OutboxRow[]> {
		const free = `(lease_until IS NULL OR lease_until <= ?)`;
		const endpoints = this.sql
			.exec(
				`SELECT endpoint_id, MIN(next_at) AS at FROM webhook_shard_outbox
				  WHERE next_at <= ? AND ${free}
				  GROUP BY endpoint_id ORDER BY at ASC LIMIT ?`,
				now,
				now,
				maxEndpoints,
			)
			.toArray()
			.map((r) => String(r.endpoint_id));
		const out = new Map<string, OutboxRow[]>();
		for (const endpointId of endpoints) {
			const rows = this.sql
				.exec(
					`UPDATE webhook_shard_outbox SET lease_until = ?
					  WHERE id IN (SELECT id FROM webhook_shard_outbox
					                WHERE endpoint_id = ? AND next_at <= ? AND ${free} ORDER BY id ASC LIMIT ?)
					 RETURNING *`,
					now + leaseMs,
					endpointId,
					now,
					now,
					perEndpoint,
				)
				.toArray()
				.sort((a, b) => Number(a.id) - Number(b.id))
				.map((r) => ({
					id: Number(r.id),
					endpointId: String(r.endpoint_id),
					eventId: String(r.event_id),
					type: String(r.event_type) as WebhookEventType,
					mailbox: String(r.mailbox),
					payload: String(r.payload),
					createdAt: Number(r.created_at),
					attempts: Number(r.attempts),
					offered: Number(r.offered) === 1,
				}));
			if (rows.length > 0) out.set(endpointId, rows);
		}
		return out;
	}

	/** About to be sent to the shard: from now on it may hold them. */
	outboxMarkOffered(ids: number[]): void {
		if (ids.length === 0) return;
		this.sql.exec(`UPDATE webhook_shard_outbox SET offered = 1 WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
	}

	/** The shard has these: drop them. */
	outboxAck(ids: number[]): void {
		if (ids.length === 0) return;
		this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
	}

	/** The hand-over failed: try these again at `until`. */
	outboxDefer(ids: number[], until: number): void {
		if (ids.length === 0) return;
		this.sql.exec(
			`UPDATE webhook_shard_outbox SET attempts = attempts + 1, next_at = ?, lease_until = NULL WHERE id IN (SELECT value FROM json_each(?))`,
			until,
			JSON.stringify(ids),
		);
	}

	/**
	 * Queue an endpoint's waiting hand-overs here instead, as ordinary
	 * deliveries. With `ids`, exactly those (the caller holds their lease: a
	 * shard that cannot be reached). Without, only rows never offered to a
	 * shard and not leased (a switch back to legacy). Returns how many were queued.
	 */
	outboxToLegacy(endpointId: string, now: number, ids?: number[]): number {
		return this.transaction(() => {
			// Rows another hand-over holds are left to it: it decides when it returns.
			const rows = (
				ids
					? this.sql.exec(
							`SELECT * FROM webhook_shard_outbox WHERE endpoint_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY id ASC`,
							endpointId,
							JSON.stringify(ids),
						)
					: // Only rows never offered to a shard: an offer that failed may still
						// have reached it (its answer lost), and the shard sends what it has,
						// so those keep going to the shard until the fall back takes them.
						this.sql.exec(
							`SELECT * FROM webhook_shard_outbox
							  WHERE endpoint_id = ? AND offered = 0 AND (lease_until IS NULL OR lease_until <= ?) ORDER BY id ASC`,
							endpointId,
							now,
						)
			).toArray();
			let queued = 0;
			for (const r of rows) {
				const inserted = this.sql
					.exec(
						`INSERT INTO webhook_deliveries
							(id, endpoint_id, event_id, event_type, mailbox, payload, status, attempts,
							 next_attempt_at, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
						 ON CONFLICT(endpoint_id, event_id) DO NOTHING RETURNING id`,
						newId(this.deliveryPrefix),
						endpointId,
						r.event_id,
						r.event_type,
						r.mailbox,
						r.payload,
						now,
						Number(r.created_at),
						now,
					)
					.toArray();
				queued += inserted.length;
			}
			this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(rows.map((r) => Number(r.id))));
			return queued;
		});
	}

	/** Switched off: events not yet handed over are dropped, as queued ones are failed. */
	outboxDiscard(endpointId: string): void {
		this.sql.exec(`DELETE FROM webhook_shard_outbox WHERE endpoint_id = ?`, endpointId);
	}

	/** How many hand-overs wait for this endpoint, offered to its shard before or not. */
	outboxCounts(endpointId: string): { offered: number; fresh: number } {
		const row = this.one(
			`SELECT SUM(CASE WHEN offered = 1 THEN 1 ELSE 0 END) AS offered, SUM(CASE WHEN offered = 0 THEN 1 ELSE 0 END) AS fresh
			   FROM webhook_shard_outbox WHERE endpoint_id = ?`,
			endpointId,
		);
		return { offered: Number(row?.offered ?? 0), fresh: Number(row?.fresh ?? 0) };
	}

	/** When the oldest hand-over for this endpoint was queued, or null. */
	outboxOldest(endpointId: string): number | null {
		const row = this.one(`SELECT MIN(created_at) AS at FROM webhook_shard_outbox WHERE endpoint_id = ?`, endpointId);
		return row?.at == null ? null : Number(row.at);
	}

	outboxNextAt(): number | null {
		const row = this.one(`SELECT MIN(MAX(next_at, COALESCE(lease_until, 0))) AS at FROM webhook_shard_outbox`);
		return row?.at == null ? null : Number(row.at);
	}

	/** Something a shard must still do (purge itself, forget a mailbox), retried until it answers. */
	addShardCleanup(endpointId: string, action: ShardCleanupAction, arg: string | null, now: number): void {
		this.sql.exec(
			`INSERT INTO webhook_shard_cleanup (endpoint_id, action, arg, next_at) VALUES (?, ?, ?, ?)`,
			endpointId,
			action,
			arg,
			now,
		);
	}

	shardCleanupDue(now: number, limit: number): { id: number; endpointId: string; action: ShardCleanupAction; arg: string | null; attempts: number }[] {
		return this.sql
			.exec(`SELECT * FROM webhook_shard_cleanup WHERE next_at <= ? ORDER BY next_at ASC LIMIT ?`, now, limit)
			.toArray()
			.map((r) => ({
				id: Number(r.id),
				endpointId: String(r.endpoint_id),
				action: (r.action === "forget" || r.action === "kick" ? r.action : "purge") as ShardCleanupAction,
				arg: r.arg == null ? null : String(r.arg),
				attempts: Number(r.attempts),
			}));
	}

	shardCleanupDone(id: number): void {
		this.sql.exec(`DELETE FROM webhook_shard_cleanup WHERE id = ?`, id);
	}

	shardCleanupDefer(id: number, until: number): void {
		this.sql.exec(`UPDATE webhook_shard_cleanup SET attempts = attempts + 1, next_at = ? WHERE id = ?`, until, id);
	}

	shardCleanupNextAt(): number | null {
		const row = this.one(`SELECT MIN(next_at) AS at FROM webhook_shard_cleanup`);
		return row?.at == null ? null : Number(row.at);
	}

	// ── Delivery shards: the shard's side ──────────────────────────

	/**
	 * Take the registry's row as this shard's copy, read before every pass. A
	 * switch-off or pause made since the last copy applies here as it would in
	 * the registry: queued deliveries are failed, or claims given back.
	 */
	upsertEndpointRow(row: Record<string, unknown>): void {
		const id = String(row.id);
		this.transaction(() => {
			const before = this.one(`SELECT enabled, paused_at FROM webhook_endpoints WHERE id = ?`, id);
			const columns = new Set(
				this.sql.exec(`SELECT name FROM pragma_table_info('webhook_endpoints')`).toArray().map((r) => String(r.name)),
			);
			const keys = Object.keys(row).filter((k) => columns.has(k));
			this.sql.exec(
				`INSERT OR REPLACE INTO webhook_endpoints (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
				...keys.map((k) => row[k] as never),
			);
			const now = Date.now();
			// Switched off: nothing queued here goes out, also what arrived since
			// this copy last saw it switched off (it must not wait for a re-enable).
			if (Number(row.enabled) !== 1) {
				this.abandonQueued(id, row.disabled_reason == null ? "Endpoint disabled" : String(row.disabled_reason), now);
			}
			if (before && before.paused_at == null && row.paused_at != null) {
				this.sql.exec(
					`UPDATE webhook_deliveries SET lease_until = NULL WHERE endpoint_id = ? AND status IN ('pending', 'retrying')`,
					id,
				);
			}
		});
	}

	/**
	 * Events the registry handed over: queued as deliveries. One per event
	 * (the unique index), so a repeated hand-over is harmless.
	 */
	insertForwarded(endpointId: string, items: ForwardedEvent[], now: number): number {
		return this.transaction(() => {
			// No check of this shard's copy of the endpoint here: the registry, which
			// owns it, queued these for an enabled endpoint, and the next pass reads
			// it again before anything is sent.
			this.sql.exec(
				`DELETE FROM webhook_event_dedup WHERE rowid IN
					(SELECT rowid FROM webhook_event_dedup WHERE expires_at < ? LIMIT 200)`,
				now,
			);
			let queued = 0;
			for (const item of items) {
				// Remembered 14 days, as in the registry: a repeated hand-over after
				// the delivery row was pruned from the log is still not sent again.
				const fresh = this.sql
					.exec(
						`INSERT INTO webhook_event_dedup (endpoint_id, event_id, expires_at) VALUES (?, ?, ?)
						 ON CONFLICT(endpoint_id, event_id) DO NOTHING RETURNING endpoint_id`,
						endpointId,
						item.eventId,
						now + WEBHOOK_EVENT_DEDUP_MS,
					)
					.toArray();
				if (fresh.length === 0) continue;
				queued += this.sql
					.exec(
						`INSERT INTO webhook_deliveries
							(id, endpoint_id, event_id, event_type, mailbox, payload, status, attempts,
							 next_attempt_at, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
						 ON CONFLICT(endpoint_id, event_id) DO NOTHING RETURNING id`,
						newId(this.deliveryPrefix),
						endpointId,
						item.eventId,
						item.type,
						item.mailbox.toLowerCase(),
						item.payload,
						now,
						item.createdAt,
						now,
					)
					.toArray().length;
			}
			return queued;
		});
	}

	/** What the shard's sends did to the endpoint, for the registry. */
	shardStatus(id: string): ShardStatus | null {
		const row = this.one(`SELECT * FROM webhook_endpoints WHERE id = ?`, id);
		if (!row) return null;
		const pending = this.one(
			`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ? AND status IN ('pending', 'retrying')`,
			id,
		);
		const num = (v: unknown) => (v == null ? null : Number(v));
		return {
			enabled: Number(row.enabled) === 1,
			disabledReason: row.disabled_reason ?? null,
			pausedAt: num(row.paused_at),
			pausedReason: row.paused_reason ?? null,
			consecutiveFailures: Number(row.consecutive_failures ?? 0),
			failingSince: num(row.failing_since),
			lastSuccessAt: num(row.last_success_at),
			lastFailureAt: num(row.last_failure_at),
			failingNoticeAt: num(row.failing_notice_at),
			pending: Number(pending?.n ?? 0),
			updatedAt: Number(row.updated_at),
		};
	}

	/** A deleted mailbox's queued and logged deliveries (the rest of `forgetMailbox`). */
	forgetMailboxDeliveries(mailbox: string): void {
		const address = mailbox.toLowerCase();
		this.sql.exec(
			`DELETE FROM webhook_attempts WHERE delivery_id IN (SELECT id FROM webhook_deliveries WHERE mailbox = ?)`,
			address,
		);
		this.sql.exec(`DELETE FROM webhook_deliveries WHERE mailbox = ?`, address);
	}

	/** When the alarm should next fire, or null when nothing is queued. */
	nextWakeAt(): number | null {
		const row = this.one(
			// A leased delivery is due again when its lease runs out, which is what
			// rescues one abandoned by an evicted object.
			`SELECT MIN(MAX(d.next_attempt_at, COALESCE(d.lease_until, 0))) AS at
			   FROM webhook_deliveries d
			   JOIN webhook_endpoints e ON e.id = d.endpoint_id
			  WHERE d.status IN ('pending', 'retrying') AND d.next_attempt_at IS NOT NULL
			    AND e.enabled = 1 AND e.paused_at IS NULL`,
		);
		return row?.at == null ? null : Number(row.at);
	}
}

export { WEBHOOK_MAX_ATTEMPTS };
