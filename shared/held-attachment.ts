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

import { signPart, verifyPart } from "./part-signature";

const CONTEXT = "cloudmail-held-attachment:v1:";

/** One part of one approval in one mailbox. */
export interface HeldPart {
	mailbox: string;
	approvalId: string;
	messageIndex: number;
	attachmentIndex: number;
}

/** What a signature covers: that part. */
const subject = (part: HeldPart) => `${part.mailbox.toLowerCase()}:${part.approvalId}:${part.messageIndex}:${part.attachmentIndex}`;

/** A signature for one held part, valid for between one and two days. */
export function signHeldAttachment(secret: string, part: HeldPart, now = Date.now()): Promise<string> {
	return signPart(secret, CONTEXT, subject(part), now);
}

/**
 * Whether `sig` is this deployment's signature for that one part and has not
 * expired. A signature for another part or mailbox never passes.
 */
export function verifyHeldAttachment(secret: string, part: HeldPart, sig: string, now = Date.now()): Promise<boolean> {
	return verifyPart(secret, CONTEXT, subject(part), sig, now);
}

/** Where a frame loads a held part from, with its signature. */
export function heldImagePath(part: HeldPart, sig: string): string {
	return `/held/${encodeURIComponent(part.mailbox.toLowerCase())}/${encodeURIComponent(part.approvalId)}/${part.messageIndex}/${part.attachmentIndex}?sig=${encodeURIComponent(sig)}`;
}
