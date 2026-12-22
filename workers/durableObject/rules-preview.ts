/**
 * Rules over stored mail: "would this rule match my recent messages?" and
 * "why did (or didn't) it match this one?". Plus the one lookup the inbound
 * handler asks the mailbox for: whether a message replies to mail this
 * mailbox sent.
 *
 * Stored rows keep what the inbound handler saw (headers, sender, recipients,
 * attachments, size), so the same pure evaluator in ../../shared/rules.ts runs
 * here. Two inputs differ slightly from delivery time: the body is the stored
 * one with tags removed (delivery reads the plain-text part when there is
 * one), and the address the message was delivered to comes from the
 * `Delivered-To` / `X-Original-To` header, or this mailbox.
 */

import { Folders } from "../../shared/folders";
import { FORWARDED_HEADER } from "../../shared/forwarding";
import { automatedMailReason } from "../../shared/auto-reply";
import { assessInboundTrust } from "../lib/inbound-trust";
import { hasSentTo } from "./features";
import {
	RULE_BODY_LIMIT,
	evaluateRules,
	isEventTrigger,
	matchesCondition,
	matchesRule,
	prepareRuleMessage,
	ruleHeaderMap,
	type Rule,
	type RuleCondition,
	type RuleMessage,
	type RuleOutcome,
} from "../../shared/rules";

/** Messages a preview looks at, newest first. */
export const PREVIEW_DEFAULT = 50;
export const PREVIEW_MAX = 200;

/** Whether any of these Message-IDs (or SES ids) names a message this mailbox sent. */
export function isReplyToSent(ctx: DurableObjectState, candidates: readonly string[]): boolean {
	const ids = candidates
		.map((c) => (c ?? "").trim().replace(/^<|>$/g, ""))
		.filter(Boolean)
		.slice(0, 20);
	if (ids.length === 0) return false;
	const sesLocals = ids
		.filter((id) => /@(?:[a-z0-9-]+\.)*amazonses\.com$/i.test(id))
		.map((id) => id.slice(0, id.lastIndexOf("@")));
	const row = ctx.storage.sql
		.exec(
			`SELECT 1 AS x FROM emails
			  WHERE folder_id = ?1
			    AND (message_id IN (SELECT value FROM json_each(?2))
			         OR provider_message_id IN (SELECT value FROM json_each(?3)))
			  LIMIT 1`,
			Folders.SENT,
			JSON.stringify(ids),
			JSON.stringify(sesLocals),
		)
		.toArray()[0];
	return !!row;
}

interface EmailRow {
	id: string;
	sender: string | null;
	sender_name: string | null;
	recipient: string | null;
	cc: string | null;
	subject: string | null;
	body: string | null;
	raw_headers: string | null;
	raw_size: number | null;
	folder_id: string;
	in_reply_to: string | null;
	email_references: string | null;
	date: string | null;
}

const ROW_COLUMNS = `id, sender, sender_name, recipient, cc, subject, body, raw_headers, raw_size, folder_id, in_reply_to, email_references, date`;

function parseHeaders(raw: string | null): { key: string; value: string }[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed
					.filter((h) => h && typeof h.key === "string")
					.map((h) => ({ key: String(h.key), value: typeof h.value === "string" ? h.value : String(h.value ?? "") }))
			: [];
	} catch {
		return [];
	}
}

