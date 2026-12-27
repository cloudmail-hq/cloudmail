/**
 * Phase 3a: ticket adapters (GitHub Issues, Linear) and the ticket queue in a
 * real ConnectorDO on node:sqlite, against a fake GitHub that remembers its
 * issues. Covers the exact requests, one conversation = one ticket, replies
 * waiting for their ticket, the no-duplicate rules after ambiguous failures
 * and crashes, Linear's client-named ids, hidden (preview) adapters, the
 * ticket rule's loop guard, and secrets kept out of stored errors.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			protected ctx: unknown,
			protected env: unknown,
		) {}
	},
}));

import { Hono } from "hono";
import {
	ADAPTERS,
	ADAPTER_TYPES,
	STABLE_ADAPTER_TYPES,
	adapterHostAllowed,
	adapterListed,
	checkAdapterSecret,
	cleanConnectionOptions,
	connectionActionKindProblem,
	listedAdapterTypes,
	offeredConnections,
	type AdapterType,
	type Connection,
	type TicketEvent,
} from "../shared/adapters";
import { TICKET_LOOP_GUARD_UNLESS, evaluateRules, validateAction, validateTriggerActions, type Rule, type RuleMessage } from "../shared/rules";
import { WEBHOOK_MAX_ATTEMPTS, inboundEventId } from "../shared/webhooks";
import { jobId, ticketJobScope, ticketJobSource } from "../workers/durableObject/automation-jobs";
import { openApiDocument } from "../workers/lib/openapi";
import { githubAdapter } from "../workers/lib/adapters/github";
import { linearAdapter, ISSUE_CREATE, ISSUE_READ } from "../workers/lib/adapters/linear";
import { ticketMarker, uuidV5 } from "../workers/lib/adapters/ticket";
import { ConnectorDO, NOT_LISTED_REASON, NOT_NOTIFY_REASON, NOT_TICKETS_REASON, type ConnectionRegistry } from "../workers/lib/connector-do";
import {
	COMMENT_WAIT_MS,
	MARKER_DROPPED_REASON,
	OLD_PLACE_UNCHECKED_REASON,
	SEARCH_REFUSED_REASON,
	SEARCH_SETTLE_MS,
	TICKET_FAILED_REASON,
	TICKETS_LISTED,
	TICKET_JOBS_KEPT,
	TICKET_KEEP_MS,
	TOO_OLD_REASON,
	WAIT_TIMEOUT_REASON,
} from "../workers/lib/connector-tickets";
import { sealConnectionSecret } from "../workers/lib/connection-secrets";
import { connectionRoutes } from "../workers/routes/connections";
import { decidePrincipal } from "../workers/lib/authz";
import { normalizeMessageId, parseReferences, ticketText } from "../workers/lib/ticket-event";
import { ruleTargetError } from "../workers/lib/tools";

afterEach(() => {
	vi.restoreAllMocks();
});

function durableSql(db: DatabaseSync) {
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		const stmt = db.prepare(trimmed);
		const returnsRows =
			typeof (stmt as { columns?: () => unknown[] }).columns === "function" ? stmt.columns().length > 0 : /^(select|pragma|with)\b/i.test(trimmed);
		let rows: Record<string, unknown>[] = [];
		let written = 0;
		if (returnsRows) rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
		else if (bindings.length === 0 && /;\s*\S/.test(trimmed)) db.exec(trimmed);
		else written = Number(stmt.run(...(bindings as never[])).changes);
		return { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: written, [Symbol.iterator]: () => rows[Symbol.iterator]() };
	};
	return { exec, databaseSize: 0 };
}

const CON = `con_${"d".repeat(24)}`;
const CON_DEFAULT = CON;
const GH_TOKEN = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP";
const LIN_KEY = ["lin", "api", "0123456789abcdefghijklmnopqrstuvwxyzABCD"].join("_"); // a fake key, assembled so no key-shaped literal sits in the source
const TEAM = "9cfb482a-81e3-4154-b5b9-2c805e70a02d";

function ev(over: Partial<TicketEvent> = {}): TicketEvent {
	return {
		mailbox: "support@acme.com",
		emailId: "e1",
		deliveredTo: "support@acme.com",
		messageId: "a1@shop.example.com",
		inReplyTo: null,
		references: [],
		rule: "Support",
		subject: "Order 7 is broken",
		from: "jo@shop.example.com",
		fromName: "Jo",
		text: "Hello @octocat, it broke.",
		receivedAt: "2026-12-21T10:00:00.000Z",
		link: "https://mail.acme.com/mail/support%40acme.com/inbox?m=e1",
		...over,
	};
}

// ── Adapters: requests and answers ─────────────────────────────────

describe("GitHub Issues adapter", () => {
	it("accepts a fine-grained token and an owner/name repository", () => {
		expect(checkAdapterSecret("github", ` ${GH_TOKEN} `)).toEqual({ ok: true, secret: GH_TOKEN });
		for (const bad of ["", "ghp_short", "https://github.com", "token abc", LIN_KEY]) expect(checkAdapterSecret("github", bad).ok, bad).toBe(false);
		expect(cleanConnectionOptions("github", { repo: "acme/support" })).toEqual({ ok: true, options: { repo: "acme/support" } });
		expect(cleanConnectionOptions("github", { repo: "https://github.com/acme/support.git" })).toEqual({ ok: true, options: { repo: "acme/support" } });
		// Another service's option is refused, not dropped: on Telegram "none of ours" would unpair the chat.
		expect(cleanConnectionOptions("telegram", { repo: "acme/support" }).ok).toBe(false);
		expect(cleanConnectionOptions("telegram", { chatId: "123" })).toEqual({ ok: true, options: { chatId: "123" } });
		for (const bad of [{}, { repo: "acme" }, { repo: "acme/support/x" }, { repo: "-acme/x" }, { repo: "acme/.." }]) {
			expect(cleanConnectionOptions("github", bad).ok, JSON.stringify(bad)).toBe(false);
		}
		expect(adapterHostAllowed("github", "api.github.com", GH_TOKEN)).toBe(true);
		expect(adapterHostAllowed("github", "github.com", GH_TOKEN)).toBe(false);
		expect(ADAPTERS.github).toMatchObject({ kind: "ticket", label: "GitHub Issues" });
		expect(ADAPTERS.github.preview).toBeUndefined();
	});

	it("creates an issue with the marker label and a footer, and no pings", async () => {
		const request = githubAdapter.create(ev(), GH_TOKEN, { repo: "acme/support" }, { marker: "cm-0123456789abcdef", clientId: "x" });
		expect(request.method).toBe("POST");
		expect(request.url).toBe("https://api.github.com/repos/acme/support/issues");
		expect(request.headers.get("authorization")).toBe(`Bearer ${GH_TOKEN}`);
		expect(request.headers.get("accept")).toBe("application/vnd.github+json");
		expect(request.headers.get("x-github-api-version")).toBe("2022-11-28");
		expect(request.headers.get("user-agent")).toBe("CloudMail");
		const body = (await request.json()) as { title: string; body: string; labels: string[] };
		expect(body.title).toBe("Order 7 is broken");
		expect(body.labels).toEqual(["cm-0123456789abcdef"]);
		expect(body.body).toContain("**From:** Jo <jo@\u2060shop.example.com>");
		expect(body.body).toContain("Hello @\u2060octocat, it broke.");
		expect(body.body).not.toMatch(/@octocat/);
		expect(body.body).toContain("[Open in CloudMail](https://mail.acme.com/mail/support%40acme.com/inbox?m=e1)");
		expect(body.body.trim().split("\n").at(-1)).toBe("<sub>CloudMail cm-0123456789abcdef</sub>");
	});

	it("searches by the marker label across open and closed issues, and comments by number", async () => {
		const search = githubAdapter.search!(GH_TOKEN, { repo: "acme/support" }, "cm-0123456789abcdef");
		expect(search.method).toBe("GET");
		expect(search.url).toBe("https://api.github.com/repos/acme/support/issues?labels=cm-0123456789abcdef&state=all&per_page=10");
		const comment = githubAdapter.comment(ev({ text: "More @team" }), GH_TOKEN, { repo: "acme/support" }, { remoteId: "12", remoteKey: "#12", url: null }, { clientId: "x" });
		expect(comment.url).toBe("https://api.github.com/repos/acme/support/issues/12/comments");
		expect(((await comment.json()) as { body: string }).body).toContain("More @\u2060team");
		expect(githubAdapter.check(GH_TOKEN, { repo: "acme/support" }).url).toBe("https://api.github.com/repos/acme/support");
	});

	it("reads GitHub's answers", () => {
		const h = new Headers();
		expect(githubAdapter.parseCreate(201, h, '{"number":12,"html_url":"https://github.com/acme/support/issues/12"}')).toEqual({
			kind: "ok",
			ticket: { remoteId: "12", remoteKey: "#12", url: "https://github.com/acme/support/issues/12" },
		});
		// Created, but which one is unknown: search.
		expect(githubAdapter.parseCreate(201, h, "not json")).toMatchObject({ kind: "retry", ambiguous: true });
		expect(githubAdapter.parseCreate(502, h, "")).toMatchObject({ kind: "retry", ambiguous: true });
		expect(githubAdapter.parseCreate(429, new Headers({ "retry-after": "30" }), "")).toMatchObject({ kind: "retry", ambiguous: false, retryAfterMs: 30_000 });
		const reset = String(Math.floor(Date.now() / 1000) + 60);
		expect(githubAdapter.parseCreate(403, new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), "{}")).toMatchObject({ kind: "retry", ambiguous: false });
		expect(githubAdapter.parseCreate(403, h, '{"message":"Resource not accessible by personal access token"}')).toMatchObject({ kind: "auth" });
		for (const s of [401, 404, 410]) expect(githubAdapter.parseCreate(s, h, "").kind).toBe("auth");
		expect(githubAdapter.parseCreate(422, h, '{"message":"Validation Failed"}')).toEqual({ kind: "reject", status: 422, error: "Validation Failed" });
		// A locked or deleted issue refuses one comment; the connection is fine.
		expect(githubAdapter.parseComment(403, h, '{"message":"Unable to create comment because issue is locked."}').kind).toBe("reject");
		expect(githubAdapter.parseComment(410, h, "").kind).toBe("reject");
		expect(githubAdapter.parseSearch!(200, h, '[{"number":9,"pull_request":{}},{"number":14},{"number":13}]')).toEqual({
			kind: "found",
			ticket: { remoteId: "13", remoteKey: "#13", url: null },
		});
		expect(githubAdapter.parseSearch!(200, h, "[]")).toEqual({ kind: "none" });
		expect(githubAdapter.parseSearch!(200, h, "{}").kind).toBe("inconclusive");
		expect(githubAdapter.parseSearch!(500, h, "").kind).toBe("inconclusive");
		expect(githubAdapter.parseSearch!(404, h, "").kind).toBe("auth");
	});
});

describe("Linear adapter", () => {
	it("is a preview adapter with a key and a team id", () => {
		expect(ADAPTERS.linear).toMatchObject({ kind: "ticket", preview: true });
		expect(checkAdapterSecret("linear", LIN_KEY)).toEqual({ ok: true, secret: LIN_KEY });
		expect(checkAdapterSecret("linear", "Bearer x").ok).toBe(false);
		expect(cleanConnectionOptions("linear", { teamId: TEAM.toUpperCase() })).toEqual({ ok: true, options: { teamId: TEAM } });
		expect(cleanConnectionOptions("linear", { teamId: "ENG" }).ok).toBe(false);
		expect(adapterHostAllowed("linear", "api.linear.app", LIN_KEY)).toBe(true);
		expect(adapterHostAllowed("linear", "linear.app", LIN_KEY)).toBe(false);
	});

	it("creates an issue with a client-supplied id, the key sent without Bearer", async () => {
		const request = linearAdapter.create(ev(), LIN_KEY, { teamId: TEAM }, { marker: "cm-0123456789abcdef", clientId: "1b4e28ba-2fa1-5d1d-8c4f-1f2c3d4e5f60" });
		expect(request.method).toBe("POST");
		expect(request.url).toBe("https://api.linear.app/graphql");
		expect(request.headers.get("authorization")).toBe(LIN_KEY);
		expect(request.headers.get("content-type")).toBe("application/json");
		const body = (await request.json()) as { query: string; variables: { input: Record<string, string> } };
		expect(body.query).toBe(ISSUE_CREATE);
		expect(body.query).toMatch(/issueCreate\(input: \$input\)/);
		expect(body.variables.input).toMatchObject({ id: "1b4e28ba-2fa1-5d1d-8c4f-1f2c3d4e5f60", teamId: TEAM, title: "Order 7 is broken" });
		expect(body.variables.input.description).toContain("Hello @\u2060octocat");
	});

	it("reads Linear's answers: created, already exists, rate limited, refused", () => {
		const h = new Headers();
		expect(
			linearAdapter.parseCreate(200, h, JSON.stringify({ data: { issueCreate: { success: true, issue: { id: "u1", identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42" } } } })),
		).toEqual({ kind: "ok", ticket: { remoteId: "u1", remoteKey: "ENG-42", url: "https://linear.app/acme/issue/ENG-42" } });
		expect(linearAdapter.parseCreate(200, h, JSON.stringify({ errors: [{ message: "Entity already exists", extensions: { code: "INVALID_INPUT" } }] }))).toEqual({ kind: "exists" });
		expect(linearAdapter.parseCreate(400, h, JSON.stringify({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }))).toMatchObject({
			kind: "retry",
			ambiguous: false,
		});
		expect(linearAdapter.parseCreate(400, h, JSON.stringify({ errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] })).kind).toBe("auth");
		expect(linearAdapter.parseCreate(200, h, JSON.stringify({ errors: [{ message: "title too long", extensions: { code: "INVALID_INPUT" } }] })).kind).toBe("reject");
		expect(linearAdapter.parseCreate(502, h, "")).toMatchObject({ kind: "retry", ambiguous: true });
		expect(linearAdapter.parseReadBack!(200, h, JSON.stringify({ data: { issue: { id: "u1", identifier: "ENG-42", url: null } } }))).toEqual({
			kind: "ok",
			ticket: { remoteId: "u1", remoteKey: "ENG-42", url: null },
		});
		// A comment we named that exists already counts as sent.
		expect(linearAdapter.parseComment(200, h, JSON.stringify({ errors: [{ message: "Entity already exists" }] })).kind).toBe("ok");
	});
});

describe("ids", () => {
	it("UUID v5 matches RFC 9562's example, and the marker is stable", async () => {
		expect(await uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
		expect(await uuidV5("new:abc")).toBe(await uuidV5("new:abc"));
		expect(await uuidV5("new:abc")).not.toBe(await uuidV5("new:abd"));
		expect(await ticketMarker("new:abc")).toMatch(/^cm-[0-9a-f]{16}$/);
		expect(await ticketMarker("new:abc")).toBe(await ticketMarker("new:abc"));
	});

	it("normalizes Message-IDs and References, and keeps what the sender wrote", () => {
		expect(normalizeMessageId(" <A1@Shop.Example.com> ")).toBe("a1@shop.example.com");
		expect(normalizeMessageId("")).toBeNull();
		expect(parseReferences('["<x@a>","y@b","x@a"]')).toEqual(["x@a", "y@b"]);
		expect(parseReferences("<x@a> <y@b>")).toEqual(["x@a", "y@b"]);
		expect(ticketText("Thanks!\n\n> old\n> older")).toBe("Thanks!");
		// Answers written between the quotes are the sender's own words.
		expect(ticketText("First answer\n> Question\nSecond answer")).toBe("First answer\n\nSecond answer");
		expect(ticketText("Yes\n\nOn Mon, Dec 21, 2026 at 10:00 AM ann@acme.com wrote:\n> old")).toBe("Yes");
		expect(ticketText("Hi\n\n-----Original Message-----\nFrom: Ann\nold text")).toBe("Hi");
		expect(ticketText("Thanks\n> previous line\n\n-----Original Message-----\nFrom: Ann\nSent: Monday\nold text")).toBe("Thanks");
		// An address in angle brackets is not a tag.
		expect(ticketText("Contact <a@example.com> please")).toBe("Contact <a@example.com> please");
		expect(ticketText("<p>Hi &amp; thanks</p><blockquote>old</blockquote>")).toBe("Hi & thanks");
		expect(ticketText("x".repeat(30_000)).length).toBe(20_000);
	});
});

// ── Rules ──────────────────────────────────────────────────────────

describe("create_ticket rules", () => {
	it("takes a connection id, and only on received and reply_received rules", () => {
		expect(validateAction({ type: "create_ticket", value: CON })).toBeNull();
		expect(validateAction({ type: "create_ticket", value: "github" })).toMatch(/connection id/);
		expect(validateTriggerActions("received", [{ type: "create_ticket" }])).toBeNull();
		expect(validateTriggerActions("reply_received", [{ type: "create_ticket" }])).toBeNull();
		for (const trigger of ["sent", "bounced", "opened", "followup_due"] as const) {
			expect(validateTriggerActions(trigger, [{ type: "create_ticket" }])).toMatch(/can only notify/);
		}
		expect(connectionActionKindProblem("create_ticket", "github")).toBeNull();
		expect(connectionActionKindProblem("create_ticket", "slack")).toMatch(/ticket connection/);
		expect(connectionActionKindProblem("notify", "github")).toMatch(/create_ticket/);
	});

	it("never acts on automated mail, lists or ticket systems' own mail, whatever the rule's unless says", () => {
		const rule = (over: Partial<Rule> = {}): Rule => ({
			id: "r",
			name: "t",
			enabled: true,
			sort_order: 0,
			match_type: "all",
			conditions: [{ field: "always", operator: "is_true" }],
			actions: [{ type: "create_ticket", value: CON }, { type: "star" }],
			stop_processing: false,
			unless: [],
			...over,
		});
		const base = { to: ["support@acme.com"], cc: [], subject: "Help", body: "", hasAttachment: false };
		const ticketed = (r: Rule, msg: Partial<RuleMessage>) => evaluateRules([r], { ...base, from: "ann@customer.com", ...msg }).jobs.some((j) => j.type === "create_ticket");
		expect(ticketed(rule(), {})).toBe(true);
		for (const from of ["notifications@github.com", "notifications@linear.app", "jira@acme.atlassian.net", "support@acme.zendesk.com"]) {
			expect(ticketed(rule(), { from }), from).toBe(false);
		}
		expect(ticketed(rule(), { automated: true })).toBe(false);
		expect(ticketed(rule(), { isList: true })).toBe(false);
		// A rule with its own exception keeps the guard.
		const withException = rule({ unless: [{ field: "subject", operator: "contains", value: "test" }] });
		expect(ticketed(withException, {})).toBe(true);
		expect(ticketed(withException, { from: "notifications@github.com" })).toBe(false);
		expect(ticketed(withException, { automated: true })).toBe(false);
		// The rule's other actions still run on that mail.
		expect(evaluateRules([rule()], { ...base, from: "notifications@github.com" }).star).toBe(true);
		// Without create_ticket there is no guard: the rule acts on automated mail as before.
		const plain = rule({ actions: [{ type: "notify", value: CON }] });
		expect(evaluateRules([plain], { ...base, from: "notifications@github.com", automated: true }).jobs).toEqual([
			{ type: "notify", target: CON, ruleId: "r" },
		]);
		expect(TICKET_LOOP_GUARD_UNLESS).toHaveLength(6);
	});
});

// ── Hidden (preview) adapters ──────────────────────────────────────

describe("preview adapters", () => {
	it("are listed only when the deployment names them", () => {
		expect(adapterListed("github", {})).toBe(true);
		expect(adapterListed("linear", {})).toBe(false);
		expect(adapterListed("linear", { CLOUDMAIL_PREVIEW_ADAPTERS: "" })).toBe(false);
		expect(adapterListed("linear", { CLOUDMAIL_PREVIEW_ADAPTERS: "linear" })).toBe(true);
		expect(adapterListed("linear", { CLOUDMAIL_PREVIEW_ADAPTERS: " Jira, LINEAR " })).toBe(true);
		expect(listedAdapterTypes({})).not.toContain("linear");
		expect(listedAdapterTypes({ CLOUDMAIL_PREVIEW_ADAPTERS: "linear" })).toContain("linear");
		expect(STABLE_ADAPTER_TYPES).toEqual(ADAPTER_TYPES.filter((t) => t !== "linear"));
	});

	function app(env: Record<string, unknown>) {
		const installed = new Set<string>();
		const stub = {
			listAdapters: async () => ADAPTER_TYPES.map((type) => ({ type, installed: installed.has(type) })),
			installAdapter: async (type: string) => void installed.add(type),
			listConnections: async () => [],
		};
		const fullEnv = {
			WEBHOOKS: { idFromName: () => "global", get: () => stub },
			CONNECTORS: { idFromName: (n: string) => n, get: () => ({}) },
			BUCKET: { put: async () => null },
			...env,
		};
		const a = new Hono();
		a.use("*", async (c, next) => {
			c.set("principal" as never, decidePrincipal({ adminEmails: ["o@example.com"], identity: { kind: "user", id: "o@example.com", subject: null } } as never) as never);
			return next();
		});
		a.route("/api/v1", connectionRoutes as never);
		return { request: (path: string, init?: RequestInit) => a.request(path, init, fullEnv), installed };
	}

	it("are left out of the catalogue and cannot be installed without the switch", async () => {
		const off = app({});
		const listed = (await (await off.request("/api/v1/adapters")).json()) as { type: string; kind: string }[];
		expect(listed.map((a) => a.type)).toContain("github");
		expect(listed.map((a) => a.type)).not.toContain("linear");
		expect(listed.find((a) => a.type === "github")!.kind).toBe("ticket");
		expect((await off.request("/api/v1/adapters/linear/install", { method: "POST" })).status).toBe(404);
		expect(off.installed.has("linear")).toBe(false);
		const create = await off.request("/api/v1/connections", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ adapter: "linear", name: "Eng", mailboxes: null, secret: LIN_KEY, options: { teamId: TEAM } }),
		});
		expect(create.status).toBe(404);
		expect((await off.request("/api/v1/adapters/github/install", { method: "POST" })).status).toBe(200);
	});

	it("are listed and installable with the switch on", async () => {
		const on = app({ CLOUDMAIL_PREVIEW_ADAPTERS: "linear" });
		const listed = (await (await on.request("/api/v1/adapters")).json()) as { type: string; preview?: boolean }[];
		expect(listed.find((a) => a.type === "linear")).toMatchObject({ preview: true });
		expect((await on.request("/api/v1/adapters/linear/install", { method: "POST" })).status).toBe(200);
		expect(on.installed.has("linear")).toBe(true);
	});
});

// ── The ticket queue in ConnectorDO ────────────────────────────────

interface Issue {
	repo: string;
	number: number;
	labels: string[];
	title: string;
	body: string;
}

/** A fake GitHub that remembers issues and comments per repository, so a search finds what a create made. */
function fakeGitHub(opts: { dropLabels?: boolean; public?: boolean } = {}) {
	const issues: Issue[] = [];
	const comments: { repo: string; issue: number; body: string }[] = [];
	/** Repositories the token can reach. */
	const repos = new Set(["acme/support"]);
	/** Old name → new name: GitHub answers the old one with a redirect. */
	const renamed = new Map<string, string>();
	/** An issue as GitHub answers it: its own fields first, the body repeated in full, then nested objects. */
	const issueJson = (i: Issue) => ({
		url: `https://api.github.com/repos/${i.repo}/issues/${i.number}`,
		repository_url: `https://api.github.com/repos/${i.repo}`,
		html_url: `https://github.com/${i.repo}/issues/${i.number}`,
		id: 9000 + i.number,
		number: i.number,
		title: i.title,
		user: { login: "bot", html_url: "https://github.com/bot" },
		labels: i.labels.map((name) => ({ id: 1, name, color: "ededed" })),
		state: "open",
		body: i.body,
	});
	const respond = async (req: Request, body: string): Promise<Response> => {
		const url = new URL(req.url);
		if (req.method === "GET" && url.pathname === "/search/issues") {
			const m = /^"([^"]+)" in:body repo:(\S+) is:issue$/.exec(url.searchParams.get("q") ?? "");
			if (!m || !repos.has(m[2]!)) return Response.json({ message: "Validation Failed" }, { status: 422 });
			const items = issues.filter((i) => i.repo === m[2] && i.body.includes(m[1]!)).map(issueJson);
			return Response.json({ total_count: items.length, incomplete_results: false, items });
		}
		const path = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname);
		const repo = path?.[1] ?? "";
		const rest = path?.[2] ?? "";
		const now = renamed.get(repo);
		if (now) return new Response("", { status: req.method === "GET" ? 301 : 307, headers: { location: `https://api.github.com/repos/${now}${rest}${url.search}` } });
		if (!repos.has(repo)) return Response.json({ message: "Not Found" }, { status: 404 });
		if (req.method === "POST" && rest === "/issues") {
			const input = JSON.parse(body) as { title: string; body: string; labels: string[] };
			// GitHub drops labels on a new issue, without an error, when the account cannot push.
			const number = issues.filter((i) => i.repo === repo).length + 1;
			const issue = { repo, number, labels: opts.dropLabels ? [] : input.labels, title: input.title, body: input.body };
			issues.push(issue);
			return Response.json(issueJson(issue), { status: 201 });
		}
		if (req.method === "GET" && rest === "/issues") {
			const label = url.searchParams.get("labels");
			return Response.json(issues.filter((i) => i.repo === repo && i.labels.includes(label!)).map(issueJson));
		}
		const m = /^\/issues\/(\d+)\/comments$/.exec(rest);
		if (req.method === "POST" && m) {
			comments.push({ repo, issue: Number(m[1]), body: (JSON.parse(body) as { body: string }).body });
			return Response.json({ id: 1000 + comments.length, html_url: "https://github.com/x" }, { status: 201 });
		}
		if (req.method === "GET" && rest === "") {
			return Response.json({
				full_name: repo,
				has_issues: true,
				private: !opts.public,
				permissions: { admin: false, maintain: false, push: !opts.dropLabels, triage: false, pull: true },
			});
		}
		return new Response("not found", { status: 404 });
	};
	return { issues, comments, repos, renamed, respond };
}

