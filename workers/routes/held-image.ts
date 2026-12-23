/**
 * A held message's attachment, for the sandboxed message frame on the
 * Approvals page.
 *
 * The frame has an opaque origin and sends no session cookie, so it can't use
 * the API route (`/api/v1/mailboxes/:m/approvals/:id/messages/:i/attachments/:a`).
 * It loads `/held/:mailbox/:approval/:m/:a?sig=…` instead: the signature, minted
 * only inside an authenticated read of that approval, is the credential, the
 * same way `/img/` serves remote images. Mounted ahead of the session sign-in.
 * See shared/held-attachment.ts.
 */
import type { Context } from "hono";
import type { Env } from "../types";
import type { ApprovalRecord } from "../durableObject/approvals";
import { getMailboxStub } from "../lib/email-helpers";
import { getImageProxySecret } from "../lib/image-proxy";
import { verifyHeldAttachment } from "../../shared/held-attachment";
import { isCurrentPartSignature } from "../../shared/part-signature";
import { serveHeldPart } from "./approvals";

const NOT_FOUND = () => new Response(JSON.stringify({ error: "Attachment not found" }), { status: 404, headers: { "Content-Type": "application/json" } });

export async function handleHeldImage(c: Context<{ Bindings: Env }>): Promise<Response> {
	// Hono already decodes path parameters. Decoding again can throw on a
	// malformed escape or on a literal percent in the mailbox name.
	const mailbox = (c.req.param("mailbox") ?? "").toLowerCase();
	const approvalId = c.req.param("approval") ?? "";
	const m = c.req.param("m") ?? "";
	const a = c.req.param("a") ?? "";
	const sig = c.req.query("sig") ?? "";
	if (!mailbox || !/^apr_[a-z0-9]+$/i.test(approvalId) || !/^\d{1,3}$/.test(m) || !/^\d{1,3}$/.test(a) || !sig) return NOT_FOUND();

	// Check the signature before touching the mailbox, and its form before the
	// key is looked up, so an unsigned request costs no Durable Object call.
	if (!isCurrentPartSignature(sig)) return NOT_FOUND();
	let ok = false;
	try {
		ok = await verifyHeldAttachment(await getImageProxySecret(c.env), { mailbox, approvalId, messageIndex: Number(m), attachmentIndex: Number(a) }, sig);
	} catch (e) {
		console.error("Held image signature check failed:", (e as Error).message);
	}
	if (!ok) return NOT_FOUND();

	const row = (await getMailboxStub(c.env, mailbox).getSendApproval(approvalId)) as ApprovalRecord | null;
	if (!row) return NOT_FOUND();
	// A frame only ever draws images, so the part is served inline when its type allows it.
	return serveHeldPart(c.env.BUCKET, c.req.raw, row, m, a, "inline");
}
