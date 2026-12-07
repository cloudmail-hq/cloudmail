/**
 * How full a mailbox's database is.
 *
 * Each mailbox is one Durable Object, and a SQLite-backed Durable Object holds
 * at most 10 GB on Workers Paid (Cloudflare counts 1 GB as 10^9 bytes):
 * https://developers.cloudflare.com/durable-objects/platform/limits/
 * At the limit, writes fail, so new mail can't be stored. Attachments and
 * stored originals are in R2 and don't count; message bodies, headers and the
 * search index do.
 */

/** The Durable Object storage limit on Workers Paid, in bytes. */
export const MAILBOX_DATABASE_LIMIT_BYTES = 10_000_000_000;

/** Warn from here: about 80% full. */
export const MAILBOX_DATABASE_WARN_BYTES = 8_000_000_000;

/** Urgent from here: about 95% full. */
export const MAILBOX_DATABASE_URGENT_BYTES = 9_500_000_000;

export type MailboxStorageLevel = "ok" | "warn" | "urgent";

export function mailboxStorageLevel(databaseBytes: number): MailboxStorageLevel {
	if (databaseBytes >= MAILBOX_DATABASE_URGENT_BYTES) return "urgent";
	if (databaseBytes >= MAILBOX_DATABASE_WARN_BYTES) return "warn";
	return "ok";
}

/** What `GET /api/v1/mailboxes/:id/storage` answers. */
export interface MailboxStorage {
	/** The mailbox database's size; this is what counts toward the limit. */
	database_bytes: number;
	database_limit_bytes: number;
	messages: number;
	/** Attachment bytes in R2 (blocked parts have none). */
	attachment_bytes: number;
	/** Stored originals in R2, and how many messages have one. */
	original_bytes: number;
	originals: number;
}
