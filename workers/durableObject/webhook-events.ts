/**
 * Turn this mailbox's delivery ledger into webhook events.
 *
 * Outbound events have many writers: the send routes, the undo-window send
 * that runs in this object's alarm, the agent tools, sequences, inbound DSNs,
 * the GraphQL reconciler and the tracking endpoint. They all end up as rows in
 * `delivery_events`. Reading that table from a cursor catches every one of them
 * without touching each call site, and keeps catching them when a new writer
 * is added.
 *
 * The cursor only advances after the webhook object accepted the batch, so a
 * failed hand-off is retried by the next flush. Event ids are derived from the
 * ledger row, and the webhook store ignores an event it already queued, so a
 * replay never double-sends.
 */

import {
	INBOUND_EVENT_ID_RE,
	inboundEventType,
	buildEmailSummary,
	buildWebhookPayload,
	isInboundVia,
	webhookTypeForLedgerEvent,
	type EmailSummaryRow,
	type InboundVia,
	type WebhookEmailSummary,
	type WebhookEventType,
} from "../../shared/webhooks";
import type { EnqueueInput } from "../lib/webhooks-store";

export const CURSOR_KEY = "webhooks:ledger-cursor";
/** The realtime stream reads the same ledger from its own cursor. */
export const STREAM_CURSOR_KEY = "events:ledger-cursor";
const FLUSH_BATCH = 100;

/** The slice of the webhook DO stub this needs. */
export interface WebhookSink {
	wantedTypes(mailbox: string): Promise<WebhookEventType[]>;
	enqueue(events: EnqueueInput[]): Promise<{ queued: number }>;
}

/** The slice of the realtime stream (EventsDO) stub the outbox needs. */
export interface StreamSink {
	publish(events: EnqueueInput[]): Promise<{ published: number }>;
}

