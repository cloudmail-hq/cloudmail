/**
 * What Cloudflare would report, for the demo's Analytics and Cloudflare pages.
 * The recording ran offline, so it holds only what the app counts itself; this
 * adds reputation, domains, DMARC sources, AI use and a connection, built from
 * the recorded counts so the pages agree with each other.
 */

import type { DmarcResponse, InboundResponse, OverviewResponse, ProviderStatus, ReputationMetric } from "../../shared/analytics-types";
import { CF_CAPABILITY_NAMES, type CfConnectionView } from "../../shared/cf-connection";
import { DO_INCLUDED_REQUESTS_PER_MONTH, monthWindow, projectAi, projectEmail, projectMonthEnd, type UsageResponse } from "../../shared/usage";
import type { DemoStore } from "./store";

/** Calls per AI feature on an average day. */
const CALLS_A_DAY: Record<string, number> = { summaries: 21, triage: 34, followups: 6, agent: 9, verifier: 5, safety: 38, semantic: 27 };
const ROLES: [role: UsageResponse["ai"]["by_role"][number]["role"], label: string, aDay: number][] = [
	["injection_scanner", "Prompt-injection scanner", 38],
	["triage", "Triage", 34],
	["embeddings", "Embeddings", 24],
	["summary", "Summaries", 21],
	["agent_chat", "Agent chat", 9],
	["ask_answer", "Ask my inbox", 3],
];

