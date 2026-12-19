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
 * Storage flag: the mailbox's people were told about the kept forward. Apart
 * from the flag above because 1.27.0 kept forwards without telling anyone.
 */
export const FORWARD_GRANDFATHER_NOTICED_KEY = "forward:grandfather-noticed";

/**
 * The kept (grandfathered) forward the mailbox's people have not been told
 * about yet, recorded as told by this call; null when there is none or they
 * were told already. Covers forwards kept by 1.27.0, which sent no notice.
 */
export async function claimGrandfatherNotice(ctx: DurableObjectState): Promise<string | null> {
	if (await ctx.storage.get<boolean>(FORWARD_GRANDFATHER_NOTICED_KEY)) return null;
	const kept = ctx.storage.sql
		.exec(`SELECT address FROM forward_addresses WHERE source = 'grandfathered' ORDER BY requested_at ASC LIMIT 1`)
		.toArray()[0] as { address: string } | undefined;
	// Only once the kept forward is known: a mailbox not yet checked keeps its chance.
	if (!kept && !(await ctx.storage.get<boolean>(FORWARD_GRANDFATHERED_KEY))) return null;
	await ctx.storage.put(FORWARD_GRANDFATHER_NOTICED_KEY, true);
	return kept?.address ?? null;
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
