/**
 * Phase 1b of the automation design: the vacation reply's audiences and RFC
 * rules, rule template replies, and the `message.reply_received` event.
 */

import { describe, expect, it, vi } from "vitest";
import { decideAutoReply, isSystemSender, type AutoReplyContext } from "../shared/auto-reply";
import { evaluateRules, validateAction, type Rule } from "../shared/rules";
import { hooksWantInbound, hooksWantLedger, hooksWantReply, type AutomationGate } from "../shared/automation-gate";
import { inboundEventType, replyEventId } from "../shared/webhooks";
import { parseStoredMailboxSettings } from "../shared/mailbox-settings";
import * as rulesStore from "../workers/durableObject/rules";
import { flushOutbox, writeOutboxRow } from "../workers/durableObject/webhook-events";
import type { EnqueueInput } from "../workers/lib/webhooks-store";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const headers = (h: Record<string, string>) => ({
	headerKeys: Object.keys(h),
	header: (k: string) => h[k],
});

function ctx(over: Partial<AutoReplyContext> = {}): AutoReplyContext {
	return {
		settings: { enabled: true, message: "I'm away until Monday." },
		mailboxId: "me@acme.com",
		sender: "jo@client.com",
		...headers({}),
		localMailboxes: ["me@acme.com", "ops@acme.com"],
		envelopeSender: "jo@client.com",
		recipients: ["me@acme.com"],
		ownAddresses: ["me@acme.com"],
		senderKnown: true,
		ownDomains: ["acme.com"],
		...over,
	};
}

describe("vacation reply, RFC rules", () => {
	it("answers a direct, human message at the envelope sender", () => {
		expect(decideAutoReply(ctx())).toMatchObject({ target: "jo@client.com", message: "I'm away until Monday." });
	});

	it("never answers mail systems or list managers", () => {
		for (const sender of ["MAILER-DAEMON@x.com", "postmaster@x.com", "owner-list@x.com", "list-request@x.com", "no-reply@x.com", "noreply@x.com"]) {
			expect(isSystemSender(sender)).toBe(true);
			expect(decideAutoReply(ctx({ sender, envelopeSender: sender })).skip).toBe("system_sender");
		}
		expect(isSystemSender("noreen@x.com")).toBe(false);
	});

	it("does not answer a Bcc copy, but does answer mail to its alias", () => {
		expect(decideAutoReply(ctx({ recipients: ["team@acme.com"] })).skip).toBe("not_direct");
		expect(decideAutoReply(ctx({ recipients: ["Sales <sales@acme.com>"], ownAddresses: ["me@acme.com", "sales@acme.com"] })).target).toBe(
			"jo@client.com",
		);
	});

	it("answers the envelope sender in the same organisation, and skips a bulk sender's bounce address", () => {
		expect(decideAutoReply(ctx({ envelopeSender: "bounces@mail.client.com" })).target).toBe("bounces@mail.client.com");
		expect(decideAutoReply(ctx({ envelopeSender: "bounce-123@esp-mailer.net" })).skip).toBe("envelope_mismatch");
		expect(decideAutoReply(ctx({ envelopeSender: "" })).skip).toBe("no_reply_address");
		// No envelope known (an older caller): Reply-To, as before.
		expect(decideAutoReply(ctx({ envelopeSender: undefined, ...headers({ "reply-to": "Desk <desk@client.com>" }) })).target).toBe("desk@client.com");
	});

	it("keeps to its audience, and the older known-senders switch still means known", () => {
		expect(decideAutoReply(ctx({ settings: { enabled: true, message: "x", audience: "known" }, senderKnown: false })).skip).toBe("audience");
		expect(decideAutoReply(ctx({ settings: { enabled: true, message: "x", knownSendersOnly: true }, senderKnown: false })).skip).toBe("audience");
		expect(decideAutoReply(ctx({ settings: { enabled: true, message: "x", audience: "internal" } })).skip).toBe("audience");
		expect(
			decideAutoReply(ctx({ settings: { enabled: true, message: "x", audience: "internal" }, sender: "kim@acme.com", envelopeSender: "kim@acme.com" })).target,
		).toBe("kim@acme.com");
	});

	it("sends the internal message to people at its own domains", () => {
		const settings = { enabled: true, message: "Out until Monday.", internalMessage: "Ping Sam for anything urgent." };
		expect(decideAutoReply(ctx({ settings, sender: "kim@eu.acme.com", envelopeSender: "kim@eu.acme.com" })).message).toBe(
			"Ping Sam for anything urgent.",
		);
		expect(decideAutoReply(ctx({ settings })).message).toBe("Out until Monday.");
	});

	it("reads the new settings and fills them in for an older mailbox", () => {
		expect(parseStoredMailboxSettings({ autoReply: { enabled: true, message: "x" } }).autoReply).toMatchObject({
			audience: "everyone",
			internalMessage: "",
		});
		expect(parseStoredMailboxSettings({ autoReply: { audience: "bogus" } }).autoReply.audience).toBe("everyone");
	});
});