/** A fake Linear that remembers issues by their client-chosen id. */
function fakeLinear() {
	const issues = new Map<string, { identifier: string; title: string }>();
	const comments = new Map<string, string>();
	const respond = async (_req: Request, body: string): Promise<Response> => {
		const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, any> };
		if (query === ISSUE_CREATE) {
			const id = variables.input.id as string;
			if (issues.has(id)) return Response.json({ errors: [{ message: "Entity already exists", extensions: { code: "INVALID_INPUT" } }] });
			issues.set(id, { identifier: `ENG-${issues.size + 1}`, title: variables.input.title });
			return Response.json({ data: { issueCreate: { success: true, issue: { id, identifier: issues.get(id)!.identifier, url: `https://linear.app/acme/issue/${id}` } } } });
		}
		if (query === ISSUE_READ) {
			const issue = issues.get(variables.id);
			return issue
				? Response.json({ data: { issue: { id: variables.id, identifier: issue.identifier, url: null } } })
				: Response.json({ errors: [{ message: "Entity not found: Issue" }] });
		}
		if (/commentCreate/.test(query)) {
			if (comments.has(variables.input.id)) return Response.json({ errors: [{ message: "Entity already exists" }] });
			comments.set(variables.input.id, variables.input.body);
			return Response.json({ data: { commentCreate: { success: true, comment: { id: variables.input.id, url: null } } } });
		}
		return Response.json({ errors: [{ message: "unknown" }] });
	};
	return { issues, comments, respond };
}

