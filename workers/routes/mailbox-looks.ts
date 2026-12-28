/**
 * A mailbox's picture and internal name.
 *
 *   PUT /api/v1/mailboxes/:mailboxId/look         change it (manageSettings)
 *   PUT /api/v1/mailboxes/:mailboxId/look/image   upload a picture (manageSettings)
 *   GET /api/v1/mailboxes/:mailboxId/look/image   the picture (anyone with the mailbox)
 *
 * The mailbox list carries each look. Mounted behind `requireMailbox`.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { auditActorRole, recordAuditDeferred } from "../lib/audit";
import { requireCapability, type MailboxContext } from "../lib/mailbox";
import { deleteReplaced, lookImageKey, lookRpc, publicLook } from "../lib/mailbox-looks";
import {
	LOOK_IMAGE_MAX_BYTES,
	MAILBOX_ICONS,
	sniffLookImage,
} from "../../shared/mailbox-look";

const LookBody = z
	.object({
		name: z.string().max(200).nullable(),
		// Not "image": that needs a picture, so uploading one sets it.
		kind: z.enum(["auto", "icon", "text"]),
		icon: z.enum(MAILBOX_ICONS).nullable(),
		text: z.string().max(64).nullable(),
		color: z.string().max(7).nullable(),
	})
	.partial()
	.strict();

/** base64 is 4 characters for 3 bytes. */
const ImageBody = z.object({ content: z.string().min(1).max(Math.ceil(LOOK_IMAGE_MAX_BYTES / 3) * 4) }).strict();

export const mailboxLookRoutes = new Hono<MailboxContext>();

function audit(c: Context<MailboxContext>, mailboxId: string) {
	return recordAuditDeferred(c, {
		action: "mailbox.settings",
		actor: c.var.principal.identity?.id ?? null,
		actorRole: auditActorRole(c.var.principal, mailboxId),
		mailboxId,
		detail: { change: "look" },
	});
}

const unavailable = { error: "Pictures need the AUTH_STORE binding." };

mailboxLookRoutes.put("/:mailboxId/look", requireCapability("manageSettings"), async (c) => {
	const mailboxId = c.req.param("mailboxId")!.toLowerCase();
	const body = LookBody.parse(await c.req.json().catch(() => null));
	const rpc = lookRpc(c.env);
	if (!rpc) return c.json(unavailable, 503);
	const result = await rpc.updateLook(mailboxId, body, Date.now());
	if (!result.ok) return c.json({ error: result.error }, 400);
	c.executionCtx.waitUntil(deleteReplaced(c.env, mailboxId, result.replaced));
	await audit(c, mailboxId);
	return c.json({ look: publicLook(mailboxId, result.look) });
});

mailboxLookRoutes.put("/:mailboxId/look/image", requireCapability("manageSettings"), async (c) => {
	const mailboxId = c.req.param("mailboxId")!.toLowerCase();
	const { content } = ImageBody.parse(await c.req.json().catch(() => null));
	const rpc = lookRpc(c.env);
	if (!rpc) return c.json(unavailable, 503);
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0));
	} catch {
		return c.json({ error: "The picture is not valid base64." }, 400);
	}
	if (bytes.byteLength > LOOK_IMAGE_MAX_BYTES) return c.json({ error: "The picture is over 256 KB." }, 400);
	const type = sniffLookImage(bytes);
	if (!type) return c.json({ error: "Use a PNG, JPEG, WebP or GIF picture." }, 400);

	const version = crypto.randomUUID();
	// The bytes first: a look must never name a picture that isn't there.
	await c.env.BUCKET.put(lookImageKey(mailboxId, version), bytes, { httpMetadata: { contentType: type } });
	let saved: Awaited<ReturnType<typeof rpc.setLookImage>>;
	try {
		saved = await rpc.setLookImage(mailboxId, { type, version }, Date.now());
	} catch (e) {
		// The write may have landed although the answer was lost: delete the
		// bytes only when the look is known not to use them.
		const now = await rpc.getLook(mailboxId).catch(() => null);
		if (now && now.image?.version !== version) await deleteReplaced(c.env, mailboxId, version);
		throw e;
	}
	const { look, replaced } = saved;
	c.executionCtx.waitUntil(deleteReplaced(c.env, mailboxId, replaced));
	await audit(c, mailboxId);
	return c.json({ look: publicLook(mailboxId, look) });
});

mailboxLookRoutes.get("/:mailboxId/look/image", async (c) => {
	const mailboxId = c.req.param("mailboxId")!.toLowerCase();
	const { image } = (await lookRpc(c.env)?.getLook(mailboxId)) ?? { image: null };
	if (!image) return c.json({ error: "No picture" }, 404);
	// Kept by the browser but asked for each time, so someone who lost access to
	// the mailbox, or signed out, does not go on seeing it.
	const headers = { ETag: `"${image.version}"`, "Cache-Control": "private, no-cache" };
	if (c.req.header("If-None-Match")?.includes(image.version)) return new Response(null, { status: 304, headers });
	const object = await c.env.BUCKET.get(lookImageKey(mailboxId, image.version));
	if (!object) return c.json({ error: "No picture" }, 404);
	return new Response(object.body, {
		headers: { ...headers, "Content-Type": image.type, "X-Content-Type-Options": "nosniff" },
	});
});
