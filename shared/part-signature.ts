/**
 * Signatures that stand in for a session when the sandboxed message frame
 * loads one stored part (an inline image).
 *
 * The frame is a `srcdoc` document with an opaque origin, so the browser sends
 * no `SameSite=Lax` session cookie with its image loads: the same URL loads
 * from the page and fails from the frame. `/img/` signs remote images for the
 * same reason (./image-proxy.ts). Used by ./held-attachment.ts and
 * ./inline-part.ts, each with its own context string, so a signature for one
 * is never good for the other.
 */

import { imageProxyExpiry } from "./image-proxy";

const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer): string {
	let binary = "";
	for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function mac(secret: string, context: string, exp: number, subject: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return base64url(await crypto.subtle.sign("HMAC", key, encoder.encode(`${context}${exp}:${subject}`)));
}

/** Constant-time comparison of two signatures. */
function equalSignatures(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** `<exp>.<mac>` for `subject`, valid for between one and two days. */
export async function signPart(secret: string, context: string, subject: string, now = Date.now()): Promise<string> {
	const exp = imageProxyExpiry(now);
	return `${exp}.${await mac(secret, context, exp, subject)}`;
}

/** The expiry and the code in a signature that has the right form and could still be good. */
function readSignature(sig: string, now: number): { exp: number; given: string } | null {
	const parts = /^([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/.exec(sig);
	if (!parts) return null;
	const exp = Number(parts[1]);
	if (!Number.isSafeInteger(exp) || exp * 1000 <= now || exp > imageProxyExpiry(now)) return null;
	return { exp, given: parts[2]! };
}

/** Whether `sig` is worth checking at all. Needs no key. */
export function isCurrentPartSignature(sig: string, now = Date.now()): boolean {
	return readSignature(sig, now) !== null;
}

/**
 * Whether `sig` is this deployment's signature for `subject` and has not
 * expired. One stamped further out than this deployment issues never passes.
 */
export async function verifyPart(secret: string, context: string, subject: string, sig: string, now = Date.now()): Promise<boolean> {
	const read = readSignature(sig, now);
	return read !== null && equalSignatures(await mac(secret, context, read.exp, subject), read.given);
}