type Script = (req: Request, body: string, fallback: () => Promise<Response>) => Promise<Response>;

async function makeTickets(
	opts: { adapter?: "github" | "linear" | "slack"; mailboxes?: string[] | null; id?: string; dropLabels?: boolean; public?: boolean } = {},
) {
	const CON = opts.id ?? CON_DEFAULT;
	const adapter = opts.adapter ?? "github";
	const db = new DatabaseSync(":memory:");
	let alarm: number | null = null;
	const kv = new Map<string, unknown>();
	const storage = {
		sql: durableSql(db),
		get: async (k: string) => kv.get(k),
		put: async (k: string, v: unknown) => void kv.set(k, v),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => void (alarm = at),
		deleteAlarm: async () => void (alarm = null),
		deleteAll: async () => db.exec("DROP TABLE IF EXISTS notify_jobs; DROP TABLE IF EXISTS notify_seen; DROP TABLE IF EXISTS tickets; DROP TABLE IF EXISTS ticket_links; DROP TABLE IF EXISTS ticket_jobs; DROP TABLE IF EXISTS ticket_meta"),
	};
	const ctx = { id: { name: CON, toString: () => CON }, storage, waitUntil: () => {} };
	const key = "key-material-0123456789";
	const secret = adapter === "linear" ? LIN_KEY : adapter === "slack" ? "https://hooks.slack.com/services/T0123ABC/B0456DEF/abcdefGHIJKL1234" : GH_TOKEN;
	const secretCt = await sealConnectionSecret(secret, key, CON);
	const conn: Connection = {
		id: CON,
		adapter,
		name: "Support issues",
		mailboxes: opts.mailboxes === undefined ? ["support@acme.com", "sales@acme.com"] : opts.mailboxes,
		status: "active",
		pausedReason: null,
		secretHint: "…MNOP",
		options: adapter === "linear" ? { teamId: TEAM } : adapter === "github" ? { repo: "acme/support" } : {},
		createdBy: "u1",
		createdAt: "2026-12-21T00:00:00.000Z",
		updatedAt: "2026-12-21T00:00:00.000Z",
	};
	const state = { conn };
	const pauses: string[] = [];
	const reg: ConnectionRegistry = {
		getConnectionForDelivery: async () => {
			calls.registry++;
			return { connection: state.conn, secretCt, owner: { id: "u1", kind: "user" }, installed: true };
		},
		pauseConnection: async (_id, reason) => {
			pauses.push(reason);
			state.conn = { ...state.conn, status: "paused", pausedReason: reason };
			return true;
		},
	};
	const ghOpts = { dropLabels: opts.dropLabels, public: opts.public };
	const github = fakeGitHub(ghOpts);
	/** Every subrequest a pass makes: registry, licence and owner reads, the key, and requests. */
	const calls = { registry: 0, locked: 0, owner: 0, key: 0, fetch: 0 };
	const listed = { value: true };
	const linear = fakeLinear();
	const script: Script[] = [];
	const sent: { method: string; url: string; body: string }[] = [];
	const deps = {
		registry: () => reg,
		keyMaterial: async () => {
			calls.key++;
			return key;
		},
		locked: async () => {
			calls.locked++;
			return false;
		},
		ownerVerdict: async () => {
			calls.owner++;
			return "ok" as const;
		},
		listed: () => listed.value,
		fetch: (async (req: Request) => {
			calls.fetch++;
			const body = req.method === "GET" ? "" : await req.clone().text();
			sent.push({ method: req.method, url: req.url, body });
			const fallback = () => (adapter === "linear" ? linear.respond(req, body) : github.respond(req, body));
			const step = script.shift();
			return step ? step(req, body, fallback) : fallback();
		}) as typeof fetch,
	};
	const make = () => {
		const object = new ConnectorDO(ctx as never, {} as never);
		object.deps = deps;
		return object;
	};
	const object = make();
	const tickets = () =>
		db.prepare("SELECT id, scope, state, marker, client_id, remote_key, maybe_created, last_error FROM tickets ORDER BY created_at, id").all() as {
			id: string;
			scope: string;
			state: string;
			marker: string;
			client_id: string;
			remote_key: string | null;
			maybe_created: number;
			last_error: string | null;
		}[];
	const jobs = () =>
		db.prepare("SELECT id, ticket_id, kind, status, attempts, next_at, last_error, payload FROM ticket_jobs ORDER BY created_at, kind DESC, id").all() as {
			id: string;
			ticket_id: string;
			kind: string;
			status: string;
			attempts: number;
			next_at: number;
			last_error: string | null;
			payload: string;
		}[];
	/** Make every waiting job due now, as if its time came. */
	const dueNow = () => db.exec("UPDATE ticket_jobs SET next_at = 0 WHERE status = 'pending'");
	const creates = () => sent.filter((s) => s.method === "POST" && /\/issues$/.test(s.url)).length;
	const searches = () => sent.filter((s) => s.method === "GET" && /\/repos\/.*\/issues\?/.test(s.url)).length;
	const subrequests = () => calls.registry + calls.locked + calls.owner + calls.key + calls.fetch;
	const resetCalls = () => {
		for (const k of Object.keys(calls) as (keyof typeof calls)[]) calls[k] = 0;
	};
	return { object, make, db, state, ghOpts, pauses, github, linear, script, sent, tickets, jobs, dueNow, creates, searches, alarm: () => alarm, calls, subrequests, resetCalls, listed };
}