/** Summary of one stored message, or null when it no longer exists. */
export function emailSummaryFor(ctx: DurableObjectState, emailId: string): WebhookEmailSummary | null {
	const row = ctx.storage.sql
		.exec(
			// `body` only matters when `snippet` is still NULL (a legacy row the
			// lazy backfill has not reached); see `webhookSnippet`.
			`SELECT id, thread_id, sender, sender_name, recipient, cc, subject, snippet,
			        CASE WHEN snippet IS NULL THEN body END AS body, folder_id
			   FROM emails WHERE id = ?1 LIMIT 1`,
			emailId,
		)
		.toArray()[0] as unknown as EmailSummaryRow | undefined;
	if (!row) return null;
	const labels = ctx.storage.sql
		.exec(
			`SELECT l.name FROM email_labels el JOIN labels l ON l.id = el.label_id
			  WHERE el.email_id = ?1 ORDER BY l.sort_order ASC, l.name ASC`,
			emailId,
		)
		.toArray()
		.map((r) => String((r as { name: string }).name));
	const attachments = Number(
		(ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM attachments WHERE email_id = ?1`, emailId).toArray()[0] as
			| { n: number }
			| undefined)?.n ?? 0,
	);
	return buildEmailSummary(row, labels, attachments);
}

interface LedgerRow {
	id: number;
	email_id: string;
	event_type: string;
	source: string;
	recipient: string | null;
	error_cause: string | null;
	error_detail: string | null;
	metadata: string | null;
	occurred_at: string;
}

function metadataUrl(metadata: string | null): string | null {
	if (!metadata) return null;
	try {
		const parsed = JSON.parse(metadata) as { url?: unknown };
		return typeof parsed.url === "string" ? parsed.url : null;
	} catch {
		return null;
	}
}

function isoOrNow(value: string): string {
	const ms = Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

async function readCursor(ctx: DurableObjectState, key: string): Promise<number> {
	const stored = await ctx.storage.get<number>(key);
	if (typeof stored === "number") return stored;
	// First flush on this mailbox: start from now-ish, not from the dawn of the
	// ledger, so turning webhooks on does not replay months of history. The
	// five-minute grace keeps the event that triggered this flush.
	const row = ctx.storage.sql
		.exec(
			`SELECT COALESCE(MAX(id), 0) AS id FROM delivery_events
			  WHERE created_at < datetime('now', '-5 minutes')`,
		)
		.toArray()[0] as { id: number } | undefined;
	const start = Number(row?.id ?? 0);
	await ctx.storage.put(key, start);
	return start;
}

// ── Inbound outbox ──────────────────────────────────────────────────
//
// `message.received` is recorded in `webhook_outbox` (migration 51) inside the
// same transaction as the email row, so a stored message always has its event.
// The rows are forwarded from here and deleted once every sink accepted them.

/** Rows forwarded per pass. */
const OUTBOX_BATCH = 50;

/**
 * The flush retries after these waits when a hand-off fails, then every 15
 * minutes until it succeeds. A failed flush used to wait for the next write to
 * the mailbox, which can be days for a quiet one.
 */
export const OUTBOX_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** Failed flushes in a row, so the next retry knows how long to wait. */
export const OUTBOX_RETRY_KEY = "webhooks:flush-failures";

/**
 * After a message is stored, the alarm forwards its event this long later if
 * the inbound handler did not (it died before asking). The handler normally
 * asks within milliseconds, once rule labels are applied.
 */
export const OUTBOX_BACKSTOP_MS = 60_000;

/**
 * A flush the handler did not ask for leaves rows younger than this alone, so
 * an unrelated alarm cannot send an event before its rule labels are applied.
 */
export const OUTBOX_GRACE_MS = 30_000;

/** While the licence is locked, rows wait and are looked at again this often. */
export const OUTBOX_LOCKED_RECHECK_MS = 60 * 60_000;

/** What the inbound handler knows about how a message reached this mailbox. */
export interface InboundContext {
	eventId: string;
	mailbox: string;
	deliveredTo: string;
	via: InboundVia;
}

const ADDRESS_RE = /^[^\s@]+@[^\s@]+$/;

/** The context, normalised, or null when any part is malformed. */
export function validInboundContext(value: unknown): InboundContext | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (typeof v.eventId !== "string" || !INBOUND_EVENT_ID_RE.test(v.eventId)) return null;
	if (!isInboundVia(v.via)) return null;
	const mailbox = typeof v.mailbox === "string" ? v.mailbox.trim().toLowerCase() : "";
	const deliveredTo = typeof v.deliveredTo === "string" ? v.deliveredTo.trim().toLowerCase() : "";
	if (mailbox.length > 320 || deliveredTo.length > 320) return null;
	if (!ADDRESS_RE.test(mailbox) || !ADDRESS_RE.test(deliveredTo)) return null;
	return { eventId: v.eventId, mailbox, deliveredTo, via: v.via };
}

/**
 * Record `message.received` for a stored message. Call inside the email
 * insert's transaction. An event id already present (a redelivery that got
 * past the Message-ID check) is ignored.
 */
export function writeOutboxRow(ctx: DurableObjectState, emailId: string, inbound: InboundContext, now: number): void {
	ctx.storage.sql.exec(
		`INSERT OR IGNORE INTO webhook_outbox (event_id, email_id, mailbox, delivered_to, via, created_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
		inbound.eventId,
		emailId,
		inbound.mailbox,
		inbound.deliveredTo,
		inbound.via,
		now,
	);
}

interface OutboxRow {
	id: number;
	event_id: string;
	email_id: string;
	mailbox: string;
	delivered_to: string;
	via: string;
	created_at: number;
}

/** Rows still waiting to be forwarded. */
export function outboxSize(ctx: DurableObjectState): number {
	const row = ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM webhook_outbox`).toArray()[0] as { n: number } | undefined;
	return Number(row?.n ?? 0);
}

/**
 * The realtime stream keeps one event per id, but subscribers filter by
 * mailbox, so each member copy of a group message is its own stream event.
 * The payload, and so the `id` a subscriber sees, is unchanged.
 */
export function streamEventId(eventId: string, mailbox: string): string {
	return `${eventId}:${mailbox}`;
}

/**
 * Forward outbox rows to the webhook object and the realtime stream, then
 * delete them. Returns how many events were handed over.
 *
 * Rows are deleted once the webhook object accepted them; if it did not, this
 * throws and the rows wait for the next flush. The stream is best effort, as
 * it always was for inbound mail: a failed publish is logged, and a broken
 * stream never holds webhooks back. Both ignore an event id they already
 * hold, so a retry sends nothing twice. A row whose message was deleted
 * before it could be forwarded is dropped.
 */
export async function flushOutbox(
	ctx: DurableObjectState,
	sinks: { hooks: WebhookSink | null; stream: StreamSink | null },
	options: { readyBefore: number; emailIds?: string[]; notBefore?: number; streamNotBefore?: number },
): Promise<number> {
	let handed = 0;
	const forced = JSON.stringify(options.emailIds ?? []);
	// Rows recorded while nothing listened, from before a consumer started
	// (see ../../shared/automation-gate.ts): they are not news to it.
	if (options.notBefore && options.notBefore > 0) {
		ctx.storage.sql.exec(`DELETE FROM webhook_outbox WHERE created_at < ?1`, options.notBefore);
	}
	for (;;) {
		// Rows past the grace period, and the ones the handler asked for now.
		const rows = ctx.storage.sql
			.exec(
				`SELECT id, event_id, email_id, mailbox, delivered_to, via, created_at
				   FROM webhook_outbox
				  WHERE created_at <= ?1 OR email_id IN (SELECT value FROM json_each(?2))
				  ORDER BY id ASC LIMIT ?3`,
				options.readyBefore,
				forced,
				OUTBOX_BATCH,
			)
			.toArray() as unknown as OutboxRow[];
		if (rows.length === 0) return handed;

		const events: EnqueueInput[] = [];
		// Rows the stream may have: a stream that started after a row was
		// recorded (while a webhook already listened) does not get it.
		const streamEvents: EnqueueInput[] = [];
		const streamFloor = options.streamNotBefore ?? 0;
		for (const row of rows) {
			const summary = emailSummaryFor(ctx, row.email_id);
			if (!summary) continue;
			const mailbox = String(row.mailbox).toLowerCase();
			const deliveredTo = String(row.delivered_to).toLowerCase();
			const via = isInboundVia(row.via) ? row.via : "direct";
			const createdAt = Number(row.created_at);
			const type = inboundEventType(row.event_id);
			const payload = buildWebhookPayload({
				id: row.event_id,
				type,
				createdAt: new Date(Number.isFinite(createdAt) ? createdAt : Date.now()).toISOString(),
				mailbox,
				deliveredTo,
				via,
				data: summary,
			});
			const event: EnqueueInput = {
				eventId: row.event_id,
				type,
				mailbox,
				deliveredTo,
				payload: JSON.stringify(payload),
				now: Date.now(),
			};
			events.push(event);
			if (!(streamFloor > 0 && createdAt < streamFloor)) streamEvents.push(event);
		}

		if (events.length > 0) {
			if (sinks.stream && streamEvents.length > 0) {
				try {
					await sinks.stream.publish(streamEvents.map((e) => ({ ...e, eventId: streamEventId(e.eventId, e.mailbox) })));
				} catch (e) {
					console.error("event stream publish failed:", (e as Error).message);
				}
			}
			if (sinks.hooks) await sinks.hooks.enqueue(events);
			handed += events.length;
		}
		ctx.storage.sql.exec(
			`DELETE FROM webhook_outbox WHERE id IN (SELECT value FROM json_each(?1))`,
			JSON.stringify(rows.map((row) => Number(row.id))),
		);
		if (rows.length < OUTBOX_BATCH) return handed;
	}
}

/** When the oldest waiting row becomes ready, or null when there is none. */
export function outboxNextAt(ctx: DurableObjectState): number | null {
	const row = ctx.storage.sql.exec(`SELECT MIN(created_at) AS at FROM webhook_outbox`).toArray()[0] as
		| { at: number | null }
		| undefined;
	return row?.at == null ? null : Number(row.at) + OUTBOX_GRACE_MS;
}

/** Drop every outbox row: used when nothing could ever consume them. */
export function clearOutbox(ctx: DurableObjectState): void {
	ctx.storage.sql.exec(`DELETE FROM webhook_outbox`);
}

/**
 * Rows older than this are dropped unsent. It matches the delivery retry
 * window: an event that could not even be queued for three days (the webhook
 * object down, or the licence locked that long) is not worth sending late.
 */
export const OUTBOX_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** Delete rows past {@link OUTBOX_MAX_AGE_MS}. Returns how many went that were recorded from `since` on. */
export function expireOutbox(ctx: DurableObjectState, now: number, since = 0): number {
	const rows = ctx.storage.sql
		.exec(`DELETE FROM webhook_outbox WHERE created_at < ?1 RETURNING created_at`, now - OUTBOX_MAX_AGE_MS)
		.toArray() as { created_at: number }[];
	return rows.filter((row) => Number(row.created_at) >= since).length;
}

/** A row that something listens for is normally gone within seconds; after this long, say so. */
export const OUTBOX_LATE_MS = 60 * 60_000;

/** Rows recorded from `since` on that have waited longer than {@link OUTBOX_LATE_MS}, and the oldest one's time. */
export function lateOutbox(ctx: DurableObjectState, now: number, since: number): { count: number; oldest: number } | null {
	const row = ctx.storage.sql
		.exec(`SELECT COUNT(*) AS n, MIN(created_at) AS at FROM webhook_outbox WHERE created_at >= ?1 AND created_at < ?2`, since, now - OUTBOX_LATE_MS)
		.toArray()[0] as { n: number; at: number | null } | undefined;
	return row?.at == null ? null : { count: Number(row.n), oldest: Number(row.at) };
}

/** How long to wait before retrying after `failures` failed flushes in a row (1-based). */
export function outboxRetryDelayMs(failures: number): number {
	const i = Math.min(Math.max(Math.floor(failures), 1), OUTBOX_RETRY_MS.length) - 1;
	return OUTBOX_RETRY_MS[i];
}

/**
 * Move a ledger cursor past every row older than `since` (less nothing: the
 * caller passes the consumer's start minus the grace). For a sink that was off
 * and has just come on: the rows written while it was off are history, not
 * news. Runs the scan once per `since` value. A cursor already past the floor
 * is left alone.
 */
export async function raiseLedgerCursorFloor(ctx: DurableObjectState, cursorKey: string, since: number): Promise<void> {
	if (!(since > 0)) return;
	const doneKey = `${cursorKey}:floor`;
	if ((await ctx.storage.get<number>(doneKey)) === since) return;
	const row = ctx.storage.sql
		.exec(
			`SELECT COALESCE(MAX(id), 0) AS id FROM delivery_events WHERE created_at < datetime(?1, 'unixepoch')`,
			Math.floor(since / 1000),
		)
		.toArray()[0] as { id: number } | undefined;
	const floor = Number(row?.id ?? 0);
	const current = await ctx.storage.get<number>(cursorKey);
	// No cursor yet: the first flush starts from now on its own (`readCursor`).
	if (typeof current === "number" && current < floor) await ctx.storage.put(cursorKey, floor);
	await ctx.storage.put(doneKey, since);
}

/**
 * Forward new ledger rows to the webhook object. Returns how many events were
 * handed over. Throws only if the hand-off itself failed, leaving the cursor
 * where it was.
 */
export async function flushLedgerToWebhooks(
	ctx: DurableObjectState,
	mailbox: string | null,
	sink: WebhookSink,
	wanted: (address: string) => Promise<WebhookEventType[]>,
	cursorKey: string = CURSOR_KEY,
): Promise<number> {
	let handed = 0;
	for (;;) {
		const cursor = await readCursor(ctx, cursorKey);
		const rows = ctx.storage.sql
			.exec(
				`SELECT id, email_id, event_type, source, recipient, error_cause, error_detail,
				        metadata, occurred_at
				   FROM delivery_events WHERE id > ?1 ORDER BY id ASC LIMIT ?2`,
				cursor,
				FLUSH_BATCH,
			)
			.toArray() as unknown as LedgerRow[];
		if (rows.length === 0) return handed;

		const lastId = Number(rows[rows.length - 1].id);
		const events: EnqueueInput[] = [];
		const summaries = new Map<string, WebhookEmailSummary | null>();
		const wantedByAddress = new Map<string, Set<WebhookEventType>>();

		for (const row of rows) {
			const type = webhookTypeForLedgerEvent(row.event_type, row.error_cause);
			if (!type) continue;
			if (!summaries.has(row.email_id)) summaries.set(row.email_id, emailSummaryFor(ctx, row.email_id));
			const summary = summaries.get(row.email_id);
			if (!summary) continue;
			// Ledger rows are all outbound, so the sender is this mailbox; that
			// covers a runtime without `ctx.id.name`.
			const address = (mailbox ?? summary.from ?? "").toLowerCase();
			if (!address) continue;
			if (!wantedByAddress.has(address)) wantedByAddress.set(address, new Set(await wanted(address)));
			if (!wantedByAddress.get(address)!.has(type)) continue;

			const eventId = `evt_${address}_${row.id}`;
			const payload = buildWebhookPayload({
				id: eventId,
				type,
				createdAt: isoOrNow(row.occurred_at),
				mailbox: address,
				data: summary,
				detail: {
					recipient: row.recipient,
					reason: row.error_detail,
					cause: row.error_cause,
					url: type === "message.clicked" ? metadataUrl(row.metadata) : null,
					source: row.source,
				},
			});
			events.push({ eventId, type, mailbox: address, payload: JSON.stringify(payload), now: Date.now() });
		}

		if (events.length > 0) {
			await sink.enqueue(events);
			handed += events.length;
		}
		await ctx.storage.put(cursorKey, lastId);
		if (rows.length < FLUSH_BATCH) return handed;
	}
}
