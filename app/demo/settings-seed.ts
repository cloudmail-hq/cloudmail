/**
 * What the demo's settings pages show beyond the recorded snapshot: rules,
 * chat and ticket connections, webhooks, an agent inbox, groups, teammates and
 * the rest a team that has used cloudmail for a while would have.
 *
 * Every person, company and address is fictional and on a `.example` domain,
 * and every credential hint is made up: nothing here connects to anything.
 */

import type { AdapterType, Connection } from "../../shared/adapters";
import type { AgentInboxView } from "../../shared/agent-inboxes";
import type { ForwardAddress } from "../../shared/forward-addresses";
import type { Rule } from "../../shared/rules";
import type { Suppression } from "../../shared/suppressions";
import type { WebhookEventType } from "../../shared/webhooks";
import type { NotifyDelivery, Ticket } from "../services/integrations-api";
import type { WebhookDelivery, WebhookEndpoint } from "../services/webhooks-api";
import type { DemoStore, Row } from "./store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MAYA = "maya@northwind.example";
const SUPPORT = "support@northwind.example";
const SALES = "sales@northwind.example";
const LABS = "team@northwindlabs.example";

/** The adapters this deployment has installed. The rest are offered. */
export const INSTALLED_ADAPTERS: readonly AdapterType[] = ["slack", "github"];
const SLACK = "con_5d1f0a7c2b9e4683af10c6d2";
const GITHUB = "con_b83e64d10f7a4c25981e3fa7";

type RuleSeed = Omit<Rule, "id" | "enabled" | "sort_order" | "match_type" | "stop_processing"> & Partial<Rule>;