/** The object dies during the create: GitHub makes the issue, and the answer never comes. Returns once the request is out. */
async function dieDuringCreate(c: Awaited<ReturnType<typeof makeTickets>>) {
	await new Promise<void>((sent, failed) => {
		c.script.push((_req, _body, fallback) => {
			void fallback();
			sent();
			return new Promise<Response>(() => {});
		});
		// The pass can only end if it never sent the create.
		void c.object.alarm().then(() => failed(new Error("The pass ended without sending the create")), failed);
	});
}

describe("one conversation, one ticket", () => {
	it("opens an issue for a new message and adds replies as comments", async () => {
		const c = await makeTickets();
		expect(await c.object.enqueueTicket([ev()])).toEqual({ queued: 1 });
		expect(c.alarm()).not.toBeNull();
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		const [ticket] = c.tickets();
		expect(ticket).toMatchObject({ state: "linked", remote_key: "#1" });
		// The marker went out as a label and in the footer.
		expect(c.github.issues[0]!.labels).toEqual([ticket!.marker]);
		expect(c.github.issues[0]!.body).toContain(ticket!.marker);

		// A reply by In-Reply-To, then one that only names the conversation in References.
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "a2@shop.example.com", inReplyTo: "a1@shop.example.com", text: "Any news?" })]);
		await c.object.enqueueTicket([ev({ emailId: "e3", messageId: "a3@x", inReplyTo: "unknown@x", references: ["a1@shop.example.com", "a2@shop.example.com"] })]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		expect(c.github.comments.map((x) => x.issue)).toEqual([1, 1]);
		expect(c.github.comments.some((x) => x.body.includes("Any news?"))).toBe(true);
		const [listed] = await c.object.listTickets();
		expect(listed).toMatchObject({ state: "linked", remoteKey: "#1", url: "https://github.com/acme/support/issues/1", comments: { sent: 2, pending: 0, failed: 0 } });
		// A comment GitHub accepted is never sent again.
		c.dueNow();
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(2);
		// Sent work keeps no message text.
		expect(c.jobs().every((j) => !j.payload.includes("Any news?"))).toBe(true);
		expect(c.alarm()).toBeNull();
	});

	it("makes one ticket from a group's copies (same Message-ID), and another for another delivered-to address", async () => {
		const c = await makeTickets();
		const group = { deliveredTo: "team@acme.com", messageId: "g1@x" };
		expect(await c.object.enqueueTicket([ev({ ...group, mailbox: "support@acme.com", emailId: "m1" })])).toEqual({ queued: 1 });
		expect(await c.object.enqueueTicket([ev({ ...group, mailbox: "sales@acme.com", emailId: "m2" })])).toEqual({ queued: 0 });
		// The same message sent to another address is another conversation there.
		expect(await c.object.enqueueTicket([ev({ deliveredTo: "billing@acme.com", messageId: "g1@x", emailId: "m3" })])).toEqual({ queued: 1 });
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(2);
		// A reply to the group's copy, arriving in both mailboxes, is one comment on the group's ticket.
		await c.object.enqueueTicket([
			ev({ deliveredTo: "team@acme.com", mailbox: "support@acme.com", emailId: "m4", messageId: "g2@x", inReplyTo: "g1@x" }),
			ev({ deliveredTo: "team@acme.com", mailbox: "sales@acme.com", emailId: "m5", messageId: "g2@x", inReplyTo: "g1@x" }),
		]);
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(1);
		const teamTicket = c.tickets().find((t) => t.scope === "team@acme.com")!;
		expect(c.github.comments[0]!.issue).toBe(Number(teamTicket.remote_key!.slice(1)));
	});

	it("keeps a reply waiting while its ticket is being created, then posts it", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const c = await makeTickets();
		// The create times out without GitHub acting on it.
		c.script.push(async () => {
			throw new Error("The operation was aborted due to timeout");
		});
		await c.object.enqueueTicket([ev(), ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com", text: "Second" })]);
		await c.object.alarm();
		expect(c.tickets()[0]).toMatchObject({ state: "creating", maybe_created: 1 });
		const comment = c.jobs().find((j) => j.kind === "comment")!;
		expect(comment).toMatchObject({ status: "pending", attempts: 0 });
		expect(c.github.comments).toHaveLength(0);

		// Next step: search (nothing, too soon) — waits, creates nothing; the reply still waits.
		c.dueNow();
		await c.object.alarm();
		expect(c.searches()).toBe(1);
		expect(c.creates()).toBe(1);
		expect(c.tickets()[0]!.state).toBe("searching");
		expect(c.github.comments).toHaveLength(0);

		// Once the create has settled, an empty search means "not created": create, then the reply.
		c.db.exec(`UPDATE tickets SET create_sent_at = create_sent_at - ${SEARCH_SETTLE_MS + 1000}`);
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]!.state).toBe("pending");
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		await c.object.alarm();
		expect(c.github.comments).toEqual([expect.objectContaining({ issue: 1 })]);
		expect(c.jobs().every((j) => j.status === "done")).toBe(true);
	});

	it("fails a reply whose ticket was not created within the hour, and sends it if the ticket links later", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response("down", { status: 503 }));
		await c.object.enqueueTicket([ev(), ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		await c.object.alarm();
		c.db.exec(`UPDATE ticket_jobs SET created_at = created_at - ${COMMENT_WAIT_MS + 1000} WHERE kind = 'comment'`);
		c.dueNow();
		// The create searches first (a 503 may have created it), and that search fails too; the reply gives up.
		c.script.push(async () => new Response("down", { status: 503 }));
		await c.object.alarm();
		expect(c.jobs().find((j) => j.kind === "comment")).toMatchObject({ status: "failed", last_error: WAIT_TIMEOUT_REASON });
		// Later the ticket links: the reply goes after all.
		c.db.exec(`UPDATE tickets SET create_sent_at = 0`);
		c.dueNow();
		await c.object.alarm(); // search: none → pending
		await c.object.alarm(); // create
		// The revived reply starts a new delivery window: days-old mail is not given up as "not sent within 3 days".
		c.db.exec(`UPDATE ticket_jobs SET created_at = created_at - ${4 * 24 * 60 * 60_000} WHERE kind = 'comment'`);
		await c.object.alarm(); // the reply
		expect(c.github.issues).toHaveLength(1);
		expect(c.github.comments).toHaveLength(1);
	});
});