export function seedAnalytics(store: DemoStore, now: number): void {
	const at = (path: string) => `/api/v1/analytics/${path}`;
	for (const days of [7, 30, 90]) {
		const provider: ProviderStatus = { configured: true, window_capped: days > 31, cached_at: new Date(now - 2 * 60_000).toISOString() };
		let sent = 0;
		for (const scope of ["all", "mine"]) {
			const o = store.fixed[at(`overview?days=${days}&scope=${scope}`)] as OverviewResponse | undefined;
			if (!o) continue;
			sent = o.sending.sent;
			o.provider = provider;
			const metric = (key: ReputationMetric["key"], warning_at: number, at_risk_at: number): ReputationMetric => ({ key, value: 0, warning_at, at_risk_at, denominator: sent, minimum_denominator: 100 });
			o.reputation = { status: "healthy", since: null, metrics: [metric("bounce", 0.4, 0.9), metric("complaint", 0.02, 0.04), metric("spam_rejection", 0.2, 0.6)] };
			o.quota = { used: 9, limit: 5000, resets_at: new Date(now + 7 * 3_600_000).toISOString() };
			o.senders = o.mailboxes.filter((m) => m.sent > 0).map((m) => ({ from: m.mailbox, app: true, sent: m.sent, delivered: m.delivered }));
			o.domains = ["northwind.example", "harborline.example", "northwindlabs.example"].map((domain) => {
				const mine = o.senders.filter((s) => s.from.endsWith(`@${domain}`));
				const total = (key: "sent" | "delivered") => mine.reduce((n, s) => n + s[key], 0);
				return { domain, enabled: true, dns_status: "ready", sent: total("sent"), delivered: total("delivered"), bounced: 0, complaints: 0, top_senders: mine.map((s) => ({ from: s.from, count: s.sent })) };
			});
			o.suppressions = { ...o.suppressions, provider: { total: 1, by_reason: { hard_bounce: 1 } }, local: { total: 3, by_reason: { hard_bounce: 1, unsubscribed: 1, manual: 1 } } };
		}

		const inbound = store.fixed[at(`inbound?days=${days}`)] as InboundResponse | undefined;
		if (inbound) inbound.provider = provider;

		const dmarc = store.fixed[at(`dmarc?days=${days}`)] as DmarcResponse | undefined;
		if (dmarc) {
			const spoofed = days === 7 ? 1 : 4;
			const messages = sent + spoofed;
			const overview = store.fixed[at(`overview?days=${days}&scope=all`)] as OverviewResponse;
			let left = spoofed;
			Object.assign(dmarc, {
				provider,
				totals: { messages, pass: sent, spf_pass: sent, dkim_pass: sent, sources: 2, reporters: 3 },
				sources: [
					{ org: "Cloudflare", messages: sent, pass_rate: 1, spf_pass_rate: 1, dkim_pass_rate: 1, ips: 6 },
					{ org: "Unknown sender", messages: spoofed, pass_rate: 0, spf_pass_rate: 0, dkim_pass_rate: 0, ips: 1 },
				],
				reporters: [
					{ org: "Google", messages: messages - 2 * Math.floor(messages / 5) },
					{ org: "Microsoft", messages: Math.floor(messages / 5) },
					{ org: "Yahoo", messages: Math.floor(messages / 5) },
				],
				failures: [{ source_ip: "203.0.113.77", ptr: null, org: null, header_from: "northwind.example", messages: spoofed, disposition: "reject", reason: null }],
				timeseries: overview.timeseries.map((d, i) => {
					const bad = left > 0 && i % 6 === 4 ? 1 : 0;
					left -= bad;
					return { date: d.date, messages: d.sent + bad, pass: d.sent };
				}),
			} satisfies Partial<DmarcResponse>);
		}
	}

	const usage = store.fixed["/api/v1/usage"] as UsageResponse | undefined;
	if (usage) {
		const window = monthWindow(now);
		const day = window.elapsed_fraction * window.days_in_month;
		const today = day % 1;
		const calls = (aDay: number) => ({ calls_mtd: Math.round(aDay * day), calls_today: Math.round(aDay * today) });
		const month = window.month;
		const overview = store.fixed[at("overview?days=30&scope=all")] as OverviewResponse | undefined;
		const sent = (overview?.timeseries ?? []).filter((d) => d.date.startsWith(month)).reduce((n, d) => n + d.sent, 0);
		usage.window = window;
		usage.provider = { configured: true, cached_at: new Date(now - 2 * 60_000).toISOString() };
		usage.email = { ...usage.email, source: "cloudflare", unit: "recipients", ...projectEmail(sent, window) };
		usage.ai.by_feature = usage.ai.by_feature.map((f) => ({ ...f, ...calls(CALLS_A_DAY[f.feature] ?? 0) }));
		usage.ai.calls_mtd = usage.ai.by_feature.reduce((n, f) => n + f.calls_mtd, 0);
		usage.ai.by_provider = usage.ai.by_provider.map((p) => ({ ...p, calls_mtd: usage.ai.calls_mtd, calls_today: usage.ai.by_feature.reduce((n, f) => n + f.calls_today, 0) }));
		usage.ai.by_role = ROLES.map(([role, label, aDay]) => ({ role, label, provider_id: "workers-ai", ...calls(aDay), input_tokens_mtd: null, output_tokens_mtd: null }));
		const neurons = Object.fromEntries(Array.from({ length: Math.ceil(day) }, (_, i) => [String(i), i + 1 > day ? 3400 * today : 3400]));
		const total = Object.values(neurons).reduce((a, b) => a + b, 0);
		usage.ai.neurons = {
			...projectAi(neurons, window),
			today: Math.round(3400 * today),
			by_model: [
				{ model: "@cf/openai/gpt-oss-120b", neurons: Math.round(total * 0.52), requests: Math.round(12 * day) },
				{ model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", neurons: Math.round(total * 0.31), requests: Math.round(34 * day) },
				{ model: "@cf/meta/llama-4-scout-17b-16e-instruct", neurons: Math.round(total * 0.17), requests: Math.round(26 * day) },
			],
		};
		usage.r2 = { bucket: "cloudmail", bytes: 214_000_000, objects: 1840 };
		usage.durable_objects = { requests_mtd: Math.round(2900 * day), projected: Math.round(projectMonthEnd(2900 * day, window.elapsed_fraction)), included: DO_INCLUDED_REQUESTS_PER_MONTH };
		usage.quota = { limit: 5000, used: 9, unit: "messages", resets_at: new Date(now + 7 * 3_600_000).toISOString() };
	}

	const connection = store.fixed["/api/v1/cloudflare/connection"] as CfConnectionView | undefined;
	if (connection) {
		Object.assign(connection, {
			connected: true,
			state: "connected",
			source: "connection",
			accountId: "00000000000000000000000000000000",
			accountName: "Northwind",
			tokenKind: "account",
			last4: "4f2c",
			verifiedAt: now - 3 * 3_600_000,
			capabilities: CF_CAPABILITY_NAMES.map((name) => ({ name, status: "ok" as const })),
		} satisfies Partial<CfConnectionView>);
	}
}
