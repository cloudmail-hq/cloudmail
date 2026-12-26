/**
 * Trying rules on the demo's mail, with the product's own rule engine
 * (shared/rules.ts). As on a real deployment, a preview and a test change nothing.
 */

import { automatedMailReason } from "../../shared/auto-reply";
import { evaluateRules, isEventTrigger, matchesCondition, prepareRuleMessage, type Rule, type RuleMessage, ruleHeaderMap } from "../../shared/rules";
import type { RulePreview, RuleRun, RuleTest } from "../types";
import { htmlToText, type Row } from "./store";

interface RuleBox {
	id: string;
	emails: Map<string, Row>;
}

const OWN = new Set(["sent", "draft", "scheduled"]);
const list = (v: unknown) => String(v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

function messageOf(box: RuleBox, e: Row): RuleMessage {
	let headers: { key: string; value: string }[] = [];
	try {
		headers = JSON.parse(e.raw_headers ?? "[]");
	} catch {
		// A row without readable headers is matched on its other fields.
	}
	const attachments = ((e.attachments ?? []) as Row[]).filter((a) => a.disposition !== "inline");
	const map = ruleHeaderMap(headers);
	return {
		from: String(e.sender ?? ""),
		fromName: e.sender_name ?? null,
		to: list(e.recipient),
		cc: list(e.cc),
		subject: String(e.subject ?? ""),
		body: htmlToText(String(e.body ?? "")),
		hasAttachment: attachments.length > 0,
		attachments: attachments.map((a) => ({ name: String(a.filename ?? ""), type: String(a.mimetype ?? "") })),
		sizeBytes: String(e.body ?? "").length + attachments.reduce((n, a) => n + Number(a.size ?? 0), 0),
		headers: map,
		deliveredTo: box.id,
		automated: automatedMailReason(Object.keys(map), (key) => map[key.toLowerCase()]) !== null,
		isReply: !!e.in_reply_to,
		replyToSent: !!e.in_reply_to && [...box.emails.values()].some((x) => x.folder_id === "sent" && x.message_id === e.in_reply_to),
		auth: /dmarc=pass/.test(map["authentication-results"] ?? "") ? "pass" : /dmarc=fail/.test(map["authentication-results"] ?? "") ? "fail" : "none",
		spam: e.folder_id === "spam",
		senderKnown: [...box.emails.values()].some((x) => x.folder_id === "sent" && list(x.recipient).includes(String(e.sender ?? "").toLowerCase())),
	};
}

const received = (box: RuleBox, limit: number) =>
	[...box.emails.values()]
		.filter((e) => !OWN.has(e.folder_id))
		.sort((a, b) => String(b.date).localeCompare(String(a.date)))
		.slice(0, limit);

const complete = (rule: Row): Rule => ({ id: "preview", name: "", enabled: true, sort_order: 0, match_type: "all", conditions: [], actions: [], stop_processing: false, ...rule }) as Rule;

export function previewRule(box: RuleBox, body: Row): RulePreview {
	const rule = complete({ ...body, id: "preview", enabled: true });
	const rows = received(box, 50);
	const matches: RulePreview["matches"] = [];
	for (const e of rows) {
		const { matchedRuleIds, reply: _reply, ...outcome } = evaluateRules([rule], messageOf(box, e));
		if (matchedRuleIds.length === 0) continue;
		matches.push({ emailId: e.id, subject: String(e.subject ?? ""), sender: String(e.sender ?? ""), date: e.date ?? null, outcome: outcome as RulePreview["matches"][number]["outcome"] });
	}
	return { scanned: rows.length, matches };
}

/** What a saved rule would have done to the mail in the mailbox, newest first. */
export function ruleRuns(box: RuleBox, stored: Row): RuleRun[] {
	const rule = complete(stored);
	return received(box, 200)
		.filter((e) => evaluateRules([rule], messageOf(box, e)).matchedRuleIds.length > 0)
		.slice(0, 20)
		.map((e) => ({
			ruleId: rule.id,
			emailId: e.id,
			subject: e.subject ?? null,
			sender: e.sender ?? null,
			actions: rule.actions.map((a) => (a.value ? `${a.type}:${a.value}` : a.type)),
			at: e.date,
		}));
}

export function testRule(box: RuleBox, stored: Row, e: Row): RuleTest {
	const rule = complete(stored);
	const message = prepareRuleMessage(messageOf(box, e));
	const { matchedRuleIds, reply: _reply, ...outcome } = evaluateRules([rule], message);
	const trigger = rule.trigger ?? "received";
	const check = (conditions: Rule["conditions"]) => conditions.map((condition) => ({ condition, matched: matchesCondition(message, condition) }));
	return {
		rule_id: rule.id,
		email_id: e.id,
		matched: matchedRuleIds.length > 0,
		enabled: rule.enabled,
		trigger,
		match_type: rule.match_type,
		triggerMatched: !isEventTrigger(trigger) && (trigger !== "reply_received" || !!message.message.replyToSent),
		conditions: check(rule.conditions),
		unless: check(rule.unless ?? []),
		outcome: matchedRuleIds.length > 0 ? (outcome as RuleTest["outcome"]) : null,
	};
}
