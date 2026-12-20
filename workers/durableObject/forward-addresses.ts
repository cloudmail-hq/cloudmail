/**
 * Storage for a mailbox's forward addresses (migration 59). The rules for
 * them are in ../../shared/forward-addresses.ts.
 *
 * Plain functions over `DurableObjectState`, matching ./rules.ts. MailboxDO
 * keeps thin delegating methods because only class methods are reachable
 * over RPC.
 */

import {
	FORWARD_CONFIRM_TTL_MS,
	MAX_FORWARD_ADDRESSES,
	hashForwardToken,
	newForwardToken,
	normalizeForwardAddress,
	type ForwardAddress,
	type ForwardAddressSource,
	type ForwardAddressStatus,
} from "../../shared/forward-addresses";

interface Row {
	address: string;
	status: string;
	token_hash: string | null;
	requested_by: string | null;
	requested_at: number;
	expires_at: number | null;
	verified_at: number | null;
	source: string;
}

/** Storage flag: the forward set in mailbox settings before addresses were confirmed has been kept. */
export const FORWARD_GRANDFATHERED_KEY = "forward:grandfathered";
/**
 * The notice about the kept forward: `true` once the mailbox's people were
 * told, or `{ retryAt, tries }` while a try is under way or failed. Apart from
 * the flag above because 1.27.0 kept forwards without telling anyone.
 */
export const FORWARD_GRANDFATHER_NOTICED_KEY = "forward:grandfather-noticed";
/** A notice nobody received is tried again after this long, */
export const GRANDFATHER_NOTICE_RETRY_MS = 6 * 60 * 60 * 1000;
/** at most this many times in all. */
export const GRANDFATHER_NOTICE_MAX_TRIES = 5;

type NoticeState = true | { retryAt: number; tries: number } | undefined;

/**
 * The kept (grandfathered) forward to tell the mailbox's people about now, or
 * null. Covers forwards kept by 1.27.0, which sent no notice.
 *
 * Only while the kept address is the active forward (`active`): after the
 * mailbox moved to another address the notice would name one mail no longer
 * goes to, so it waits in case the mailbox moves back. A claim holds off other
 * tries for GRANDFATHER_NOTICE_RETRY_MS; settleGrandfatherNotice records the
 * outcome, so a notice nobody received is tried again.
 */
export async function claimGrandfatherNotice(ctx: DurableObjectState, active: string | null | undefined, now: number): Promise<string | null> {
	const state = await ctx.storage.get<NoticeState>(FORWARD_GRANDFATHER_NOTICED_KEY);
	if (state === true) return null;
	if (state && Number(state.retryAt) > now) return null;
	// Only once the kept forward is known: a mailbox not yet checked keeps its chance.
	if (!(await ctx.storage.get<boolean>(FORWARD_GRANDFATHERED_KEY))) return null;
	const anyKept = ctx.storage.sql.exec(`SELECT 1 FROM forward_addresses WHERE source = 'grandfathered' LIMIT 1`).toArray().length > 0;
	if (!anyKept) {
		// Nothing was kept (or it was removed): nothing to tell.
		await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, true);
		return null;
	}
	const address = normalizeForwardAddress(active);
	if (!address) return null;
	const kept = ctx.storage.sql
		.exec(`SELECT address FROM forward_addresses WHERE source = 'grandfathered' AND address = ?`, address)
		.toArray()[0] as { address: string } | undefined;
	if (!kept) return null;
	const previousTries = state ? Number(state.tries) || 0 : 0;
	if (previousTries >= GRANDFATHER_NOTICE_MAX_TRIES) {
		// The last try never reported back: give up.
		await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, true);
		return null;
	}
	await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, { retryAt: now + GRANDFATHER_NOTICE_RETRY_MS, tries: previousTries + 1 });
	return kept.address;
}

/**
 * Record a claimed notice's outcome: received by someone is done; otherwise
 * it waits for its retry, and after the last try it is given up.
 */
export async function settleGrandfatherNotice(ctx: DurableObjectState, delivered: boolean): Promise<void> {
	if (delivered) {
		await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, true);
		return;
	}
	const state = await ctx.storage.get<NoticeState>(FORWARD_GRANDFATHER_NOTICED_KEY);
	if (state && state !== true && Number(state.tries) >= GRANDFATHER_NOTICE_MAX_TRIES) {
		await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, true);
	}
}

export class ForwardAddressError extends Error {
	constructor(
		message: string,
		readonly code: "invalid_address" | "too_many" | "not_found",
	) {
		super(message);
		this.name = "ForwardAddressError";
	}
}

const iso = (ms: number | null) => (ms === null ? null : new Date(Number(ms)).toISOString());

function toAddress(row: Row): ForwardAddress {
	return {
		address: row.address,
		status: row.status === "verified" ? "verified" : "pending",
		source: (row.source === "grandfathered" ? "grandfathered" : "added") as ForwardAddressSource,
		requestedAt: iso(row.requested_at)!,
		expiresAt: row.status === "verified" ? null : iso(row.expires_at),
		verifiedAt: iso(row.verified_at),
		requestedBy: row.requested_by,
	};
}

