/**
 * Rules v2 (phase 1a of the automation design): the new conditions, `unless`,
 * the reply trigger, job actions and their limits; rule storage with its side
 * table and history; forward addresses and their confirmation; rule jobs;
 * previewing and testing rules on stored mail; the forward notices.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MAX_RULE_FORWARD_TARGETS,
	MAX_RULE_JOBS,
	RULE_BODY_LIMIT,
	describeCondition,
	evaluateRules,
	fieldsUsed,
	matchesCondition,
	matchesRule,
	parseRuleSize,
	ruleHeaderMap,
	validateAction,
	validateCondition,
	validateTriggerActions,
	wildcardMatch,
	type Rule,
	type RuleCondition,
	type RuleMessage,
} from "../shared/rules";
import * as rulesStore from "../workers/durableObject/rules";
import * as forwardStore from "../workers/durableObject/forward-addresses";
import * as jobs from "../workers/durableObject/automation-jobs";
import { isReplyToSent, previewRule, testRule } from "../workers/durableObject/rules-preview";
import { FORWARD_CONFIRM_TTL_MS, MAX_FORWARD_ADDRESSES, forwardConfirmUrl, normalizeForwardAddress } from "../shared/forward-addresses";
import { buildForwardConfirmation, buildForwardNotice, notifyGrandfatheredForward } from "../workers/lib/forward-notice";
import { handleForwardConfirmPage, handleForwardConfirmPost } from "../workers/lib/forward-confirm-endpoint";
import { ruleTargetError } from "../workers/lib/tools";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const T0 = Date.UTC(2026, 11, 19, 12);
const MIN = 60_000;

afterEach(() => {
	vi.restoreAllMocks();
});

const base: RuleMessage = {
	from: "Jo Buyer <jo@shop.example.com>",
	fromName: "Jo Buyer",
	to: ["support@acme.com"],
	cc: [],
	deliveredTo: "support@acme.com",
	subject: "Invoice 42 overdue",
	body: "Hello, please see the attached invoice.",
	hasAttachment: true,
	attachments: [{ name: "invoice-42.PDF", type: "application/pdf" }],
	headers: ruleHeaderMap([
		{ key: "X-Priority", value: "1 (Highest)" },
		{ key: "List-Id", value: "Shop news <news.shop.example.com>" },
		{ key: "Received", value: "a" },
		{ key: "Received", value: "b" },
	]),
	sizeBytes: 600 * 1024,
	isList: true,
	automated: false,
	isReply: true,
	replyToSent: true,
	auth: "pass",
	spam: false,
	senderKnown: true,
};

const cond = (c: Partial<RuleCondition> & Pick<RuleCondition, "field" | "operator">): RuleCondition => c as RuleCondition;

function rule(over: Partial<Rule> = {}): Rule {
	return {
		id: over.id ?? "r1",
		name: "R",
		enabled: true,
		sort_order: 0,
		match_type: "all",
		conditions: [cond({ field: "always", operator: "is_true" })],
		actions: [{ type: "star" }],
		stop_processing: false,
		...over,
	};
}

// ── The evaluator ───────────────────────────────────────────────────

describe("rule conditions, v2", () => {
	it("reads the new text fields", () => {
		expect(matchesCondition(base, cond({ field: "from_domain", operator: "equals", value: "shop.example.com" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "from_name", operator: "contains", value: "jo" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "delivered_to", operator: "equals", value: "SUPPORT@acme.com" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "list_id", operator: "contains", value: "news.shop" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "attachment_name", operator: "ends_with", value: ".pdf" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "attachment_type", operator: "equals", value: "pdf" }))).toBe(false);
		expect(matchesCondition(base, cond({ field: "attachment_type", operator: "matches", value: "application/*" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "attachment_type", operator: "contains", value: "pdf" }))).toBe(true);
	});

	it("reads headers by name, joins repeats, and knows when one is missing", () => {
		expect(matchesCondition(base, cond({ field: "header", name: "x-priority", operator: "starts_with", value: "1" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "header", name: "Received", operator: "equals", value: "a, b" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "header", name: "X-Spam", operator: "exists" }))).toBe(false);
		expect(matchesCondition(base, cond({ field: "header", name: "X-Spam", operator: "not_contains", value: "yes" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "header", name: "X-Spam", operator: "contains", value: "yes" }))).toBe(false);
	});

	it("tests true/false fields with is_true and is_false, and always matches everything", () => {
		expect(matchesCondition(base, cond({ field: "is_list", operator: "is_true" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "automated", operator: "is_false" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "reply_to_sent", operator: "is_true" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "spam", operator: "is_true" }))).toBe(false);
		expect(matchesCondition({ ...base, senderKnown: undefined }, cond({ field: "sender_known", operator: "is_true" }))).toBe(false);
		expect(matchesCondition({ from: "", to: [], cc: [], subject: "", body: "", hasAttachment: false }, cond({ field: "always", operator: "is_true" }))).toBe(true);
	});

	it("compares sizes and auth verdicts", () => {
		expect(parseRuleSize("500k")).toBe(500 * 1024);
		expect(parseRuleSize("1.5mb")).toBe(1.5 * 1024 * 1024);
		expect(parseRuleSize("big")).toBeNull();
		expect(matchesCondition(base, cond({ field: "size", operator: "greater_than", value: "500k" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "size", operator: "less_than", value: "500k" }))).toBe(false);
		expect(matchesCondition(base, cond({ field: "auth", operator: "equals", value: "pass" }))).toBe(true);
		expect(matchesCondition({ ...base, auth: undefined }, cond({ field: "auth", operator: "equals", value: "none" }))).toBe(true);
	});

	it("matches whole values with wildcards, each address on its own", () => {
		expect(wildcardMatch("billing@shop.example.com", "billing@*.example.com")).toBe(true);
		expect(wildcardMatch("billing@example.com", "billing@*.example.com")).toBe(false);
		expect(wildcardMatch("ab", "a?")).toBe(true);
		expect(wildcardMatch("abc", "a?")).toBe(false);
		expect(matchesCondition(base, cond({ field: "from", operator: "matches", value: "*@shop.*" }))).toBe(true);
		expect(
			matchesCondition({ ...base, to: ["a@x.com", "sales@acme.com"] }, cond({ field: "to", operator: "matches", value: "sales@*" })),
		).toBe(true);
		expect(matchesCondition(base, cond({ field: "subject", operator: "matches", value: "invoice * overdue" }))).toBe(true);
	});

	it("matches a domain and, with a leading dot, its subdomains", () => {
		expect(matchesCondition(base, cond({ field: "from", operator: "domain_is", value: "example.com" }))).toBe(false);
		expect(matchesCondition(base, cond({ field: "from", operator: "domain_is", value: ".example.com" }))).toBe(true);
		expect(matchesCondition(base, cond({ field: "delivered_to", operator: "domain_is", value: "acme.com" }))).toBe(true);
	});

	it("keeps what old rules meant", () => {
		const old = { from: "a@b.com", to: ["me@x.com"], cc: [], subject: "Receipt", body: "x", hasAttachment: true };
		expect(matchesCondition(old, cond({ field: "has_attachment", operator: "is_true" }))).toBe(true);
		expect(matchesCondition(old, cond({ field: "subject", operator: "is_true" }))).toBe(true);
		expect(matchesCondition(old, cond({ field: "subject", operator: "contains", value: "receipt" }))).toBe(true);
		expect(matchesCondition(old, cond({ field: "recipient", operator: "domain_is", value: "x.com" }))).toBe(true);
		expect(matchesRule(old, rule({ conditions: [] }))).toBe(false);
	});

	it("sees only the first RULE_BODY_LIMIT characters of the body", () => {
		const late = { ...base, body: `${"a".repeat(RULE_BODY_LIMIT)}needle` };
		expect(matchesCondition(late, cond({ field: "body", operator: "contains", value: "needle" }))).toBe(false);
	});
});

describe("rules: unless, triggers and jobs", () => {
	it("skips a rule when an unless condition matches", () => {
		const r = rule({ unless: [cond({ field: "is_list", operator: "is_true" })] });
		expect(matchesRule(base, r)).toBe(false);
		expect(matchesRule({ ...base, isList: false, headers: {} }, r)).toBe(true);
	});

	it("runs a reply_received rule only on replies to mail this mailbox sent", () => {
		const r = rule({ trigger: "reply_received" });
		expect(matchesRule(base, r)).toBe(true);
		expect(matchesRule({ ...base, replyToSent: false }, r)).toBe(false);
		expect(fieldsUsed([r]).has("reply_to_sent")).toBe(true);
		expect(fieldsUsed([rule({ enabled: false, trigger: "reply_received" })]).size).toBe(0);
	});

	it("runs an event rule only for its own event, and only to notify", () => {
		const sent = rule({ trigger: "sent", actions: [{ type: "notify", value: `con_${"a".repeat(24)}` }] });
		expect(matchesRule(base, sent)).toBe(false);
		expect(matchesRule({ ...base, event: "sent" }, sent)).toBe(true);
		expect(matchesRule({ ...base, event: "bounced" }, sent)).toBe(false);
		// Incoming-mail rules never run on an event.
		expect(matchesRule({ ...base, event: "sent" }, rule())).toBe(false);
		expect(matchesRule({ ...base, event: "opened" }, rule({ trigger: "reply_received" }))).toBe(false);
		expect(validateTriggerActions("bounced", [{ type: "notify" }])).toBeNull();
		expect(validateTriggerActions("bounced", [{ type: "archive" }])).toMatch(/can only notify/);
		expect(validateTriggerActions("received", [{ type: "archive" }])).toBeNull();
	});

	it("notifies through a connection, once per connection per message", () => {
		const con = `con_${"a".repeat(24)}`;
		expect(validateAction({ type: "notify", value: con })).toBeNull();
		expect(validateAction({ type: "notify", value: "con_xyz" })).toMatch(/connection id/);
		expect(validateAction({ type: "notify" })).toMatch(/needs a value/);
		const out = evaluateRules(
			[rule({ id: "r1", actions: [{ type: "notify", value: con }] }), rule({ id: "r2", actions: [{ type: "notify", value: con }] })],
			base,
		);
		expect(out.jobs).toEqual([{ type: "notify", target: con, ruleId: "r1" }]);
	});

	it("files with archive, mark_spam and mute_thread", () => {
		expect(evaluateRules([rule({ actions: [{ type: "archive" }] })], base).folder).toBe("archive");
		expect(evaluateRules([rule({ actions: [{ type: "mark_spam" }] })], base).folder).toBe("spam");
		expect(evaluateRules([rule({ actions: [{ type: "mute_thread" }] })], base).muteThread).toBe(true);
	});

	it("collects forwards and copies once each, at most five, to at most three addresses", () => {
		const forwards = ["a@x.com", "b@x.com", "c@x.com", "d@x.com"].map((v) => ({ type: "forward" as const, value: v }));
		const out = evaluateRules(
			[
				rule({ id: "r1", actions: [...forwards, { type: "forward", value: "A@x.com" }] }),
				rule({ id: "r2", sort_order: 1, actions: [{ type: "copy_to_mailbox", value: "ops@acme.com" }, { type: "copy_to_mailbox", value: "ops@acme.com" }] }),
				rule({ id: "r3", sort_order: 2, actions: [{ type: "copy_to_mailbox", value: "x1@acme.com" }, { type: "copy_to_mailbox", value: "x2@acme.com" }, { type: "copy_to_mailbox", value: "x3@acme.com" }] }),
			],
			base,
		);
		const targets = out.jobs.map((j) => `${j.type}:${j.target}`);
		expect(out.jobs.filter((j) => j.type === "forward")).toHaveLength(MAX_RULE_FORWARD_TARGETS);
		expect(out.jobs).toHaveLength(MAX_RULE_JOBS);
		expect(new Set(targets).size).toBe(targets.length);
		expect(out.jobs[0]).toEqual({ type: "forward", target: "a@x.com", ruleId: "r1" });
	});

	it("validates conditions and actions", () => {
		expect(validateCondition(cond({ field: "spam", operator: "contains", value: "x" }))).toMatch(/is_true/);
		expect(validateCondition(cond({ field: "size", operator: "greater_than", value: "lots" }))).toMatch(/bytes/);
		expect(validateCondition(cond({ field: "header", operator: "exists" }))).toMatch(/header's name/);
		expect(validateCondition(cond({ field: "header", name: "X-Priority", operator: "exists" }))).toBeNull();
		expect(validateCondition(cond({ field: "body", operator: "matches", value: "*x*" }))).toMatch(/contains/);
		expect(validateCondition(cond({ field: "subject", operator: "domain_is", value: "x.com" }))).toMatch(/address/);
		expect(validateCondition(cond({ field: "auth", operator: "equals", value: "maybe" }))).toMatch(/pass, fail or none/);
		expect(validateCondition(cond({ field: "subject", operator: "contains", value: "x" }))).toBeNull();
		expect(validateCondition(cond({ field: "spam", operator: "is_true", value: "false" }))).toMatch(/takes no value/);
		expect(validateCondition(cond({ field: "header", name: "X-Test", operator: "exists", value: "x" }))).toMatch(/takes no value/);
		expect(validateAction({ type: "forward", value: "not-an-address" })).toMatch(/email address/);
		expect(validateAction({ type: "forward", value: "a@b.co" })).toBeNull();
		expect(validateAction({ type: "set_priority", value: "urgent" })).toMatch(/high or low/);
	});

	it("describes the new conditions in plain words", () => {
		expect(describeCondition(cond({ field: "header", name: "X-Priority", operator: "exists" }))).toBe("Header X-Priority exists");
		expect(describeCondition(cond({ field: "automated", operator: "is_false" }))).toBe("Not: automated mail");
		expect(describeCondition(cond({ field: "always", operator: "is_true" }))).toBe("Every message");
	});
});

// ── Storage ─────────────────────────────────────────────────────────

function kvCtx() {
	const s = mailboxSqlite();
	const kv = new Map<string, unknown>();
	Object.assign(s.ctx.storage, {
		get: async (k: string) => kv.get(k),
		put: async (k: string, v: unknown) => void kv.set(k, v),
	});
	return { ...s, kv };
}

describe("rule storage", () => {
	it("keeps trigger and unless beside the rule, and drops them with it", () => {
		const { ctx, db } = kvCtx();
		const created = rulesStore.createRule(ctx, {
			name: "Replies from VIPs",
			trigger: "reply_received",
			conditions: [{ field: "from_domain", operator: "equals", value: "vip.com" }],
			unless: [{ field: "automated", operator: "is_true" }],
			actions: [{ type: "star" }],
		});
		expect(created).toMatchObject({ trigger: "reply_received", unless: [{ field: "automated", operator: "is_true" }] });
		const updated = rulesStore.updateRule(ctx, created.id, { unless: [] });
		expect(updated).toMatchObject({ trigger: "reply_received", unless: [] });
		expect(rulesStore.deleteRule(ctx, created.id)).toBe(true);
		expect(db.prepare("SELECT COUNT(*) AS n FROM rule_meta").get()).toEqual({ n: 0 });
	});

	it("reads a rule written before the side table as a received rule with no unless", () => {
		const { ctx, db } = kvCtx();
		db.prepare(
			`INSERT INTO rules (id, name, enabled, sort_order, match_type, conditions, actions, stop_processing)
			 VALUES ('old', 'Old', 1, 0, 'all', '[{"field":"subject","operator":"contains","value":"x"}]', '[{"type":"star"}]', 0)`,
		).run();
		expect(rulesStore.getRule(ctx, "old")).toMatchObject({ trigger: "received", unless: [], enabled: true });
	});

	it("refuses malformed clauses and too many body or header conditions", () => {
		const { ctx } = kvCtx();
		expect(() =>
			rulesStore.createRule(ctx, { name: "x", conditions: [{ field: "spam", operator: "contains", value: "x" }], actions: [{ type: "star" }] }),
		).toThrow(/is_true/);
		for (let i = 0; i < 5; i++) {
			rulesStore.createRule(ctx, {
				name: `b${i}`,
				conditions: Array.from({ length: 5 }, (_, j) => ({ field: "body" as const, operator: "contains" as const, value: `w${i}${j}` })),
				actions: [{ type: "star" }],
			});
		}
		expect(() =>
			rulesStore.createRule(ctx, { name: "one more", conditions: [{ field: "header", name: "X-A", operator: "exists" }], actions: [{ type: "star" }] }),
		).toThrow(/at most 25/);
	});

	it("keeps the last 200 matches and lists a rule's newest first", () => {
		const { ctx } = kvCtx();
		for (let i = 0; i < 205; i++) {
			rulesStore.recordRuleRuns(ctx, [{ ruleId: i % 2 ? "odd" : "even", actions: ["star"] }], { id: `m${i}`, subject: `S${i}`, sender: "a@b.com" }, T0 + i);
		}
		const even = rulesStore.listRuleRuns(ctx, "even", 200);
		const odd = rulesStore.listRuleRuns(ctx, "odd", 200);
		expect(even.length + odd.length).toBe(rulesStore.RULE_RUNS_KEPT);
		expect(even[0]).toMatchObject({ emailId: "m204", subject: "S204", actions: ["star"] });
	});
});

describe("forward addresses", () => {
	it("waits for confirmation, confirms by token once, and refuses an expired or wrong token", async () => {
		const { ctx } = kvCtx();
		const asked = await forwardStore.requestForwardAddress(ctx, " Bob@Example.com ", "owner@acme.com", T0);
		expect(asked).toMatchObject({ address: "bob@example.com", status: "pending" });
		expect(forwardStore.isForwardVerified(ctx, "bob@example.com")).toBe(false);
		expect(await forwardStore.forwardAddressForToken(ctx, asked.token!, T0)).toBe("bob@example.com");
		expect(await forwardStore.confirmForwardAddress(ctx, "0".repeat(64), T0)).toBeNull();
		expect(await forwardStore.confirmForwardAddress(ctx, asked.token!, T0 + MIN)).toBe("bob@example.com");
		expect(forwardStore.isForwardVerified(ctx, "BOB@example.com")).toBe(true);
		expect(await forwardStore.confirmForwardAddress(ctx, asked.token!, T0 + MIN)).toBeNull();
		// Asking again for a confirmed address sends nothing.
		expect((await forwardStore.requestForwardAddress(ctx, "bob@example.com", null, T0)).token).toBeNull();

		const late = await forwardStore.requestForwardAddress(ctx, "carol@example.com", null, T0);
		expect(await forwardStore.confirmForwardAddress(ctx, late.token!, T0 + FORWARD_CONFIRM_TTL_MS + 1)).toBeNull();
		expect(forwardStore.listForwardAddresses(ctx).map((a) => [a.address, a.status, a.source])).toEqual([
			["bob@example.com", "verified", "added"],
			["carol@example.com", "pending", "added"],
		]);
		expect(forwardStore.removeForwardAddress(ctx, "carol@example.com")).toBe(true);
	});

	it("refuses a non-address and more than the limit", async () => {
		const { ctx } = kvCtx();
		await expect(forwardStore.requestForwardAddress(ctx, "nope", null, T0)).rejects.toThrow(/Not an email address/);
		for (let i = 0; i < MAX_FORWARD_ADDRESSES; i++) await forwardStore.requestForwardAddress(ctx, `a${i}@x.com`, null, T0);
		await expect(forwardStore.requestForwardAddress(ctx, "one@more.com", null, T0)).rejects.toThrow(/at most/);
		expect(normalizeForwardAddress("A <a@b.com>")).toBeNull();
	});

	it("keeps the forward from settings once, as confirmed, and only once", async () => {
		const { ctx } = kvCtx();
		expect(await forwardStore.grandfatherForward(ctx, "Old@Example.com", T0)).toBe("old@example.com");
		expect(forwardStore.listForwardAddresses(ctx)[0]).toMatchObject({ address: "old@example.com", status: "verified", source: "grandfathered" });
		// A later address is not kept the same way.
		expect(await forwardStore.grandfatherForward(ctx, "new@example.com", T0)).toBeNull();
		expect(forwardStore.isForwardVerified(ctx, "new@example.com")).toBe(false);
	});

	it("marks the mailbox done even when it had no forward, so a later one must confirm", async () => {
		const { ctx } = kvCtx();
		expect(await forwardStore.grandfatherForward(ctx, null, T0)).toBeNull();
		expect(await forwardStore.grandfatherForward(ctx, "later@example.com", T0)).toBeNull();
		expect(forwardStore.listForwardAddresses(ctx)).toEqual([]);
	});
});

describe("rule jobs", () => {
	it("records one job per message and target, then claims, retries with backoff and gives up", () => {
		const { ctx } = kvCtx();
		expect(jobs.writeJobs(ctx, "m1", [{ kind: "forward", target: "a@x.com", ruleId: "r1" }], T0)).toBe(1);
		expect(jobs.writeJobs(ctx, "m1", [{ kind: "forward", target: "a@x.com", ruleId: "r1" }], T0)).toBe(0);
		let [job] = jobs.claimDueJobs(ctx, T0);
		expect(job).toMatchObject({ id: "m1:forward:a@x.com", status: "running", attempts: 1 });
		expect(jobs.claimDueJobs(ctx, T0)).toEqual([]);
		expect(jobs.finishJob(ctx, job, { outcome: "retry", error: "503" }, T0)).toBe("pending");
		expect(jobs.nextJobAt(ctx)).toBe(T0 + jobs.JOB_RETRY_MS[0]);
		expect(jobs.claimDueJobs(ctx, T0 + 1)).toEqual([]);
		for (let i = 2; i <= jobs.JOB_MAX_ATTEMPTS; i++) {
			[job] = jobs.claimDueJobs(ctx, T0 + 24 * 60 * MIN * i);
			expect(job.attempts).toBe(i);
			jobs.finishJob(ctx, job, { outcome: "retry" }, T0 + 24 * 60 * MIN * i);
		}
		expect(jobs.jobsForEmail(ctx, "m1")[0]).toMatchObject({ status: "failed" });
		expect(jobs.nextJobAt(ctx)).toBeNull();
	});

	it("picks a job up again when its runner died", () => {
		const { ctx } = kvCtx();
		jobs.writeJobs(ctx, "m2", [{ kind: "forward", target: "b@x.com", ruleId: null }], T0);
		jobs.claimDueJobs(ctx, T0);
		expect(jobs.claimDueJobs(ctx, T0 + MIN)).toEqual([]);
		expect(jobs.nextJobAt(ctx)).toBe(T0 + jobs.JOB_STALE_RUNNING_MS);
		expect(jobs.claimDueJobs(ctx, T0 + jobs.JOB_STALE_RUNNING_MS)).toHaveLength(1);
	});

	it("keeps finished jobs a week", () => {
		const { ctx } = kvCtx();
		jobs.writeJobs(ctx, "m3", [{ kind: "forward", target: "c@x.com", ruleId: null }], T0);
		const [job] = jobs.claimDueJobs(ctx, T0);
		jobs.finishJob(ctx, job, { outcome: "skipped", error: "forward address not confirmed" }, T0);
		jobs.pruneJobs(ctx, T0 + jobs.JOB_KEEP_MS - 1);
		expect(jobs.jobsForEmail(ctx, "m3")).toHaveLength(1);
		jobs.pruneJobs(ctx, T0 + jobs.JOB_KEEP_MS + 1);
		expect(jobs.jobsForEmail(ctx, "m3")).toHaveLength(0);
	});
});

// ── Rules over stored mail ──────────────────────────────────────────

describe("preview and test", () => {
	function seeded() {
		const s = kvCtx();
		s.db.prepare(`INSERT INTO emails (id, folder_id, thread_id, subject, sender, recipient, date, body, message_id) VALUES ('sent1', 'sent', 't1', 'Quote', 'support@acme.com', 'jo@shop.example.com', '2026-12-18T10:00:00Z', 'x', 'q1@acme.com')`).run();
		s.insert({ id: "reply", subject: "Re: Quote", sender: "jo@shop.example.com", raw_headers: [{ key: "In-Reply-To", value: "<q1@acme.com>" }] });
		s.db.prepare(`UPDATE emails SET in_reply_to = 'q1@acme.com' WHERE id = 'reply'`).run();
		s.insert({ id: "news", subject: "Big sale", sender: "news@shop.example.com", raw_headers: [{ key: "List-Id", value: "<news.shop.example.com>" }] });
		return s;
	}

	it("knows a reply to mail this mailbox sent", () => {
		const { ctx } = seeded();
		expect(isReplyToSent(ctx, ["<q1@acme.com>"])).toBe(true);
		expect(isReplyToSent(ctx, ["other@acme.com"])).toBe(false);
		expect(isReplyToSent(ctx, [])).toBe(false);
	});

	it("previews an unsaved rule on recent mail without changing it", () => {
		const { ctx, db } = seeded();
		const preview = previewRule(ctx, rule({ conditions: [cond({ field: "is_list", operator: "is_true" })], actions: [{ type: "archive" }] }), "support@acme.com");
		expect(preview.scanned).toBe(2);
		expect(preview.matches.map((m) => m.emailId)).toEqual(["news"]);
		expect(preview.matches[0].outcome.folder).toBe("archive");
		expect(db.prepare("SELECT folder_id FROM emails WHERE id = 'news'").get()).toEqual({ folder_id: "inbox" });
		// A forward delivery would refuse (mail in Spam) is not promised.
		db.prepare("UPDATE emails SET folder_id = 'spam' WHERE id = 'news'").run();
		const fwd = previewRule(ctx, rule({ conditions: [cond({ field: "is_list", operator: "is_true" })], actions: [{ type: "forward", value: "me@x.com" }] }), "support@acme.com");
		expect(fwd.matches[0].outcome.jobs).toEqual([]);
		db.prepare("UPDATE emails SET folder_id = 'inbox' WHERE id = 'news'").run();
		// Delivery files the message before it opens tickets, so a rule that bins it opens none.
		db.prepare("UPDATE emails SET folder_id = 'inbox' WHERE id = 'news'").run();
		const connection = `con_${"a".repeat(24)}`;
		const onList = [cond({ field: "is_list", operator: "is_true" })];
		const jobsOf = (actions: Rule["actions"]) =>
			previewRule(ctx, rule({ conditions: onList, actions }), "support@acme.com").matches.flatMap((m) => m.outcome.jobs.map((j) => j.type));
		expect(jobsOf([{ type: "notify", value: connection }])).toEqual(["notify"]);
		expect(jobsOf([{ type: "trash" }, { type: "notify", value: connection }])).toEqual([]);

		const replies = previewRule(ctx, rule({ trigger: "reply_received" }), "support@acme.com");
		expect(replies.matches.map((m) => m.emailId)).toEqual(["reply"]);
	});

	it("explains a saved rule condition by condition", () => {
		const { ctx } = seeded();
		const saved = rulesStore.createRule(ctx, {
			name: "News",
			conditions: [{ field: "from_domain", operator: "equals", value: "shop.example.com" }],
			unless: [{ field: "is_list", operator: "is_true" }],
			actions: [{ type: "star" }],
		});
		const result = testRule(ctx, rulesStore.getRule(ctx, saved.id)!, "news", "support@acme.com");
		expect(result).toMatchObject({
			matched: false,
			triggerMatched: true,
			conditions: [{ matched: true }],
			unless: [{ matched: true }],
			outcome: null,
		});
		expect(testRule(ctx, rulesStore.getRule(ctx, saved.id)!, "nope", null)).toBeNull();
	});
});

// ── Targets, notices and the confirmation page ──────────────────────

describe("rule targets", () => {
	const env = (verified: string[], mailboxes: string[]) =>
		({
			MAILBOX: {
				idFromName: (n: string) => n,
				get: () => ({ isForwardVerified: async (a: string) => verified.includes(a) }),
			},
			BUCKET: { head: async (k: string) => (mailboxes.some((m) => k === `mailboxes/${m}.json`) ? {} : null) },
		}) as never;

	it("needs a confirmed forward address, and another mailbox the caller can read", async () => {
		const e = env(["ok@x.com"], ["support@acme.com", "ops@acme.com", "secret@acme.com"]);
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "forward", value: "ok@x.com" }], null)).toBeNull();
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "forward", value: "evil@x.com" }], null)).toMatch(/not a confirmed forward/);
		const canRead = (m: string) => m === "ops@acme.com";
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "copy_to_mailbox", value: "ops@acme.com" }], canRead)).toBeNull();
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "copy_to_mailbox", value: "secret@acme.com" }], canRead)).toMatch(/can read/);
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "copy_to_mailbox", value: "support@acme.com" }], () => true)).toMatch(/another mailbox/);
		expect(await ruleTargetError(e, "support@acme.com", [{ type: "copy_to_mailbox", value: "ops@acme.com" }], null)).toMatch(/can read/);
	});
});

describe("forward notices", () => {
	it("words the one-time notice for a forward kept from before", () => {
		const n = buildForwardNotice({ kind: "grandfathered", mailbox: "sales@acme.com", target: "me@gmail.com", url: "https://mail.acme.com/mail/sales%40acme.com/settings/general" });
		expect(n.subject).toBe("Forwarding is on for sales@acme.com");
		expect(n.text).toContain("Mail sent to sales@acme.com is forwarded to me@gmail.com.");
		expect(n.text).toContain("keeps working as before");
		expect(n.text).toContain("If you didn't set this up, turn forwarding off in this mailbox's settings: https://mail.acme.com/");
		expect(n.html).not.toContain("<script");
	});

	it("words the added and confirmed notices, and escapes what it quotes", () => {
		expect(buildForwardNotice({ kind: "added", mailbox: "a@x.com", target: "b@y.com", url: null }).text).toContain(
			"Nothing is forwarded until that address confirms.",
		);
		expect(buildForwardNotice({ kind: "confirmed", mailbox: "a@x.com", target: "b@y.com", url: null }).text).toContain("b@y.com confirmed.");
		const c = buildForwardConfirmation({ mailbox: "a@x.com", target: "b@y.com", url: forwardConfirmUrl("https://m.x.com/", "a@x.com", "f".repeat(64)) });
		expect(c.text).toContain("https://m.x.com/forward-confirm/a%40x.com/ffff");
		expect(buildForwardNotice({ kind: "added", mailbox: "<b>@x.com", target: "t@y.com", url: null }).html).toContain("&lt;b&gt;");
	});
});

describe("forward confirmation page", () => {
	function envWith(state: { pending: Map<string, string>; confirmed: string[] }) {
		return {
			BUCKET: { head: async (k: string) => (k === "mailboxes/sales@acme.com.json" ? {} : null) },
			MAILBOX: {
				idFromName: (n: string) => n,
				get: () => ({
					forwardAddressForToken: async (t: string) => state.pending.get(t) ?? null,
					confirmForwardAddress: async (t: string) => {
						const a = state.pending.get(t) ?? null;
						if (a) {
							state.pending.delete(t);
							state.confirmed.push(a);
						}
						return a;
					},
				}),
			},
		} as never;
	}
	const token = "a".repeat(64);

	it("shows a button on GET and changes nothing", async () => {
		const state = { pending: new Map([[token, "me@gmail.com"]]), confirmed: [] as string[] };
		const res = await handleForwardConfirmPage("sales@acme.com", token, envWith(state));
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain('<form method="post">');
		expect(html).toContain("me@gmail.com");
		expect(state.confirmed).toEqual([]);
	});

	it("confirms on POST and tells the mailbox's people in the background", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const state = { pending: new Map([[token, "me@gmail.com"]]), confirmed: [] as string[] };
		const waits: Promise<unknown>[] = [];
		const res = await handleForwardConfirmPost("sales@acme.com", token, envWith(state), (p) => void waits.push(p));
		expect(res.status).toBe(200);
		expect(state.confirmed).toEqual(["me@gmail.com"]);
		expect(waits).toHaveLength(1);
	});

	it("says the link is not valid for a bad token, an unknown mailbox, or a used link", async () => {
		const state = { pending: new Map<string, string>(), confirmed: [] as string[] };
		expect((await handleForwardConfirmPage("sales@acme.com", "short", envWith(state))).status).toBe(404);
		expect((await handleForwardConfirmPage("nobody@acme.com", token, envWith(state))).status).toBe(404);
		expect((await handleForwardConfirmPost("sales@acme.com", token, envWith(state), () => {})).status).toBe(404);
	});
});

describe("the one-time notice for a kept forward", () => {
	function kv2() {
		const s = mailboxSqlite();
		const kv = new Map<string, unknown>();
		Object.assign(s.ctx.storage, { get: async (k: string) => kv.get(k), put: async (k: string, v: unknown) => void kv.set(k, v) });
		return { ...s, kv };
	}

	it("names the kept forward once someone received it", async () => {
		const { ctx } = kv2();
		await forwardStore.grandfatherForward(ctx, "old@example.com", T0);
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", T0)).toBe("old@example.com");
		// A second message while the first notice is going out claims nothing.
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", T0 + MIN)).toBeNull();
		await forwardStore.settleGrandfatherNotice(ctx, true);
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", T0 + forwardStore.GRANDFATHER_NOTICE_RETRY_MS)).toBeNull();
	});

	it("still names a forward that 1.27.0 kept without telling anyone", async () => {
		const { ctx, kv } = kv2();
		await forwardStore.grandfatherForward(ctx, "old@example.com", T0);
		// 1.27.0 set the kept flag and sent nothing; the notice flag is unset.
		expect(kv.has(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(false);
		await forwardStore.grandfatherForward(ctx, "new@example.com", T0 + MIN);
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", T0 + MIN)).toBe("old@example.com");
	});

	it("tries again later when nobody received it, and stops after a few tries", async () => {
		const { ctx, kv } = kv2();
		await forwardStore.grandfatherForward(ctx, "old@example.com", T0);
		let now = T0;
		for (let i = 1; i <= forwardStore.GRANDFATHER_NOTICE_MAX_TRIES; i++) {
			expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now)).toBe("old@example.com");
			await forwardStore.settleGrandfatherNotice(ctx, false);
			expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now + forwardStore.GRANDFATHER_NOTICE_RETRY_MS - 1)).toBeNull();
			now += forwardStore.GRANDFATHER_NOTICE_RETRY_MS;
		}
		expect(kv.get(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(true);
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now)).toBeNull();
	});

	it("does not count the last try as done before it reports back", async () => {
		const { ctx, kv } = kv2();
		await forwardStore.grandfatherForward(ctx, "old@example.com", T0);
		let now = T0;
		for (let i = 1; i < forwardStore.GRANDFATHER_NOTICE_MAX_TRIES; i++) {
			await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now);
			await forwardStore.settleGrandfatherNotice(ctx, false);
			now += forwardStore.GRANDFATHER_NOTICE_RETRY_MS;
		}
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now)).toBe("old@example.com");
		expect(kv.get(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).not.toBe(true);
		// The last try never reported back (the Worker stopped): the next claim gives up.
		expect(await forwardStore.claimGrandfatherNotice(ctx, "old@example.com", now + forwardStore.GRANDFATHER_NOTICE_RETRY_MS)).toBeNull();
		expect(kv.get(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(true);
	});

	it("waits while the mailbox forwards somewhere other than the kept address", async () => {
		const { ctx, kv } = kv2();
		await forwardStore.grandfatherForward(ctx, "old@example.com", T0);
		// Settings moved forwarding to a new address: the notice would name one mail no longer goes to.
		expect(await forwardStore.claimGrandfatherNotice(ctx, "new@example.com", T0)).toBeNull();
		expect(kv.has(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(false);
		// Moved back: now it is true again.
		expect(await forwardStore.claimGrandfatherNotice(ctx, "Old@Example.com", T0 + MIN)).toBe("old@example.com");
	});

	it("sends nothing for a mailbox that had no forward, and waits for an unchecked one", async () => {
		const unchecked = kv2();
		expect(await forwardStore.claimGrandfatherNotice(unchecked.ctx, "old@example.com", T0)).toBeNull();
		expect(unchecked.kv.has(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(false);
		const none = kv2();
		await forwardStore.grandfatherForward(none.ctx, null, T0);
		expect(await forwardStore.claimGrandfatherNotice(none.ctx, null, T0)).toBeNull();
		expect(none.kv.get(forwardStore.FORWARD_GRANDFATHER_NOTICED_KEY)).toBe(true);
	});

	it("reports whether anyone received the notice", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const outcomes: boolean[] = [];
		const settle = async (d: boolean) => void outcomes.push(d);
		const env = {} as never;
		await notifyGrandfatheredForward(env, { mailbox: "sales@acme.com", target: "old@example.com" }, settle, {
			recipients: async () => [],
			origin: null,
		});
		await notifyGrandfatheredForward(env, { mailbox: "sales@acme.com", target: "old@example.com" }, settle, {
			recipients: async () => ["admin@acme.com"],
			origin: null,
			push: async () => {
				throw new Error("push down");
			},
		});
		await notifyGrandfatheredForward(env, { mailbox: "sales@acme.com", target: "old@example.com" }, settle, {
			recipients: async () => ["admin@acme.com"],
			origin: null,
			push: (async () => ({ sent: 1 })) as never,
		});
		expect(outcomes).toEqual([false, false, true]);
	});
});