describe("review fixes", () => {
	it("reads a create whose answer repeats a long body (over 16 KB)", async () => {
		const c = await makeTickets();
		const text = "Lorem ipsum dolor \"sit\" amet, <b>x</b>\n".repeat(400).slice(0, 15_000);
		await c.object.enqueueTicket([ev({ text })]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		expect(c.tickets()[0]).toMatchObject({ state: "linked", remote_key: "#1" });
		// And a reply to it goes on the same issue.
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com", text })]);
		await c.object.alarm();
		expect(c.github.comments).toEqual([expect.objectContaining({ issue: 1 })]);
		// A search answer with long bodies is read too.
		const d = await makeTickets();
		d.script.push(async (_req, _body, fallback) => {
			await fallback();
			throw new Error("timeout");
		});
		await d.object.enqueueTicket([ev({ text })]);
		await d.object.alarm();
		d.dueNow();
		await d.object.alarm();
		expect(d.tickets()[0]).toMatchObject({ state: "linked", remote_key: "#1" });
		expect(d.github.issues).toHaveLength(1);
		// An answer that does not parse still names the issue by its own URL.
		const cut = JSON.stringify({ url: "u", html_url: "https://github.com/acme/support/issues/7", number: 7, body: "x".repeat(100) }).slice(0, 90);
		expect(githubAdapter.parseCreate(201, new Headers(), cut)).toMatchObject({ kind: "ok", ticket: { remoteId: "7", remoteKey: "#7" } });
	});

	it("searches before a manual retry when the object died mid-create and every search failed", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await dieDuringCreate(c);
		expect(c.tickets()[0]).toMatchObject({ state: "creating", maybe_created: 1 });
		// Revived, it searches; every search fails until the attempts run out.
		const revived = c.make();
		c.db.exec(`UPDATE ticket_jobs SET attempts = ${WEBHOOK_MAX_ATTEMPTS - 1}`);
		c.dueNow();
		c.script.push(async () => new Response("oops", { status: 500 }));
		await revived.alarm();
		expect(c.tickets()[0]).toMatchObject({ state: "failed", maybe_created: 1 });
		// Retry looks for the issue first, finds it, and opens nothing new.
		const retried = await revived.retryTicket(c.tickets()[0]!.id, null);
		expect(retried).toMatchObject({ state: "linked", remoteKey: "#1" });
		expect(c.sent.slice(-1)[0]!.method).toBe("GET");
		expect(c.github.issues).toHaveLength(1);
	});

	it("refuses to retry a ticket whose create was cleaned up, and keeps an unlinked ticket's failed jobs", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response('{"message":"Validation Failed"}', { status: 422 }));
		await c.object.enqueueTicket([ev(), ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		await c.object.alarm();
		const failedId = c.tickets()[0]!.id;
		// Many finished jobs of other, linked tickets push the history past what is kept.
		const now = Date.now();
		c.db.exec(`INSERT INTO tickets (id, scope, mailbox, state, marker, client_id, create_job_id, created_at, updated_at) VALUES ('tkt_other', 's', 'support@acme.com', 'linked', 'cm-x', 'x', 'new:x', ${now}, ${now})`);
		for (let i = 0; i < TICKET_JOBS_KEPT + 20; i++) {
			c.db.exec(
				`INSERT INTO ticket_jobs (id, ticket_id, kind, message_id, mailbox, payload, status, next_at, created_at, updated_at) VALUES ('cmt:o${i}', 'tkt_other', 'comment', 'o${i}', 'support@acme.com', '{}', 'done', 0, ${now + 1000 + i}, ${now + 1000 + i})`,
			);
		}
		await c.object.alarm(); // prunes
		expect(c.jobs().filter((j) => j.ticket_id === failedId).map((j) => j.status)).toEqual(["failed", "failed"]);
		expect(Number((c.db.prepare("SELECT COUNT(*) AS n FROM ticket_jobs WHERE status != 'pending'").get() as { n: number }).n)).toBeLessThanOrEqual(TICKET_JOBS_KEPT + 2);
		// If its create is gone anyway (an older version pruned it), Retry says so instead of hanging.
		c.db.exec(`DELETE FROM ticket_jobs WHERE kind = 'create' AND ticket_id = '${failedId}'`);
		expect(await c.object.retryTicket(failedId, null)).toMatchObject({ refused: TOO_OLD_REASON });
		expect(c.tickets().find((t) => t.id === failedId)).toMatchObject({ state: "failed", last_error: TOO_OLD_REASON });
	});

	it("never guesses when GitHub drops the marker label: stops for a person, whose Retry then creates", async () => {
		const c = await makeTickets({ dropLabels: true });
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		// The first create shows the label was dropped.
		expect(c.tickets()[0]!.state).toBe("linked");
		// The next one's answer is lost, and GitHub's search shows no issue (it may only be late).
		c.script.push(async () => {
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "b1@x" })]);
		await c.object.alarm();
		c.db.exec(`UPDATE tickets SET create_sent_at = 0`);
		c.dueNow();
		await c.object.alarm();
		const second = c.tickets()[1]!;
		expect(second).toMatchObject({ state: "failed", last_error: MARKER_DROPPED_REASON });
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		// The person looked and pressed Retry: it creates, without another search.
		const searchesBefore = c.searches();
		await c.object.retryTicket(second.id, null);
		expect(c.searches()).toBe(searchesBefore);
		expect(c.github.issues).toHaveLength(2);
	});

	it("forgets that labels were dropped once the connection gets a new token or repository", async () => {
		const c = await makeTickets({ dropLabels: true });
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.tickets()[0]!.state).toBe("linked");
		// Repaired: a token that keeps labels, saved as a new revision of the connection.
		c.ghOpts.dropLabels = false;
		c.state.conn = { ...c.state.conn, updatedAt: "2026-12-21T01:00:00.000Z" };
		// A timeout that never reached GitHub: the search will be empty.
		c.script.push(async () => {
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "b1@x" })]);
		await c.object.alarm();
		c.db.exec(`UPDATE tickets SET create_sent_at = 0`);
		c.dueNow();
		await c.object.alarm();
		c.dueNow();
		await c.object.alarm();
		// Labels work for this revision, so an empty search means "not created": it creates once.
		expect(c.tickets()[1]).toMatchObject({ state: "linked" });
		expect(c.github.issues).toHaveLength(2);
	});

	it("says in the test when labels would be dropped, or the repository is public", async () => {
		const dropped = await makeTickets({ dropLabels: true });
		const r = await dropped.object.checkTickets();
		expect(r).toMatchObject({ ok: true });
		expect(r.detail).toMatch(/cannot set labels/);
		expect(r.detail).not.toMatch(/public/);
		// Remembered: an unclear create on this connection stops instead of guessing.
		expect(dropped.db.prepare("SELECT value FROM ticket_meta WHERE key = 'marker_dropped'").get()).toEqual({ value: expect.stringMatching(/^1:/) });
		const open = await makeTickets({ public: true });
		const p = await open.object.checkTickets();
		expect(p.detail).toMatch(/public/);
		expect(p.detail).not.toMatch(/labels/);
	});

	it("scopes ids and markers to the connection", async () => {
		const a = await makeTickets({ id: `con_${"1".repeat(24)}` });
		const b = await makeTickets({ id: `con_${"2".repeat(24)}` });
		await a.object.enqueueTicket([ev()]);
		await b.object.enqueueTicket([ev()]);
		const [ta, tb] = [a.tickets()[0]!, b.tickets()[0]!];
		expect(ta.client_id).not.toBe(tb.client_id);
		expect(ta.marker).not.toBe(tb.marker);
		expect(ta.id).not.toBe(tb.id);
		await a.object.enqueueTicket([ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		await b.object.enqueueTicket([ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		expect(a.jobs().find((j) => j.kind === "comment")!.id).not.toBe(b.jobs().find((j) => j.kind === "comment")!.id);
	});

	it("holds a preview adapter's work when the deployment turns it off, and sends it once back on", async () => {
		const c = await makeTickets({ adapter: "linear" });
		c.listed.value = false;
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]).toMatchObject({ status: "pending", last_error: NOT_LISTED_REASON("linear") });
		expect(c.alarm()).toBeGreaterThan(Date.now() + 60 * 60_000);
		expect(await c.object.checkTickets()).toMatchObject({ ok: false, error: NOT_LISTED_REASON("linear") });
		c.listed.value = true;
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]!.state).toBe("linked");
	});

	it("does not name a preview adapter in the API document", () => {
		expect(JSON.stringify(openApiDocument)).not.toMatch(/"linear"|Linear:/);
	});
});