describe("rule template replies", () => {
	const rule = (id: string, template: string, order = 0): Rule => ({
		id,
		name: id,
		enabled: true,
		sort_order: order,
		match_type: "all",
		conditions: [{ field: "always", operator: "is_true" }],
		actions: [{ type: "reply_with_template", value: template }],
		stop_processing: false,
	});

	it("keeps only the first template a rule asks for", () => {
		const out = evaluateRules([rule("a", "Support-Ack"), rule("b", "other", 1)], { from: "x@y.com", to: [], cc: [], subject: "", body: "", hasAttachment: false });
		expect(out.reply).toEqual({ ruleId: "a", template: "support-ack" });
	});

	it("needs a template slug", () => {
		expect(validateAction({ type: "reply_with_template", value: "support-ack" })).toBeNull();
		expect(validateAction({ type: "reply_with_template", value: "Not a slug!" })).toMatch(/slug/);
		expect(validateAction({ type: "reply_with_template" })).toMatch(/needs a value/);
	});

	it("answers each sender once per rule per day", () => {
		const { ctx: c } = mailboxSqlite();
		const t0 = Date.UTC(2026, 11, 19);
		expect(rulesStore.claimRuleReply(c, "r1", "Jo@Client.com", t0)).toBe(true);
		expect(rulesStore.claimRuleReply(c, "r1", "jo@client.com", t0 + 60_000)).toBe(false);
		expect(rulesStore.claimRuleReply(c, "r2", "jo@client.com", t0 + 60_000)).toBe(true);
		expect(rulesStore.claimRuleReply(c, "r1", "jo@client.com", t0 + rulesStore.RULE_REPLY_COOLDOWN_MS)).toBe(true);
		// A refused send gives the claim back.
		rulesStore.releaseRuleReply(c, "r1", "jo@client.com");
		expect(rulesStore.claimRuleReply(c, "r1", "jo@client.com", t0 + rulesStore.RULE_REPLY_COOLDOWN_MS + 1)).toBe(true);
	});
});

describe("message.reply_received", () => {
	const gate = (webhookTypes: AutomationGate["webhookTypes"]): AutomationGate => ({
		v: 1,
		lineage: "L",
		epoch: 1,
		webhookTypes,
		streamUntil: 0,
		inboundSince: 0,
		webhookLedgerSince: 0,
		streamSince: 0,
	});

	it("opens the inbound gate, and deployment-level types do not open the ledger", () => {
		expect(hooksWantInbound(gate(["message.reply_received"]))).toBe(true);
		expect(hooksWantReply(gate(["message.reply_received"]))).toBe(true);
		expect(hooksWantReply(gate(["message.received"]))).toBe(false);
		expect(hooksWantLedger(gate(["usage.budget_exceeded", "deliverability.warning"]))).toBe(false);
		expect(hooksWantLedger(gate(["message.bounced"]))).toBe(true);
	});

	it("shares the received event's id, with its own prefix", () => {
		const recv = `evt_recv_${"a".repeat(32)}`;
		expect(replyEventId(recv)).toBe(`evt_reply_${"a".repeat(32)}`);
		expect(inboundEventType(replyEventId(recv))).toBe("message.reply_received");
		expect(inboundEventType(recv)).toBe("message.received");
	});

	it("is sent from the outbox with its own type", async () => {
		const { ctx: c, insert } = mailboxSqlite();
		insert({ id: "m1", subject: "Re: Quote" });
		const recv = `evt_recv_${"b".repeat(32)}`;
		const base = { mailbox: "support@acme.com", deliveredTo: "support@acme.com", via: "direct" as const };
		writeOutboxRow(c, "m1", { ...base, eventId: recv }, 1);
		writeOutboxRow(c, "m1", { ...base, eventId: replyEventId(recv) }, 1);
		const enqueue = vi.fn(async (events: EnqueueInput[]) => ({ queued: events.length }));
		await flushOutbox(c, { hooks: { enqueue, wantedTypes: async () => [] }, stream: null }, { readyBefore: 10 });
		const sent = enqueue.mock.calls[0][0];
		expect(sent.map((e) => e.type)).toEqual(["message.received", "message.reply_received"]);
		expect(JSON.parse(sent[1].payload)).toMatchObject({ id: replyEventId(recv), type: "message.reply_received", data: { id: "m1" } });
	});
});
