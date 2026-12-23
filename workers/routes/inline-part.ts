/**
 * An inline image of a stored message, for the sandboxed message frame.
 *
 * The frame sends no session cookie, so the signature minted in the
 * authenticated read of the message is the credential, as for `/img/:sig`.
 * Mounted ahead of the session sign-in. See shared/inline-part.ts.
 */
import type { Context } from "hono";
import { isBlockedAttachment } from "../../shared/attachment-types";
import { verifyInlinePart } from "../../shared/inline-part";
import { isCurrentPartSignature } from "../../shared/part-signature";
import { attachmentKey, isInlineImage, storedPartHeaders } from "../lib/attachments";
import { getMailboxStub } from "../lib/email-helpers";
import { getImageProxySecret } from "../lib/image-proxy";
import { serveR2Object } from "../lib/r2-download";
import type { Env } from "../types";

const notFound = () =>
	new Response(JSON.stringify({ error: "Image not found" }), { status: 404, headers: { "Content-Type": "application/json" } });

export async function handleInlinePart(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Hono has already decoded the path parameters.
	const mailbox = (c.req.param("mailbox") ?? "").toLowerCase();
	const emailId = c.req.param("email") ?? "";
	const attachmentId = c.req.param("attachment") ?? "";
	const sig = c.req.query("sig") ?? "";
	if (!mailbox || !emailId || !attachmentId || !sig) return notFound();

	// The signature first, so an unsigned request never reaches the mailbox, and
	// its form before that, so it does not cost the lookup of the key either.
	if (!isCurrentPartSignature(sig)) return notFound();
	let ok = false;
	try {
		ok = await verifyInlinePart(await getImageProxySecret(c.env), { mailbox, emailId, attachmentId }, sig);
	} catch (e) {
		console.error("Inline image signature check failed:", (e as Error).message);
	}
	if (!ok) return notFound();

	const part = await getMailboxStub(c.env, mailbox).getAttachment(attachmentId);
	// Gone, or not what was signed for. Never anything but an image: whatever
	// else a message carries needs a session.
	if (!part || part.email_id !== emailId || part.blocked || isBlockedAttachment(part.filename) || !isInlineImage(part.mimetype)) return notFound();

	const headers = storedPartHeaders(part.mimetype);
	headers.set("Content-Disposition", "inline");
	// Kept, but asked for again each time (304), so a deleted message's image goes with it.
	headers.set("Cache-Control", "private, no-cache");
	return (await serveR2Object(c.env.BUCKET, attachmentKey(emailId, attachmentId, part.filename), c.req.raw, headers)) ?? notFound();
}