describe("a ticket stays in the repository it was created in", () => {
	/** Point the connection at another repository, as Settings does: a new revision. */
	const move = (c: Awaited<ReturnType<typeof makeTickets>>, repo: string) => {
		c.state.conn = { ...c.state.conn, options: { repo }, updatedAt: "2026-12-21T01:00:00.000Z" };
	};
	const reply = (over: Partial<TicketEvent> = {}) => ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com", text: "My address is 1 Main St", ...over });

	it("posts a reply on the issue's own repository after the connection moved, never on the same number elsewhere", async () => {
		const c = await makeTickets();
		c.github.repos.add("acme/public-site");
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		// Somebody else's issue #1 in the other repository.
		c.github.issues.push({ repo: "acme/public-site", number: 1, labels: [], title: "Unrelated", body: "" });
		move(c, "acme/public-site");
		await c.object.enqueueTicket([reply()]);
		await c.object.alarm();
		expect(c.github.comments).toEqual([expect.objectContaining({ repo: "acme/support", issue: 1 })]);
		// A new conversation goes where the connection points now.
		await c.object.enqueueTicket([ev({ emailId: "e3", messageId: "b1@x" })]);
		await c.object.alarm();
		expect(c.github.issues.map((i) => `${i.repo}#${i.number}`)).toEqual(["acme/support#1", "acme/public-site#1", "acme/public-site#2"]);
	});

	it("fails only that reply when the credential cannot reach the old repository, and keeps the connection working", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.github.repos.delete("acme/support");
		c.github.repos.add("acme/new");
		move(c, "acme/new");
		await c.object.enqueueTicket([reply(), ev({ emailId: "e3", messageId: "b1@x" })]);
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(0);
		expect(c.jobs().find((j) => j.kind === "comment")).toMatchObject({ status: "failed", last_error: expect.stringContaining("acme/support") });
		expect(c.pauses).toHaveLength(0);
		expect(c.github.issues.at(-1)).toMatchObject({ repo: "acme/new", number: 1 });
		// In the connection's own repository the same answer still pauses it.
		c.github.repos.delete("acme/new");
		await c.object.enqueueTicket([ev({ emailId: "e4", messageId: "c1@x" })]);
		await c.object.alarm();
		expect(c.pauses).toHaveLength(1);
	});

	it("looks for an unclear create where it was sent, and asks a person when it can no longer look there", async () => {
		for (const reachable of [true, false]) {
			const c = await makeTickets();
			c.script.push(async (_req, _body, fallback) => {
				await fallback();
				throw new Error("timeout");
			});
			await c.object.enqueueTicket([ev()]);
			await c.object.alarm();
			c.github.repos.add("acme/new");
			if (!reachable) c.github.repos.delete("acme/support");
			move(c, "acme/new");
			c.dueNow();
			await c.object.alarm();
			expect(c.github.issues).toHaveLength(1);
			if (reachable) {
				expect(c.tickets()[0]).toMatchObject({ state: "linked", remote_key: "#1" });
				continue;
			}
			expect(c.tickets()[0]).toMatchObject({ state: "failed", last_error: OLD_PLACE_UNCHECKED_REASON("acme/support") });
			expect(c.pauses).toHaveLength(0);
			// The person looked and pressed Retry: it opens where the connection points now.
			expect(await c.object.retryTicket(c.tickets()[0]!.id, null)).toMatchObject({ state: "linked" });
			expect(c.github.issues.at(-1)).toMatchObject({ repo: "acme/new" });
		}
	});

	it("follows a renamed repository's redirect to the same issue, and no redirect to another host", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.github.repos.add("acme/helpdesk");
		c.github.renamed.set("acme/support", "acme/helpdesk");
		move(c, "acme/helpdesk");
		await c.object.enqueueTicket([reply()]);
		await c.object.alarm();
		expect(c.github.comments).toEqual([expect.objectContaining({ repo: "acme/helpdesk", issue: 1 })]);
		expect(c.github.comments[0]!.body).toContain("1 Main St");
		c.script.push(async () => new Response("", { status: 307, headers: { location: "https://evil.example/x" } }));
		await c.object.enqueueTicket([reply({ emailId: "e3", messageId: "a3@x" })]);
		await c.object.alarm();
		expect(c.sent.some((s) => s.url.includes("evil.example"))).toBe(false);
	});
});

describe("second review round", () => {
	it("finds an issue whose marker label was taken off by the marker in its text", async () => {
		const c = await makeTickets();
		c.script.push(async (_req, _body, fallback) => {
			await fallback();
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.github.issues[0]!.labels = [];
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]).toMatchObject({ state: "linked", remote_key: "#1" });
		expect(c.creates()).toBe(1);
	});

	it("reads GitHub's text search: only issues with the marker count, and an unfinished search is no answer", () => {
		const h = new Headers();
		const answer = (items: unknown[], incomplete = false) => JSON.stringify({ incomplete_results: incomplete, items });
		const ours = { number: 7, body: "x <sub>CloudMail cm-1</sub>" };
		expect(githubAdapter.parseSearchText!(200, h, answer([{ number: 3, body: "cm 1" }, ours]), "cm-1")).toMatchObject({ kind: "found", ticket: { remoteId: "7" } });
		expect(githubAdapter.parseSearchText!(200, h, answer([{ number: 3, body: "other" }]), "cm-1")).toEqual({ kind: "none" });
		expect(githubAdapter.parseSearchText!(200, h, answer([], true), "cm-1").kind).toBe("inconclusive");
		// A token that cannot search proves nothing; a rate limit or an outage waits.
		for (const status of [403, 404, 422]) expect(githubAdapter.parseSearchText!(status, h, "{}", "cm-1")).toMatchObject({ kind: "refused", status });
		expect(githubAdapter.parseSearchText!(403, new Headers({ "retry-after": "30" }), "{}", "cm-1")).toMatchObject({ kind: "inconclusive", retryAfterMs: 30_000 });
		expect(githubAdapter.parseSearchText!(502, h, "", "cm-1").kind).toBe("inconclusive");
	});

	it("creates nothing when GitHub refuses the text search: asks a person, whose Retry then creates", async () => {
		const c = await makeTickets();
		c.script.push(async (_req, _body, fallback) => {
			await fallback();
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		// The label is gone, and the search that would find the issue by its text is refused.
		c.github.issues[0]!.labels = [];
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		c.dueNow();
		c.script.push(
			async (_req, _body, fallback) => fallback(),
			async () => Response.json({ message: "Validation Failed" }, { status: 422 }),
		);
		await c.object.alarm();
		for (let i = 0; i < 3; i++) {
			c.dueNow();
			await c.object.alarm();
		}
		expect(c.creates()).toBe(1);
		expect(c.tickets()[0]).toMatchObject({ state: "failed", last_error: SEARCH_REFUSED_REASON });
		expect(c.state.conn.status).toBe("active");
		await c.object.retryTicket(c.tickets()[0]!.id);
		expect(c.creates()).toBe(2);
		expect(c.tickets()[0]).toMatchObject({ state: "linked" });
	});

	it("remembers that a create's label would be dropped after the token is replaced", async () => {
		const c = await makeTickets({ dropLabels: true });
		await c.object.checkTickets();
		c.script.push(async () => {
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.ghOpts.dropLabels = false;
		c.state.conn = { ...c.state.conn, updatedAt: "2026-12-21T01:00:00.000Z" };
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]).toMatchObject({ state: "failed", last_error: MARKER_DROPPED_REASON });
	});

	it("lists the caller's tickets even when 200 newer ones belong to a mailbox it no longer covers", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		const later = Date.now() + 60_000;
		for (let i = 0; i < TICKETS_LISTED + 5; i++) {
			c.db.exec(
				`INSERT INTO tickets (id, scope, mailbox, state, marker, client_id, create_job_id, created_at, updated_at) VALUES ('tkt_n${i}', 's', 'sales@acme.com', 'linked', 'cm-x', 'x', 'new:${i}', ${later}, ${later})`,
			);
		}
		expect((await c.object.listTickets(50, ["Support@acme.com"])).map((t) => t.mailbox)).toEqual(["support@acme.com"]);
		expect(await c.object.listTickets(50, null)).toHaveLength(50);
		expect(await c.object.listTickets(50, [])).toEqual([]);
	});

	it("keeps the ticket's reason on replies that expired with it, so Retry sends them too", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response("down", { status: 503 }));
		await c.object.enqueueTicket([ev(), reply2()]);
		await c.object.alarm();
		c.db.exec(`UPDATE ticket_jobs SET created_at = created_at - ${4 * 24 * 60 * 60_000}`);
		await c.object.alarm();
		expect(c.jobs().find((j) => j.kind === "comment")).toMatchObject({ status: "failed", last_error: TICKET_FAILED_REASON });
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		await c.object.retryTicket(c.tickets()[0]!.id, null);
		for (let i = 0; i < 3; i++) {
			c.dueNow();
			await c.object.alarm();
		}
		expect(c.github.comments).toHaveLength(1);
	});
});

function reply2() {
	return ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" });
}

