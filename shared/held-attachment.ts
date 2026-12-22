/**
 * The credential a held message's inline image carries.
 *
 * The message frame is a `srcdoc` document with an opaque origin, so the
 * browser sends no `SameSite=Lax` session cookie with its image loads (checked
 * in Chromium: the same URL loads from the page and fails from the frame). A
 * signature stands in for it, the same way `/img/` signs remote images: the
 * frame loads `/held/:mailbox/:approval/:m/:a?sig=…`, a route outside `/api`
 * that takes the signature instead of a session (workers/routes/held-image.ts).
 * Only the Worker mints one, inside an authenticated read of the approval, and
 * only for the parts that approval holds. A leaked URL fetches that one part,
 * while the approval is still pending or failed, until it expires, and nothing
 * else.
 */

import { imageProxyExpiry } from "./image-proxy";

const CONTEXT = "cloudmail-held-attachment:v1:";
const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer): string {
	let binary = "";
	for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** One part of one approval in one mailbox. */
export interface HeldPart {
	mailbox: string;
	approvalId: string;
	messageIndex: number;
	attachmentIndex: number;
}

/** What a signature covers: that part, until `exp`. */
function message(part: HeldPart, exp: number): string {
	return `${CONTEXT}${exp}:${part.mailbox.toLowerCase()}:${part.approvalId}:${part.messageIndex}:${part.attachmentIndex}`;
}

async function mac(secret: string, part: HeldPart, exp: number): Promise<string> {
	return base64url(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(message(part, exp))));
}

/** A signature for one held part, valid for between one and two days. */
export async function signHeldAttachment(secret: string, part: HeldPart, now = Date.now()): Promise<string> {
	const exp = imageProxyExpiry(now);
	return `${exp}.${await mac(secret, part, exp)}`;
}

/** Constant-time comparison of two signatures. */
function equalSignatures(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * Whether `sig` is this deployment's signature for that one part and has not
 * expired. A signature for another part or mailbox, or one stamped further out
 * than this deployment issues, never passes.
 */
export async function verifyHeldAttachment(secret: string, part: HeldPart, sig: string, now = Date.now()): Promise<boolean> {
	const dot = sig.indexOf(".");
	if (dot < 1) return false;
	const exp = Number(sig.slice(0, dot));
	const given = sig.slice(dot + 1);
	if (!/^[A-Za-z0-9_-]{43}$/.test(given)) return false;
	if (!Number.isSafeInteger(exp) || exp * 1000 <= now) return false;
	if (exp > imageProxyExpiry(now)) return false;
	return equalSignatures(await mac(secret, part, exp), given);
}

/** Where a frame loads a held part from, with its signature. */
export function heldImagePath(part: HeldPart, sig: string): string {
	return `/held/${encodeURIComponent(part.mailbox.toLowerCase())}/${encodeURIComponent(part.approvalId)}/${part.messageIndex}/${part.attachmentIndex}?sig=${encodeURIComponent(sig)}`;
}