function row(ctx: DurableObjectState, address: string): Row | null {
	return (ctx.storage.sql.exec(`SELECT * FROM forward_addresses WHERE address = ?`, address).toArray()[0] as unknown as Row) ?? null;
}

export function listForwardAddresses(ctx: DurableObjectState): ForwardAddress[] {
	return (ctx.storage.sql.exec(`SELECT * FROM forward_addresses ORDER BY requested_at ASC`).toArray() as unknown as Row[]).map(toAddress);
}

/** Whether mail may be forwarded to this address now. */
export function isForwardVerified(ctx: DurableObjectState, address: string): boolean {
	const normalized = normalizeForwardAddress(address);
	if (!normalized) return false;
	return row(ctx, normalized)?.status === "verified";
}

/**
 * Ask to forward to an address. Returns a fresh token to email to it, or
 * null when the address is already confirmed. Asking again for a waiting
 * address replaces its token and restarts its week.
 */
export async function requestForwardAddress(
	ctx: DurableObjectState,
	raw: string,
	requestedBy: string | null,
	now: number,
): Promise<{ address: string; token: string | null; status: ForwardAddressStatus }> {
	const address = normalizeForwardAddress(raw);
	if (!address) throw new ForwardAddressError("Not an email address", "invalid_address");
	// Hashed first, so the count check and the insert below run with no await
	// between them and two requests cannot both pass the limit.
	const token = newForwardToken();
	const tokenHash = await hashForwardToken(token);
	const existing = row(ctx, address);
	if (existing?.status === "verified") return { address, token: null, status: "verified" };
	if (!existing) {
		const count = Number((ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM forward_addresses`).one() as { n: number }).n);
		if (count >= MAX_FORWARD_ADDRESSES) {
			throw new ForwardAddressError(`A mailbox may have at most ${MAX_FORWARD_ADDRESSES} forward addresses`, "too_many");
		}
	}
	ctx.storage.sql.exec(
		`INSERT INTO forward_addresses (address, status, token_hash, requested_by, requested_at, expires_at, verified_at, source)
		 VALUES (?1, 'pending', ?2, ?3, ?4, ?5, NULL, 'added')
		 ON CONFLICT(address) DO UPDATE SET token_hash = ?2, requested_by = ?3, requested_at = ?4, expires_at = ?5`,
		address,
		tokenHash,
		requestedBy,
		now,
		now + FORWARD_CONFIRM_TTL_MS,
	);
	return { address, token, status: "pending" };
}

/** Confirm a waiting address by its token. Returns the address, or null for an unknown or expired token. */
export async function confirmForwardAddress(ctx: DurableObjectState, token: string, now: number): Promise<string | null> {
	const tokenHash = await hashForwardToken(token);
	const found = ctx.storage.sql
		.exec(`SELECT * FROM forward_addresses WHERE token_hash = ? AND status = 'pending'`, tokenHash)
		.toArray()[0] as unknown as Row | undefined;
	if (!found) return null;
	if (found.expires_at !== null && Number(found.expires_at) < now) return null;
	ctx.storage.sql.exec(
		`UPDATE forward_addresses SET status = 'verified', token_hash = NULL, expires_at = NULL, verified_at = ? WHERE address = ?`,
		now,
		found.address,
	);
	return found.address;
}

/** Peek at a token without confirming it: for the confirmation page. */
export async function forwardAddressForToken(ctx: DurableObjectState, token: string, now: number): Promise<string | null> {
	const tokenHash = await hashForwardToken(token);
	const found = ctx.storage.sql
		.exec(`SELECT address, expires_at FROM forward_addresses WHERE token_hash = ? AND status = 'pending'`, tokenHash)
		.toArray()[0] as { address: string; expires_at: number | null } | undefined;
	if (!found || (found.expires_at !== null && Number(found.expires_at) < now)) return null;
	return found.address;
}

export function removeForwardAddress(ctx: DurableObjectState, raw: string): boolean {
	const address = normalizeForwardAddress(raw);
	if (!address) return false;
	return ctx.storage.sql.exec(`DELETE FROM forward_addresses WHERE address = ?`, address).rowsWritten > 0;
}

/**
 * Keep the forward that mailbox settings already had working, once: it is
 * recorded as confirmed (`grandfathered`). Returns the address when this call
 * recorded it, so the caller sends the one-time notice; null otherwise
 * (already done, nothing set, or the address was already known).
 */
export async function grandfatherForward(ctx: DurableObjectState, raw: string | null | undefined, now: number): Promise<string | null> {
	if (await ctx.storage.get<boolean>(FORWARD_GRANDFATHERED_KEY)) return null;
	await ctx.storage.put(FORWARD_GRANDFATHERED_KEY, true);
	const address = normalizeForwardAddress(raw);
	if (!address || row(ctx, address)) return null;
	ctx.storage.sql.exec(
		`INSERT INTO forward_addresses (address, status, token_hash, requested_by, requested_at, expires_at, verified_at, source)
		 VALUES (?1, 'verified', NULL, NULL, ?2, NULL, ?2, 'grandfathered')`,
		address,
		now,
	);
	return address;
}