describe("third review round", () => {
	const timeoutAfterCreate: Script = async (_req, _body, fallback) => {
		await fallback();
		throw new Error("timeout");
	};
	const newRevision = (c: Awaited<ReturnType<typeof makeTickets>>, n: number) => {
		c.state.conn = { ...c.state.conn, updatedAt: `2026-12-21T0${n}:00:00.000Z` };
	};

	it("creates no second issue wherever in a search the settle time passes", async () => {
		// The label is gone, so only the text search finds the issue. The clock
		// passes the settle time at the n-th time anything asks for it.
		for (let n = 1; n <= 40; n++) {
			const c = await makeTickets();
			c.script.push(timeoutAfterCreate);
			await c.object.enqueueTicket([ev()]);
			await c.object.alarm();
			c.github.issues[0]!.labels = [];
			c.dueNow();
			const start = Date.now();
			c.db.exec(`UPDATE tickets SET create_sent_at = ${start - SEARCH_SETTLE_MS + 60_000}`);
			let reads = 0;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => (++reads >= n ? start + 120_000 : start));
			await c.object.alarm();
			c.dueNow();
			await c.object.alarm();
			// Whatever happened above, the time has passed by now.
			clock.mockImplementation(() => start + 120_000);
			c.dueNow();
			await c.object.alarm();
			clock.mockRestore();
			expect(c.creates(), `clock passes at read ${n}`).toBe(1);
			expect(c.tickets()[0], `clock passes at read ${n}`).toMatchObject({ state: "linked", remote_key: "#1" });
		}
	}, 30_000);

	it("remembers a dropped label for an unclear create even after a later token's answer replaces it", async () => {
		const c = await makeTickets({ dropLabels: true });
		c.script.push(timeoutAfterCreate);
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		// The same token is then seen to lose labels, and is replaced by one that keeps them.
		await c.object.checkTickets();
		newRevision(c, 1);
		c.ghOpts.dropLabels = false;
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "b1@x" })]);
		await c.object.alarm();
		expect(c.tickets().find((t) => t.state === "linked")).toBeDefined();
		// The first issue's text no longer has the marker either: no search can find it.
		c.github.issues[0]!.body = "edited";
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets().find((t) => t.state !== "linked")).toMatchObject({ state: "failed", last_error: MARKER_DROPPED_REASON });
		expect(c.creates()).toBe(2);
	});

	it("does not hold a create sent with another token to that fact", async () => {
		const c = await makeTickets();
		// Never reached GitHub, so creating again is right.
		c.script.push(async () => {
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		newRevision(c, 1);
		c.ghOpts.dropLabels = true;
		await c.object.checkTickets();
		c.db.exec("UPDATE tickets SET create_sent_at = 0");
		for (let i = 0; i < 2; i++) {
			c.dueNow();
			await c.object.alarm();
		}
		expect(c.tickets()[0]).toMatchObject({ state: "linked" });
	});

	it("opens a new ticket for a reply after a quiet year, though nothing ran in between", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev(), ev({ emailId: "w1", messageId: "w1@x" })]);
		await c.object.alarm();
		const age = (ms: number) => c.db.exec(`UPDATE tickets SET updated_at = updated_at - ${ms}`);
		age(TICKET_KEEP_MS - 60_000);
		await c.object.enqueueTicket([reply2()]);
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(1);
		expect(c.github.issues).toHaveLength(2);
		age(TICKET_KEEP_MS + 60_000);
		await c.object.enqueueTicket([ev({ emailId: "e3", messageId: "a3@x", inReplyTo: "a2@x" })]);
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(1);
		expect(c.github.issues).toHaveLength(3);
	});

	it("keeps an old conversation whose work is still waiting", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response("down", { status: 503 }));
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.db.exec(`UPDATE tickets SET updated_at = updated_at - ${TICKET_KEEP_MS + 60_000}`);
		await c.object.enqueueTicket([reply2()]);
		expect(c.tickets()).toHaveLength(1);
		expect(c.jobs().map((j) => j.kind)).toEqual(["create", "comment"]);
	});

	it("says why a reply was not added, until a retry adds it", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.script.push(async () => Response.json({ message: "Validation Failed" }, { status: 422 }));
		await c.object.enqueueTicket([reply2()]);
		await c.object.alarm();
		const reason = c.jobs().find((j) => j.kind === "comment")!.last_error;
		expect(reason).toBeTruthy();
		expect((await c.object.listTickets(50, null))[0]).toMatchObject({ state: "linked", lastError: reason, comments: { failed: 1 } });
		await c.object.retryTicket(c.tickets()[0]!.id, null);
		expect((await c.object.listTickets(50, null))[0]).toMatchObject({ state: "linked", lastError: null, comments: { sent: 1, failed: 0 } });
	});
});