export function seedSettings(store: DemoStore, now: number): void {
	const iso = (ago: number) => new Date(now - ago).toISOString();
	const label = (mailbox: string, name: string) => String(store.box(mailbox).labels.find((l) => l.name === name)?.id ?? "");
	const rules = (mailbox: string, list: RuleSeed[]) => {
		store.box(mailbox).extra.rules = list.map((r, i) => ({
			id: `rule-${mailbox.split("@")[0]}-${i + 1}`,
			enabled: true,
			sort_order: i,
			match_type: "all",
			stop_processing: false,
			...r,
		}));
	};

	rules(MAYA, [
		{ name: "Invoices to Receipts", match_type: "any", conditions: [{ field: "from", operator: "domain_is", value: "ledgerly.example" }, { field: "subject", operator: "contains", value: "cloud usage" }], actions: [{ type: "apply_label", value: label(MAYA, "Finance") }] },
		{ name: "Star anything from the board", conditions: [{ field: "from", operator: "domain_is", value: "langventures.example" }], actions: [{ type: "star" }, { type: "set_priority", value: "high" }] },
		{ name: "Newsletters skip the inbox", conditions: [{ field: "from", operator: "domain_is", value: "reliabilitybrief.example" }], actions: [{ type: "mark_read" }, { type: "archive" }] },
	]);
	rules(SUPPORT, [
		{ name: "Late alerts are urgent", match_type: "any", conditions: [{ field: "subject", operator: "contains", value: "alert" }, { field: "body", operator: "contains", value: "on call" }], unless: [{ field: "automated", operator: "is_true" }], actions: [{ type: "apply_label", value: label(SUPPORT, "Urgent") }, { type: "notify", value: SLACK }] },
		{ name: "Bugs open a GitHub issue", match_type: "any", conditions: [{ field: "subject", operator: "contains", value: "webhook" }, { field: "subject", operator: "contains", value: "broken" }], actions: [{ type: "create_ticket", value: GITHUB }] },
		{ name: "Billing questions", match_type: "any", conditions: [{ field: "subject", operator: "contains", value: "invoice" }, { field: "subject", operator: "contains", value: "charged" }], actions: [{ type: "apply_label", value: label(SUPPORT, "Billing") }] },
	]);
	rules(SALES, [
		{ name: "New demo requests to Slack", conditions: [{ field: "subject", operator: "contains", value: "demo" }], actions: [{ type: "notify", value: SLACK }, { type: "apply_label", value: label(SALES, "Leads") }] },
		{ name: "Tell me when a quote bounces", trigger: "bounced", conditions: [{ field: "always", operator: "is_true" }], actions: [{ type: "notify", value: SLACK }] },
	]);

	const row = (id: string, pattern: string, reason: string | null, ago: number) => ({ id, pattern, reason, created_at: iso(ago) });
	store.box(MAYA).extra["blocked-senders"] = [
		row("blk-1", "team@apexrank.example", "Spam", 9 * DAY),
		row("blk-2", "@account-verify-desk.example", "Phishing", 6 * DAY),
	];
	store.box(MAYA).extra["allowed-senders"] = [
		row("alw-1", "@brightcup.example", null, 40 * DAY),
		row("alw-2", "@lumenhealth.example", null, 38 * DAY),
	];
	const signature = (id: string, name: string, html: string, is_default: boolean) => ({ id, name, body_html: html, is_default });
	store.box(MAYA).extra.signatures = [
		signature("sig-1", "Full", "<p>Maya Okafor<br>Co-founder and CEO, Northwind<br>+1 (555) 014-2290</p>", true),
		signature("sig-2", "Short", "<p>Maya</p>", false),
	];
	const forward = (address: string, status: ForwardAddress["status"], ago: number): ForwardAddress => ({
		address,
		status,
		source: "added",
		requestedAt: iso(ago),
		expiresAt: status === "pending" ? iso(ago - 7 * DAY) : null,
		verifiedAt: status === "verified" ? iso(ago - HOUR) : null,
		requestedBy: MAYA,
	});
	store.box(MAYA).extra["forward-addresses"] = [forward("bookkeeping@ledgerly.example", "verified", 50 * DAY), forward("assistant@holtadvisory.example", "pending", DAY)];
	store.box(SUPPORT).extra.aliases = { aliases: ["help@northwind.example", "billing@northwind.example"] };

	// ── integrations ────────────────────────────────────────────────
	const connection = (c: Pick<Connection, "id" | "adapter" | "name" | "mailboxes" | "secretHint" | "options">, ago: number): Connection => ({
		status: "active",
		pausedReason: null,
		createdBy: MAYA,
		createdAt: iso(ago),
		updatedAt: iso(ago),
		...c,
	});
	store.fixed["/api/v1/connections"] = [
		connection({ id: SLACK, adapter: "slack", name: "#support-urgent", mailboxes: [SUPPORT, SALES], secretHint: "…k9Qd", options: {} }, 33 * DAY),
		connection({ id: GITHUB, adapter: "github", name: "Northwind bugs", mailboxes: [SUPPORT], secretHint: "…x7Ha", options: { repo: "northwind/app" } }, 12 * DAY),
	];
	const notified = (id: string, subject: string, mailbox: string, ago: number): NotifyDelivery => ({ id, status: "sent", attempts: 1, subject, mailbox, lastStatus: 200, lastError: null, createdAt: iso(ago), updatedAt: iso(ago) });
	store.fixed[`/api/v1/connections/${SLACK}/deliveries`] = [
		notified("ntf-1", "SMS alerts arriving 10 minutes late", SUPPORT, 18 * MINUTE),
		notified("ntf-2", "Missed alerts during Saturday's outage (Lumen Health)", SUPPORT, 2 * DAY),
	];
	store.fixed[`/api/v1/connections/${GITHUB}/deliveries`] = [];
	const ticket = (id: string, n: number, subject: string, comments: number, ago: number): Ticket => ({
		id,
		state: "linked",
		remoteKey: `#${n}`,
		url: null,
		subject,
		mailbox: SUPPORT,
		deliveredTo: SUPPORT,
		lastError: null,
		comments: { sent: comments, pending: 0, failed: 0 },
		createdAt: iso(ago),
		updatedAt: iso(ago),
	});
	store.fixed[`/api/v1/connections/${GITHUB}/tickets`] = [
		ticket("tkt-1", 418, "Webhook signature check failing", 0, DAY),
		ticket("tkt-2", 411, "Quickstart link in the welcome email is broken", 1, 4 * DAY),
	];
	store.fixed[`/api/v1/connections/${SLACK}/tickets`] = [];

	// ── webhooks ────────────────────────────────────────────────────
	const hook = (id: string, name: string, url: string, events: WebhookEventType[], mailboxes: string[] | null, ago: number): WebhookEndpoint => ({
		id,
		name,
		url,
		events,
		mailboxes,
		enabled: true,
		disabledReason: null,
		pausedReason: null,
		pausedAt: null,
		secretHint: "…3fTz",
		createdBy: MAYA,
		createdAt: now - ago,
		updatedAt: now - ago,
		consecutiveFailures: 0,
		lastSuccessAt: now - 18 * MINUTE,
		lastFailureAt: null,
	});
	store.fixed["/api/v1/webhooks"] = {
		webhooks: [
			hook("wh_crm", "CRM sync", "https://hooks.northwind.example/crm", ["message.received", "message.reply_received", "message.sent"], [SALES], 41 * DAY),
			hook("wh_status", "Delivery monitor", "https://hooks.northwind.example/mail-status", ["message.delivery_failed", "message.delivery_unconfirmed", "message.bounced"], null, 20 * DAY),
		],
	};
	const delivery = (n: number, endpointId: string, eventType: WebhookEventType, mailbox: string, ago: number): WebhookDelivery => ({
		id: `whd-${endpointId}-${n}`,
		endpointId,
		eventId: `evt-${endpointId}-${n}`,
		eventType,
		mailbox,
		status: "delivered",
		attempts: 1,
		nextAttemptAt: null,
		lastStatusCode: 200,
		lastError: null,
		lastDurationMs: 120 + n * 23,
		createdAt: now - ago,
		updatedAt: now - ago,
		test: false,
		attemptLog: [{ attempt: 1, statusCode: 200, durationMs: 120 + n * 23, error: null, at: now - ago }],
	});
	store.fixed["/api/v1/webhooks/wh_crm/deliveries"] = {
		deliveries: [delivery(1, "wh_crm", "message.received", SALES, 48 * MINUTE), delivery(2, "wh_crm", "message.sent", SALES, 5 * HOUR), delivery(3, "wh_crm", "message.reply_received", SALES, DAY)],
	};
	store.fixed["/api/v1/webhooks/wh_status/deliveries"] = { deliveries: [delivery(1, "wh_status", "message.bounced", SALES, 3 * DAY)] };

	// ── agents ──────────────────────────────────────────────────────
	const agentInbox: AgentInboxView = {
		address: "agent-triage@northwindlabs.example",
		purpose: "Reads build failures and drafts a summary for the Labs team",
		display_name: "Build triage",
		send_mode: "approve",
		allowed_recipients: ["@northwindlabs.example"],
		token_id: "tk_buildtriage",
		token_user_id: null,
		scopes: ["mail:read", "mail:send", "mail:draft", "mail:organize"],
		webhook_id: null,
		webhook_url: null,
		created_by: MAYA,
		created_at: now - 5 * DAY,
		expires_at: now + 25 * DAY,
		expired: false,
		expires_in_ms: 25 * DAY,
	};
	store.fixed["/api/v1/agent-inboxes"] = { agent_inboxes: [agentInbox] };

	// ── people and sign-in ──────────────────────────────────────────
	const owner = store.fixed["/api/auth/admin/users"]?.users?.[0] as Row | undefined;
	if (owner) {
		Object.assign(owner, { createdAt: now - 120 * DAY, passwordChangedAt: now - 64 * DAY, hasPasskey: true, totpEnabled: true });
		const user = (id: string, email: string, name: string, isAdmin: boolean, lastLogin: number, joined: number, totpEnabled: boolean): Row => ({
			...owner, id, email, name, isAdmin, isOwner: false, totpEnabled, hasPasskey: false, createdAt: now - joined, lastLoginAt: now - lastLogin, passwordChangedAt: now - joined,
		});
		store.fixed["/api/auth/admin/users"] = {
			users: [
				owner,
				user("usr_daniel", "daniel@northwind.example", "Daniel Reyes", false, 2 * HOUR, 118 * DAY, true),
				user("usr_aiko", "aiko@northwind.example", "Aiko Tanaka", false, 26 * MINUTE, 110 * DAY, true),
				user("usr_tomas", "tomas@northwindlabs.example", "Tomás Varga", true, 5 * HOUR, 109 * DAY, true),
			],
		};
		store.fixed["/api/auth/admin/invites"] = {
			invites: [{ id: "inv-elif", email: "elif@northwind.example", role: "member", mailboxes: [SUPPORT], access: [{ id: SUPPORT, role: "agent" }], createdBy: MAYA, createdAt: now - DAY, expiresAt: now + 6 * DAY }],
		};
		const passkey = { id: "pk-1", userId: owner.id, name: "MacBook Pro", createdAt: now - 64 * DAY, lastUsedAt: now - 3 * HOUR, deviceType: "multiDevice", backedUp: true, transports: ["internal"], aaguid: "00000000-0000-0000-0000-000000000000" };
		store.fixed["/api/auth/passkeys"] = { ...store.fixed["/api/auth/passkeys"], passkeys: [passkey] };
		store.fixed["/api/auth/2fa"] = { enabled: true, totpEnabled: true, passkeys: 1, recoveryCodesLeft: 8, recoveryCodesOutdated: false, totpSuspended: false };
		const appPassword = (id: string, name: string, lastDevice: string, used: number) => ({ id, userId: owner.id, name, mailbox: MAYA, createdAt: now - 30 * DAY, lastUsedAt: now - used, lastUsedIp: "203.0.113.24", lastDevice });
		store.fixed["/api/auth/app-passwords"] = {
			appPasswords: [appPassword("k3v9q2xa", "iPhone", "iPhone", 6 * MINUTE), appPassword("t7m4w8bd", "Thunderbird", "Thunderbird", 2 * HOUR)],
			allowed: true,
			server: "mail.northwind.example",
			imap: { host: "imap.northwind.example", port: 993 },
		};
		Object.assign(store.fixed["/api/v1/me"], { totpEnabled: true, hasPasskey: true });
	}
	store.fixed["/api/auth/admin/security-policy"] = { requireMfa: true, allowAppPasswords: true };
	store.fixed["/api/auth/admin/imap-bridge"] = { enabled: true, hasKey: true, keyCreatedAt: now - 30 * DAY, host: "imap.northwind.example", port: 993, updatedAt: now - 30 * DAY };

	const delegate = (id: string, role: string) => ({ id, kind: "user", role });
	const share = (mailbox: string, delegates: Row[]) => Object.assign(store.box(mailbox).extra.delegates ?? {}, { delegates });
	share(SUPPORT, [delegate("aiko@northwind.example", "manager"), delegate("elif@northwind.example", "agent")]);
	share(SALES, [delegate("daniel@northwind.example", "manager")]);
	share(LABS, [delegate("tomas@northwindlabs.example", "manager"), delegate("nadia@northwindlabs.example", "agent")]);

	const group = (address: string, name: string, members: string[]) => ({ address, name, members, createdAt: now - 90 * DAY, updatedAt: now - 14 * DAY });
	store.fixed["/api/v1/groups"] = {
		groups: [
			group("everyone@northwind.example", "Everyone", [MAYA, "daniel@northwind.example", "lena@northwind.example", "aiko@northwind.example", "nia@northwind.example", "elif@northwind.example"]),
			group("oncall@northwindlabs.example", "On-call", ["tomas@northwindlabs.example", "nadia@northwindlabs.example"]),
		],
	};
	const suppressed = (id: string, address: string, scope: string, reason: Suppression["reason"], source: string, ago: number): Suppression => ({ id, address, scope, reason, source, created_at: now - ago });
	store.fixed["/api/v1/suppressions"] = {
		items: [
			suppressed("sup-1", "former.lead@cobaltforms.example", "global", "hard_bounce", "dsn", 3 * DAY),
			suppressed("sup-2", "ops@tallgrass.example", "northwind.example", "unsubscribed", "unsubscribe-link", 8 * DAY),
			suppressed("sup-3", "press@quillstack.example", "northwind.example", "manual", "ui", 21 * DAY),
		],
		total: 3,
		limit: 50,
		offset: 0,
	};

	// Each held message was asked for at its own time, not all while recording.
	const approvals = store.box(SALES).extra;
	const asked = [35 * MINUTE, 3 * HOUR, DAY];
	for (const list of ["approvals?status=pending", "approvals?status=all"]) {
		(approvals[list]?.approvals as Row[] | undefined)?.forEach((a, i) => {
			a.created_at = iso(asked[i % asked.length]);
			const one = approvals[`approvals/${a.id}`];
			if (one?.approval) one.approval.created_at = a.created_at;
		});
	}
}
