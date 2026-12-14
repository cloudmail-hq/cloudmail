/**
 * "Write with AI" for the composer.
 *
 *   POST /api/v1/mailboxes/:mailboxId/compose/assist
 *     {action: "write"|"rewrite"|"subject", instructions?, text?, tone?, length?, inReplyTo?, subject?}
 *     → {action, text} for write/rewrite (plain text), {action, subject} for subject
 *
 * Gated on the `draft` capability in `workers/index.ts`: it writes nothing,
 * but it is a drafting tool, and a viewer has no composer to use it from.
 * Passing `inReplyTo` also needs `read`, since the message's text reaches
 * the model and can come back in the suggestion.
 *
 * Only the writer's own text and, for a reply, the message they are answering
 * reach the model. That message is third-party content, fenced with a random
 * boundary after the fixed safety preamble (`shared/untrusted-content.ts`).
 * The output is a suggestion the writer reads, edits and sends themselves;
 * nothing is sent or saved here.
 */

import { Hono, type Context } from "hono";
import {
	ComposeAssistBody,
	cleanComposeBody,
	cleanSubject,
	composeSystemPrompt,
	composeUserPrompt,
	MAX_ORIGINAL_CHARS,
} from "../../shared/compose-assist";
import { cleanBodyForSummary } from "../../shared/ai-summary";
import { aiFor, AiRoleDisabledError, AiTimeoutError, roleEnabled } from "../lib/ai-router";
import { canDo } from "../lib/authz";
import type { MailboxContext } from "../lib/mailbox";

type AppContext = Context<MailboxContext>;

export const composeAssistRoutes = new Hono<MailboxContext>();

interface StoredEmail {
	sender?: string | null;
	sender_name?: string | null;
	subject?: string | null;
	date?: string | null;
	body?: string | null;
}

composeAssistRoutes.post("/api/v1/mailboxes/:mailboxId/compose/assist", async (c: AppContext) => {
	const parsed = ComposeAssistBody.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "Invalid request", details: parsed.error.issues }, 400);
	const req = parsed.data;

	if (!(await roleEnabled(c.env, "compose_assist"))) {
		return c.json({ error: "Writing with AI is not available on this deployment.", code: "ai_unavailable" }, 503);
	}

	// The message being answered, read through this mailbox's own DO. The
	// draft gate does not grant reading (a `mail:draft` token may lack
	// `mail:read`), so the reply context needs `read` too: without it the
	// suggestion could echo mail the caller may not see.
	let original: { from: string | null; subject: string | null; date: string | null; text: string } | null = null;
	if (req.inReplyTo) {
		if (!canDo(c.var.principal, decodeURIComponent(c.req.param("mailboxId")!), "read")) {
			return c.json({ error: "Reading the message being answered needs read access to this mailbox.", code: "forbidden" }, 403);
		}
		const stub = c.var.mailboxStub as unknown as { getEmailByRef(ref: string): Promise<StoredEmail | null> };
		const email = await stub.getEmailByRef(req.inReplyTo);
		if (email) {
			original = {
				from: email.sender_name ? `${email.sender_name} <${email.sender ?? ""}>` : (email.sender ?? null),
				subject: email.subject ?? null,
				date: email.date ?? null,
				text: cleanBodyForSummary(email.body).slice(0, MAX_ORIGINAL_CHARS),
			};
		}
	}

	const model = await aiFor(c.env, { feature: "agent" }).resolve("compose_assist");
	try {
		const raw = await model.text({
			system: composeSystemPrompt(req.action, req.tone, req.length),
			user: composeUserPrompt(req, original),
			maxTokens: req.action === "subject" ? 40 : req.length === "long" ? 900 : 600,
			temperature: req.action === "subject" ? 0.2 : 0.5,
			reasoning: "none",
		});
		if (req.action === "subject") {
			const subject = cleanSubject(raw);
			if (!subject) return c.json({ error: "The model returned nothing usable. Try again.", code: "assist_failed" }, 502);
			return c.json({ action: req.action, subject });
		}
		const text = cleanComposeBody(raw);
		if (!text) return c.json({ error: "The model returned nothing usable. Try again.", code: "assist_failed" }, 502);
		return c.json({ action: req.action, text });
	} catch (e) {
		if (e instanceof AiRoleDisabledError) {
			return c.json({ error: "Writing with AI is turned off on this deployment.", code: "ai_unavailable" }, 503);
		}
		// A gateway's own timeout arrives as a plain Error that keeps its name.
		const name = (e as { name?: unknown } | null)?.name;
		if (e instanceof AiTimeoutError || name === "AiTimeoutError" || name === "TimeoutError" || name === "AbortError") {
			return c.json({ error: "The model took too long. Try again.", code: "assist_timeout" }, 503);
		}
		console.error("compose assist failed:", (e as Error).message);
		return c.json({ error: "Writing with AI failed. Try again.", code: "assist_failed" }, 502);
	}
});