describe("group mail with no Message-ID", () => {
	const raw = new TextEncoder().encode("From: a@b.com\r\nSubject: hi\r\n\r\nhello");

	it("makes one ticket from every member's copy, and one per address", async () => {
		const c = await makeTickets({ mailboxes: null });
		const id = await inboundEventId("team@acme.com", null, raw);
		const other = await inboundEventId("sales@acme.com", null, raw);
		const copy = (n: number, receivedId: string, deliveredTo = "team@acme.com") =>
			ev({ mailbox: `m${n}@acme.com`, emailId: `copy${n}`, messageId: null, receivedId, deliveredTo });
		await c.object.enqueueTicket([copy(1, id), copy(2, id)]);
		await c.object.enqueueTicket([copy(3, id)]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		await c.object.enqueueTicket([copy(1, other, "sales@acme.com")]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(2);
		// Without a valid shared id, each message is its own conversation, as before.
		const nonsense = { receivedId: "evt_recv_nonsense" };
		await c.object.enqueueTicket([{ ...copy(4, id), receivedId: undefined }, { ...copy(5, id), ...nonsense }, { ...copy(6, id), ...nonsense }]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(5);
	});

	it("carries the shared id in the job, and still reads jobs queued without one", async () => {
		const id = await inboundEventId("team@acme.com", null, raw);
		expect(ticketJobSource(jobId("e1", "ticket", CON, ticketJobScope("Team@acme.com", id)), CON)).toEqual({ deliveredTo: "team@acme.com", receivedId: id });
		expect(ticketJobSource(jobId("e1", "ticket", CON, ticketJobScope("team@acme.com")), CON)).toEqual({ deliveredTo: "team@acme.com", receivedId: null });
		expect(ticketJobSource(`e1:notify:${CON}`, CON)).toEqual({ deliveredTo: null, receivedId: null });
	});
});

describe("a switched-off preview adapter in rules", () => {
	const connection = (adapter: AdapterType) => ({ id: CON, adapter, mailboxes: null, options: {} });
	const env = (adapter: AdapterType, preview?: string) =>
		({
			CLOUDMAIL_PREVIEW_ADAPTERS: preview,
			MAILBOX: { idFromName: (n: string) => n, get: () => ({}) },
			WEBHOOKS: { idFromName: (n: string) => n, get: () => ({ getConnection: async () => connection(adapter) }) },
			BUCKET: { head: async () => null },
		}) as never;
	const action = [{ type: "create_ticket", value: CON }];

	it("cannot be named by a rule, and can once it is on", async () => {
		expect(await ruleTargetError(env("linear"), "support@acme.com", action, null)).toMatch(/Linear is not turned on/);
		expect(await ruleTargetError(env("linear", "linear"), "support@acme.com", action, null)).toBeNull();
		expect(await ruleTargetError(env("github"), "support@acme.com", action, null)).toBeNull();
	});

	it("is not offered in the rule form", () => {
		const all = [connection("github"), connection("linear"), connection("slack")];
		expect(offeredConnections(all, null).map((c) => c.adapter)).toEqual(["github", "slack"]);
		expect(offeredConnections(all, ["github"]).map((c) => c.adapter)).toEqual(["github", "slack"]);
		expect(offeredConnections(all, ["github", "linear"]).map((c) => c.adapter)).toEqual(["github", "linear", "slack"]);
	});
});

describe("no duplicates on GitHub", () => {
	it("after an ambiguous failure, finds the issue by its marker and never creates a second", async () => {
		const c = await makeTickets();
		// GitHub creates the issue, but the answer never arrives.
		c.script.push(async (_req, _body, fallback) => {
			await fallback();
			throw new Error("Network connection lost.");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.github.issues).toHaveLength(1);
		expect(c.tickets()[0]).toMatchObject({ state: "creating", maybe_created: 1 });
		c.dueNow();
		await c.object.alarm();
		expect(c.searches()).toBe(1);
		expect(c.tickets()[0]).toMatchObject({ state: "linked", remote_key: "#1" });
		c.dueNow();
		await c.object.alarm();
		expect(c.creates()).toBe(1);
		expect(c.github.issues).toHaveLength(1);
	});

	it("treats a 5xx on create as ambiguous too", async () => {
		const c = await makeTickets();
		c.script.push(async (_req, _body, fallback) => {
			await fallback();
			return new Response("Bad Gateway", { status: 502 });
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]!.state).toBe("linked");
		expect(c.github.issues).toHaveLength(1);
	});

	it("waits after an inconclusive search, and creates nothing meanwhile", async () => {
		const c = await makeTickets();
		c.script.push(async () => {
			throw new Error("reset");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		for (const answer of [new Response("oops", { status: 500 }), new Response("{}", { status: 200 })]) {
			c.script.push(async () => answer);
			c.dueNow();
			await c.object.alarm();
			expect(c.tickets()[0]!.state).toBe("searching");
		}
		// A network failure during the search is not an answer either.
		c.script.push(async () => {
			throw new Error("timeout");
		});
		c.dueNow();
		await c.object.alarm();
		expect(c.tickets()[0]!.state).toBe("searching");
		expect(c.creates()).toBe(1);
		expect(c.searches()).toBe(3);
		expect(c.jobs()[0]).toMatchObject({ status: "pending", attempts: 4 });
	});

	it("resumes at the search after a crash right after the state was written", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await dieDuringCreate(c);
		expect(c.tickets()[0]!.state).toBe("creating");
		// A new instance on the same storage, once the claim has run out.
		const revived = c.make();
		c.dueNow();
		await revived.alarm();
		expect(c.sent.slice(-1)[0]).toMatchObject({ method: "GET" });
		expect(c.sent.slice(-1)[0]!.url).toContain(`labels=${c.tickets()[0]!.marker}`);
		expect(c.tickets()[0]!.state).toBe("linked");
		expect(c.creates()).toBe(1);
	});

	it("retries a failed ticket on request, searching first when it may exist", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response('{"message":"Validation Failed"}', { status: 422 }));
		await c.object.enqueueTicket([ev(), ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		await c.object.alarm();
		const [failed] = await c.object.listTickets();
		expect(failed).toMatchObject({ state: "failed", lastError: "Validation Failed" });
		await c.object.alarm();
		expect(c.jobs().find((j) => j.kind === "comment")).toMatchObject({ status: "failed", last_error: TICKET_FAILED_REASON });
		// Not the caller's mailbox: not found.
		expect(await c.object.retryTicket(failed!.id, ["other@acme.com"])).toBeNull();
		const retried = await c.object.retryTicket(failed!.id, null);
		expect(retried).toMatchObject({ state: "linked", remoteKey: "#1" });
		await c.object.alarm();
		expect(c.github.comments).toHaveLength(1);
		expect(c.creates()).toBe(2);
		expect(c.searches()).toBe(0);
	});

	it("pauses the connection when GitHub refuses the token, keeping the ticket to create later", async () => {
		const c = await makeTickets();
		c.script.push(async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.pauses).toHaveLength(1);
		expect(c.tickets()[0]).toMatchObject({ state: "pending" });
		expect(c.jobs()[0]).toMatchObject({ status: "pending", last_error: "Bad credentials" });
	});
});

describe("Linear: a client-named issue", () => {
	it("names the same issue on every attempt, and counts 'already exists' as created", async () => {
		const c = await makeTickets({ adapter: "linear" });
		// Linear creates the issue; the answer is lost.
		c.script.push(async (_req, _body, fallback) => {
			await fallback();
			throw new Error("timeout");
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.linear.issues.size).toBe(1);
		expect(c.tickets()[0]!.state).toBe("creating");
		c.dueNow();
		await c.object.alarm();
		const ids = c.sent.filter((s) => s.body.includes("issueCreate")).map((s) => (JSON.parse(s.body) as { variables: { input: { id: string } } }).variables.input.id);
		expect(ids).toHaveLength(2);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[0]).toBe(c.tickets()[0]!.client_id);
		expect(ids[0]).toBe(await uuidV5(c.jobs()[0]!.id));
		// "Already exists" was read back, not created again.
		expect(c.sent.slice(-1)[0]!.body).toContain("CloudMailIssue(");
		expect(c.tickets()[0]).toMatchObject({ state: "linked", remote_key: "ENG-1" });
		expect(c.linear.issues.size).toBe(1);
		// A reply is a comment with its own client id.
		await c.object.enqueueTicket([ev({ emailId: "e2", messageId: "a2@x", inReplyTo: "a1@shop.example.com" })]);
		await c.object.alarm();
		expect(c.linear.comments.size).toBe(1);
	});

	it("sends the key without Bearer", async () => {
		const c = await makeTickets({ adapter: "linear" });
		const seen: string[] = [];
		c.script.push(async (req, _body, fallback) => {
			seen.push(req.headers.get("authorization") ?? "");
			return fallback();
		});
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(seen).toEqual([LIN_KEY]);
	});
});

describe("the ticket queue's edges", () => {
	it("never stores the credential in an error", async () => {
		const c = await makeTickets();
		c.script.push(async () => {
			throw new Error(`connect failed: Authorization: Bearer ${GH_TOKEN}`);
		});
		c.script.push(async () => new Response(`{"message":"token ${GH_TOKEN} is not valid here"}`, { status: 422 }));
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		c.dueNow();
		c.db.exec(`UPDATE tickets SET create_sent_at = 0`);
		await c.object.alarm();
		await c.object.alarm();
		const dump = JSON.stringify([c.tickets(), c.jobs(), await c.object.listTickets()]);
		expect(dump).toContain("…");
		expect(dump).not.toContain(GH_TOKEN);

		const l = await makeTickets({ adapter: "linear" });
		l.script.push(async () => Response.json({ errors: [{ message: `bad key ${LIN_KEY}`, extensions: { code: "INVALID_INPUT" } }] }));
		await l.object.enqueueTicket([ev()]);
		await l.object.alarm();
		expect(JSON.stringify([l.tickets(), l.jobs()])).not.toContain(LIN_KEY);
	});

	it("fails work of the wrong kind instead of looping", async () => {
		const gh = await makeTickets();
		await gh.object.enqueue([{ id: "msg:1", event: { mailbox: "support@acme.com", emailId: "e", rule: null, subject: "s", from: "a@b", fromName: null, snippet: "", receivedAt: "", link: null } }]);
		await gh.object.alarm();
		expect(gh.sent).toHaveLength(0);
		expect(gh.db.prepare("SELECT status, last_error FROM notify_jobs").get()).toEqual({ status: "failed", last_error: NOT_NOTIFY_REASON });

		const slack = await makeTickets({ adapter: "slack" });
		await slack.object.enqueueTicket([ev()]);
		await slack.object.alarm();
		expect(slack.sent).toHaveLength(0);
		expect(slack.jobs()[0]).toMatchObject({ status: "failed", last_error: NOT_TICKETS_REASON });
		expect(slack.alarm()).toBeNull();
	});

	it("opens nothing for a mailbox the connection no longer covers", async () => {
		const c = await makeTickets({ mailboxes: ["sales@acme.com"] });
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.tickets()[0]).toMatchObject({ state: "failed", last_error: "This connection no longer covers support@acme.com." });
		// Not listed for someone who sees only the mailboxes it covers now.
		expect(await c.object.listTickets(50, ["sales@acme.com"])).toEqual([]);
	});

	it("checks a ticket connection without opening a ticket", async () => {
		const c = await makeTickets();
		expect(await c.object.checkTickets()).toMatchObject({ ok: true, detail: expect.stringContaining("acme/support") });
		expect(c.sent).toEqual([expect.objectContaining({ method: "GET", url: "https://api.github.com/repos/acme/support" })]);
		expect(c.github.issues).toHaveLength(0);
	});

	it("counts a redirected request that fails, so a pass of them stays under 50 subrequests", async () => {
		const c = await makeTickets();
		await c.object.enqueueTicket([ev()]);
		await c.object.alarm();
		await c.object.enqueueTicket(Array.from({ length: 20 }, (_, i) => ev({ emailId: `r${i}`, messageId: `r${i}@x`, inReplyTo: "a1@shop.example.com" })));
		for (let i = 0; i < 20; i++) {
			c.script.push(
				async () => new Response("", { status: 307, headers: { location: "https://api.github.com/repos/acme/helpdesk/issues/1/comments" } }),
				async () => {
					throw new Error("timeout");
				},
			);
		}
		c.resetCalls();
		await c.object.alarm();
		expect(c.calls.fetch).toBeGreaterThan(10);
		expect(c.subrequests(), JSON.stringify(c.calls)).toBeLessThanOrEqual(50);
	});

	it("keeps every pass under the Workers Free plan's 50 subrequests, with mixed work", async () => {
		const NOTE = { mailbox: "support@acme.com", emailId: "n", rule: null, subject: "s", from: "a@b", fromName: null, snippet: "", receivedAt: "", link: null };
		// GitHub: new tickets, tickets that must search first, replies, and notify jobs it fails.
		const gh = await makeTickets();
		await gh.object.enqueueTicket(Array.from({ length: 30 }, (_, i) => ev({ emailId: `e${i}`, messageId: `m${i}@x` })));
		await gh.object.alarm();
		gh.db.exec(`UPDATE tickets SET state = 'creating', create_sent_at = 0 WHERE state != 'linked'`);
		await gh.object.enqueueTicket(Array.from({ length: 10 }, (_, i) => ev({ emailId: `r${i}`, messageId: `r${i}@x`, inReplyTo: `m${i}@x` })));
		await gh.object.enqueue(Array.from({ length: 10 }, (_, i) => ({ id: `msg:${i}`, event: NOTE })));
		for (let pass = 0; pass < 12 && gh.alarm() !== null; pass++) {
			gh.dueNow();
			gh.resetCalls();
			await gh.object.alarm();
			expect(gh.subrequests(), `GitHub pass ${pass}: ${JSON.stringify(gh.calls)}`).toBeLessThanOrEqual(50);
		}
		expect(gh.github.issues).toHaveLength(30);
		expect(gh.github.comments).toHaveLength(10);

		// Linear: every create is answered "already exists" and read back (two requests a step).
		const lin = await makeTickets({ adapter: "linear" });
		await lin.object.enqueueTicket(Array.from({ length: 40 }, (_, i) => ev({ emailId: `e${i}`, messageId: `m${i}@x` })));
		for (const t of lin.tickets()) lin.linear.issues.set(t.client_id, { identifier: `ENG-${lin.linear.issues.size + 1}`, title: "x" });
		await lin.object.enqueue(Array.from({ length: 5 }, (_, i) => ({ id: `msg:${i}`, event: NOTE })));
		for (let pass = 0; pass < 10 && lin.alarm() !== null; pass++) {
			lin.dueNow();
			lin.resetCalls();
			await lin.object.alarm();
			expect(lin.subrequests(), `Linear pass ${pass}: ${JSON.stringify(lin.calls)}`).toBeLessThanOrEqual(50);
		}
		expect(lin.tickets().every((t) => t.state === "linked")).toBe(true);
		expect(lin.linear.issues.size).toBe(40);
	});

	it("ignores malformed hand-offs", async () => {
		const c = await makeTickets();
		expect(await c.object.enqueueTicket([null, 5, { mailbox: "x" }, "nope"] as never)).toEqual({ queued: 0 });
		expect(await c.object.enqueueTicket("nope" as never)).toEqual({ queued: 0 });
	});
});
