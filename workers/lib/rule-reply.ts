/**
 * A rule's template reply (`reply_with_template` in ../../shared/rules.ts):
 * an acknowledgement such as "We got your message", or a canned answer.
 *
 * The inbound handler has already decided that the sender may get one (the
 * vacation reply's rules, an authenticated sender, a new conversation). This
 * claims the per-rule cooldown, renders the template and sends it through the
 * pre-send gate as automated mail.
 */

import type { Env } from "../types";
import { sendEmail } from "../email-sender";
import { preSend } from "./pre-send";
import * as templates from "./templates";
import { htmlToTextLines } from "../../shared/html-text";
import { autoReplySubject } from "../../shared/auto-reply";

export interface RuleTemplateReply {
	mailboxId: string;
	fromName: string | null;
	ruleId: string;
	/** The template's slug. */
	template: string;
	/** Who gets it, as the auto-reply rules decided. */
	target: string;
	senderName: string | null;
	inboundSubject: string;
	inboundMessageId: string | null;
	/** True at most once per sender per rule per day (MailboxDO `claimRuleReply`). */
	claim: (ruleId: string, recipient: string) => Promise<boolean>;
	/** Gives the claim back (MailboxDO `releaseRuleReply`). */
	release: (ruleId: string, recipient: string) => Promise<void>;
}

/** Send one rule template reply. Returns what happened; throws only when sending failed. */
export async function sendRuleTemplateReply(
	env: Env,
	input: RuleTemplateReply,
): Promise<"sent" | "no_template" | "cooldown" | "refused"> {
	const template = await templates.getTemplate(env.BUCKET, input.template);
	if (!template) {
		console.error(`Rule ${input.ruleId} for ${input.mailboxId}: template "${input.template}" not found`);
		return "no_template";
	}
	// Claimed before the send, so two messages at once cannot both answer.
	if (!(await input.claim(input.ruleId, input.target))) return "cooldown";

	const rendered = templates.renderTemplate(template, {
		sender_name: input.senderName || input.target,
		sender_email: input.target,
		subject: input.inboundSubject,
		mailbox: input.mailboxId,
	});
	const html = rendered.bodyHtml;
	const text = htmlToTextLines(html);
	const headers: Record<string, string> = {
		"Auto-Submitted": "auto-replied",
		"X-Auto-Response-Suppress": "All",
		Precedence: "auto_reply",
		...(input.inboundMessageId ? { "In-Reply-To": `<${input.inboundMessageId}>`, References: `<${input.inboundMessageId}>` } : {}),
	};
	const gate = await preSend(env, { kind: "automated", from: input.mailboxId, mailboxId: input.mailboxId, to: input.target, text, html, headers });
	if (!gate.ok) {
		// Refused before anything was sent: give the day's claim back, so the
		// sender's next message can still be answered. A failed send below
		// keeps it, since the reply may have gone out.
		await input.release(input.ruleId, input.target).catch(() => {});
		console.log(`Rule ${input.ruleId} template reply to ${input.target} not sent: ${gate.error}`);
		return "refused";
	}
	await sendEmail(
		env,
		{
			to: input.target,
			from: input.fromName ? { email: input.mailboxId, name: input.fromName } : input.mailboxId,
			subject: rendered.subject.trim() || autoReplySubject(undefined, input.inboundSubject),
			text,
			html,
			headers,
		},
		gate.clearance
	);
	return "sent";
}
