/**
 * The credential an inline image of a stored message carries.
 *
 * A `cid:` image in a message body is drawn in the sandboxed message frame,
 * which sends no session cookie (./part-signature.ts), so the attachment API
 * route answers it 401 and the reader shows a broken picture. The frame loads
 * `/img/part/:mailbox/:email/:attachment?sig=…` instead. Only the Worker mints
 * the signature, inside an authenticated read of that message, and only for
 * images the body draws (workers/lib/message-security.ts). A leaked URL
 * fetches that one image until it expires, and nothing else.
 *
 * Under `/img/` on purpose: that prefix is already open to the frame,
 * including on deployments behind Cloudflare Access, which bypass it by hand.
 */

import { signPart, verifyPart } from "./part-signature";

const CONTEXT = "cloudmail-inline-part:v1:";

/** One attachment of one stored message in one mailbox. */
export interface InlinePart {
	mailbox: string;
	emailId: string;
	attachmentId: string;
}

/** JSON, so no value can run into the next one. */
const subject = (p: InlinePart) => JSON.stringify([p.mailbox.toLowerCase(), p.emailId, p.attachmentId]);

/** Where the frame loads the part from, signed for between one and two days. */
export async function signedInlinePartPath(secret: string, part: InlinePart, now = Date.now()): Promise<string> {
	const sig = await signPart(secret, CONTEXT, subject(part), now);
	const path = [part.mailbox.toLowerCase(), part.emailId, part.attachmentId].map(encodeURIComponent).join("/");
	return `/img/part/${path}?sig=${encodeURIComponent(sig)}`;
}

/** Whether `sig` was issued by this deployment for exactly that part, and still counts. */
export function verifyInlinePart(secret: string, part: InlinePart, sig: string, now = Date.now()): Promise<boolean> {
	return verifyPart(secret, CONTEXT, subject(part), sig, now);
}
