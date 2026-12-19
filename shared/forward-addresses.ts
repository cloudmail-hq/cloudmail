/**
 * Forward addresses: the outside addresses a mailbox may forward mail to.
 *
 * A forward copies every matching message to someone else, so an address must
 * be confirmed from the address itself before anything is sent there: a link
 * in a confirmation email, valid for a week. Gmail, Zoho and Proton work the
 * same way. Addresses that already forwarded mail before this existed were
 * kept working ("grandfathered"), with a one-time notice to the mailbox's
 * people.
 *
 * Pure: shared by the Worker, the mailbox Durable Object and the UI.
 */

export type ForwardAddressStatus = "pending" | "verified";
export type ForwardAddressSource = "added" | "grandfathered";

export interface ForwardAddress {
	address: string;
	status: ForwardAddressStatus;
	source: ForwardAddressSource;
	requestedAt: string;
	/** When a pending confirmation link stops working. */
	expiresAt: string | null;
	verifiedAt: string | null;
	/** Who asked for it: a person's address or a token's name. */
	requestedBy: string | null;
}

/** How long a confirmation link works. */
export const FORWARD_CONFIRM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Forward addresses per mailbox, confirmed or waiting. */
export const MAX_FORWARD_ADDRESSES = 20;
/** Path of the public confirmation page; the mailbox and the token follow. */
export const FORWARD_CONFIRM_PATH = "/forward-confirm";

const ADDRESS_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** A forward address, lowercased, or null when it is not one. */
export function normalizeForwardAddress(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const address = raw.trim().toLowerCase();
	// RFC 5321's limit on a forward path.
	if (address.length === 0 || address.length > 254) return null;
	return ADDRESS_RE.test(address) ? address : null;
}

/** The confirmation link for one mailbox and token. */
export function forwardConfirmUrl(origin: string, mailbox: string, token: string): string {
	return `${origin.replace(/\/+$/, "")}${FORWARD_CONFIRM_PATH}/${encodeURIComponent(mailbox)}/${encodeURIComponent(token)}`;
}

/** A confirmation token: 32 random bytes, hex. */
export function newForwardToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isForwardToken(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** SHA-256 of a token, hex: only the hash is stored. */
export async function hashForwardToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