function splitList(value: string | null): string[] {
	return (value ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
}

function textOf(body: string): string {
	const sliced = body.slice(0, RULE_BODY_LIMIT * 4);
	if (!/<[a-z!/][^>]*>/i.test(sliced)) return sliced;
	return sliced
		.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		// Last, so "&amp;lt;" stays "&lt;" rather than becoming "<".
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ");
}

function candidatesOf(row: EmailRow): string[] {
	const out: string[] = [];
	if (row.in_reply_to) out.push(row.in_reply_to);
	if (row.email_references) {
		try {
			const parsed = JSON.parse(row.email_references);
			if (Array.isArray(parsed)) out.push(...parsed.map(String).reverse());
		} catch {
			out.push(...row.email_references.split(/\s+/));
		}
	}
	return out;
}

/** A stored message as rules see it. */
export function ruleMessageForRow(ctx: DurableObjectState, row: EmailRow, mailbox: string | null): RuleMessage {
	const headers = parseHeaders(row.raw_headers);
	const map = ruleHeaderMap(headers);
	const sender = (row.sender ?? "").toLowerCase();
	const attachments = (
		ctx.storage.sql
			.exec(`SELECT filename, mimetype, disposition FROM attachments WHERE email_id = ?`, row.id)
			.toArray() as { filename: string | null; mimetype: string | null; disposition: string | null }[]
	)
		.filter((a) => (a.disposition ?? "attachment") !== "inline")
		.map((a) => ({ name: a.filename ?? "", type: (a.mimetype ?? "").toLowerCase() }));
	const reason = automatedMailReason(
		headers.map((h) => h.key),
		(key) => map[key],
	);
	const trust = assessInboundTrust(headers, sender);
	const candidates = candidatesOf(row);
	return {
		from: sender,
		fromName: row.sender_name,
		to: splitList(row.recipient),
		cc: splitList(row.cc),
		deliveredTo: (map["delivered-to"] ?? map["x-original-to"] ?? mailbox ?? "").split(",")[0].trim().toLowerCase(),
		subject: row.subject ?? "",
		body: textOf(row.body ?? ""),
		hasAttachment: attachments.length > 0,
		attachments,
		headers: map,
		sizeBytes: Number(row.raw_size ?? 0),
		isList: reason === "mailing_list" || "list-id" in map,
		automated: reason === "automated" || reason === "bulk",
		isReply: candidates.length > 0,
		replyToSent: isReplyToSent(ctx, candidates),
		auth: trust.authenticated ? "pass" : trust.failed ? "fail" : "none",
		spam: row.folder_id === Folders.SPAM,
		senderKnown: sender ? hasSentTo(ctx, sender) : false,
	};
}

/**
 * Drop the jobs delivery would refuse for this message (see the inbound
 * handler). Forwards: failed authentication, mail forwarded once already, and
 * mail in Spam or Trash. Notifications and tickets: failed authentication,
 * and mail in Spam or Trash. A preview should not promise what never happens.
 */
function withoutRefusedForwards(outcome: RuleOutcome, message: RuleMessage, currentFolder: string): RuleOutcome {
	// Delivery files the message first, so a rule that bins it opens no ticket for it.
	const folder = outcome.folder ?? currentFolder;
	const unwanted = message.auth === "fail" || folder === Folders.SPAM || folder === Folders.TRASH;
	const forwardRefused = unwanted || (message.headers ?? {})[FORWARDED_HEADER.toLowerCase()] !== undefined;
	if (!forwardRefused) return outcome;
	return {
		...outcome,
		jobs: outcome.jobs.filter((job) => job.type !== "forward" && !(unwanted && (job.type === "notify" || job.type === "create_ticket"))),
	};
}

export interface PreviewMatch {
	emailId: string;
	subject: string;
	sender: string;
	date: string | null;
	/** What the rule would do to it. */
	outcome: Pick<RuleOutcome, "folder" | "labelIds" | "markRead" | "star" | "priority" | "muteThread" | "skipAutoDraft" | "jobs">;
}

function recentRows(ctx: DurableObjectState, limit: number, sent = false): EmailRow[] {
	// An event rule (sent, bounced, opened, follow-up due) is about mail this mailbox sent.
	if (sent) {
		return ctx.storage.sql
			.exec(`SELECT ${ROW_COLUMNS} FROM emails WHERE folder_id = ?1 ORDER BY date DESC LIMIT ?2`, Folders.SENT, limit)
			.toArray() as unknown as EmailRow[];
	}
	return ctx.storage.sql
		.exec(
			`SELECT ${ROW_COLUMNS} FROM emails
			  WHERE folder_id NOT IN (?1, ?2, ?3)
			  ORDER BY date DESC LIMIT ?4`,
			Folders.SENT,
			Folders.DRAFT,
			Folders.SCHEDULED,
			limit,
		)
		.toArray() as unknown as EmailRow[];
}

/** The rule message for one stored email, or null when it is gone. */
export function ruleMessageForEmail(ctx: DurableObjectState, emailId: string, mailbox: string | null): { message: RuleMessage; subject: string | null; sender: string | null } | null {
	const row = ctx.storage.sql.exec(`SELECT ${ROW_COLUMNS} FROM emails WHERE id = ?`, emailId).toArray()[0] as unknown as EmailRow | undefined;
	return row ? { message: ruleMessageForRow(ctx, row, mailbox), subject: row.subject, sender: row.sender } : null;
}

/** Run one rule (saved or not) over the newest messages. Nothing is changed. */
export function previewRule(
	ctx: DurableObjectState,
	rule: Rule,
	mailbox: string | null,
	limit = PREVIEW_DEFAULT,
): { scanned: number; matches: PreviewMatch[] } {
	const event = isEventTrigger(rule.trigger) ? rule.trigger : undefined;
	const rows = recentRows(ctx, Math.min(Math.max(Math.floor(limit) || PREVIEW_DEFAULT, 1), PREVIEW_MAX), !!event);
	const matches: PreviewMatch[] = [];
	const enabled = { ...rule, enabled: true };
	for (const row of rows) {
		// An event rule is previewed as if its event happened to each sent message.
		const message = prepareRuleMessage({ ...ruleMessageForRow(ctx, row, mailbox), ...(event ? { event } : {}) });
		if (!matchesRule(message, enabled)) continue;
		const outcome = withoutRefusedForwards(evaluateRules([enabled], message), message.message, row.folder_id);
		matches.push({
			emailId: row.id,
			subject: row.subject ?? "",
			sender: row.sender ?? "",
			date: row.date,
			outcome: {
				folder: outcome.folder,
				labelIds: outcome.labelIds,
				markRead: outcome.markRead,
				star: outcome.star,
				priority: outcome.priority,
				muteThread: outcome.muteThread,
				skipAutoDraft: outcome.skipAutoDraft,
				jobs: outcome.jobs,
			},
		});
	}
	return { scanned: rows.length, matches };
}

export interface ConditionResult {
	condition: RuleCondition;
	matched: boolean;
}

/** Why a rule does or does not match one stored message, condition by condition. */
export function testRule(
	ctx: DurableObjectState,
	rule: Rule,
	emailId: string,
	mailbox: string | null,
): {
	matched: boolean;
	enabled: boolean;
	trigger: Rule["trigger"];
	match_type: Rule["match_type"];
	triggerMatched: boolean;
	conditions: ConditionResult[];
	unless: ConditionResult[];
	outcome: PreviewMatch["outcome"] | null;
} | null {
	const row = ctx.storage.sql.exec(`SELECT ${ROW_COLUMNS} FROM emails WHERE id = ?`, emailId).toArray()[0] as unknown as EmailRow | undefined;
	if (!row) return null;
	const event = isEventTrigger(rule.trigger) ? rule.trigger : undefined;
	const message = prepareRuleMessage({ ...ruleMessageForRow(ctx, row, mailbox), ...(event ? { event } : {}) });
	const conditions = rule.conditions.map((condition) => ({ condition, matched: matchesCondition(message, condition) }));
	const unless = (rule.unless ?? []).map((condition) => ({ condition, matched: matchesCondition(message, condition) }));
	// An event rule's trigger is about sent mail: it can match a message in Sent.
	const triggerMatched = event ? row.folder_id === Folders.SENT : (rule.trigger ?? "received") === "received" || !!message.message.replyToSent;
	const matched = triggerMatched && matchesRule(message, { ...rule, enabled: true });
	const outcome = matched ? withoutRefusedForwards(evaluateRules([{ ...rule, enabled: true }], message), message.message, row.folder_id) : null;
	return {
		matched: matched && rule.enabled,
		enabled: rule.enabled,
		trigger: rule.trigger ?? "received",
		match_type: rule.match_type,
		triggerMatched,
		conditions,
		unless,
		outcome: outcome
			? {
					folder: outcome.folder,
					labelIds: outcome.labelIds,
					markRead: outcome.markRead,
					star: outcome.star,
					priority: outcome.priority,
					muteThread: outcome.muteThread,
					skipAutoDraft: outcome.skipAutoDraft,
					jobs: outcome.jobs,
				}
			: null,
	};
}
