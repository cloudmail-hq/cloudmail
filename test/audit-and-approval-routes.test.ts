/**
 * Over HTTP: security events reach the audit log, the access log filters them,
 * an OAuth app's "send without approval" flag is session-only, and the
 * approvals routes approve once, reject, and refuse self-approval.
 *
 * Assembled like `test/auth-routes.test.ts`: the real auth middleware and
 * routes, the real API app, a real AuthStore over node:sqlite, and approvals
 * in real SQLite with the MailboxDO migrations applied.
 */

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app as apiApp } from "../workers/index";
import { createAuthGate, createAuthenticate, type AuthDeps } from "../workers/auth/middleware";
import { createAuthRoutes } from "../workers/auth/routes";
import { hotp, base32Decode, totpStep } from "../workers/auth/totp";
import { csrfGuard } from "../workers/lib/csrf";
import type { MailboxContext } from "../workers/lib/mailbox";
import * as approvalsDo from "../workers/durableObject/approvals";
import * as referencesDo from "../workers/durableObject/references";
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations";
import { auditEntryMatches } from "../workers/lib/audit";
import { decisionRefusal, tokensRelated } from "../workers/routes/approvals";
import type { Env } from "../workers/types";
import { sqliteAuthStore } from "./helpers/suppression-store";
import { prepareOutgoingHtml } from "../shared/outgoing-html";
import { APP_VERSION } from "../shared/app-version";
import { UNCONFIRMED_SEND_NOTICE } from "../shared/send-errors";
import { minorRelease } from "../shared/cli-version";
import { handleHeldImage } from "../workers/routes/held-image";

const ORIGIN = "https://mail.example.com";
const SETUP_TOKEN = "correct-horse-battery-staple";
const OWNER = { email: "owner@example.com", name: "Olivia Owner", password: "owner-password-1" };
const SUPPORT = "support@example.com";

function fakeBucket() {
	const store = new Map<string, string>([[`mailboxes/${SUPPORT}.json`, JSON.stringify({ fromName: "Support" })]]);
	// Binary objects (held attachments), readable as a body like R2 returns them.
	const blobs = new Map<string, Uint8Array>();
	return {
		store,
		blobs,
		async head(key: string) {
			return store.has(key) || blobs.has(key) ? { key } : null;
		},
		async get(key: string) {
			const bytes = blobs.get(key);
			if (bytes) return { body: new Response(bytes).body, size: bytes.byteLength, httpEtag: '"e"' };
			const raw = store.get(key);
			return raw === undefined ? null : { json: async () => JSON.parse(raw) };
		},
		async put(key: string, value: string | ArrayBuffer | Uint8Array) {
			if (typeof value === "string") store.set(key, value);
			else blobs.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) {
				store.delete(k);
				blobs.delete(k);
			}
		},
		async list({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) {
			const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
			return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: false as const };
		},
	};
}

function doContext() {
	const db = new DatabaseSync(":memory:");
	const exec = (query: string, ...bindings: unknown[]) => {
		const q = query.trim();
		if (/^(select|with)/i.test(q) || /\breturning\b/i.test(q)) {
			const rows = db.prepare(q).all(...(bindings as never[])) as Record<string, unknown>[];
			return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
		}
		if (bindings.length === 0) db.exec(q);
		else db.prepare(q).run(...(bindings as never[]));
		return { toArray: () => [], one: () => undefined, [Symbol.iterator]: () => [][Symbol.iterator]() };
	};
	const ctx = { storage: { sql: { exec }, transactionSync: <T>(fn: () => T) => fn() } } as unknown as DurableObjectState;
	applyMigrations(ctx.storage.sql, mailboxMigrations, ctx.storage);
	return ctx;
}

function build(opts: { tracking?: boolean; /** What the mail service does with a message; default: takes it. */ send?: (message: { to: unknown }) => unknown } = {}) {
	const store = sqliteAuthStore();
	const bucket = fakeBucket();
	const ctx = doContext();
	const clock = { now: Date.UTC(2026, 9, 26) };
	const sent: { to: unknown; subject: string; html?: string }[] = [];
	const deliveries: unknown[] = [];
	const stub = {
		getSendApproval: async (id: string) => approvalsDo.getApproval(ctx, id),
		listSendApprovals: async (o: never) => approvalsDo.listApprovals(ctx, o),
		countPendingSendApprovals: async () => approvalsDo.countPendingApprovals(ctx),
		claimSendApproval: async (id: string, o: never) => approvalsDo.claimApproval(ctx, id, o),
		finishSendApproval: async (id: string, fence: string, o: never) => approvalsDo.finishApproval(ctx, id, fence, o),
		createSendApproval: async (i: approvalsDo.CreateApprovalInput) => approvalsDo.createApproval(ctx, i),
		updatePendingSendApproval: async (id: string, u: never) => approvalsDo.updatePendingApproval(ctx, id, u),
		recordDelivery: async (_id: string, outcome: unknown) => void deliveries.push(outcome),
		deleteEmail: async () => ({ attachmentKeys: [] }),
		messageSent: async () => null,
		markThreadRead: async () => null,
		createScheduledEmail: async () => null,
		rejectSendApproval: async (id: string, o: never) => approvalsDo.rejectApproval(ctx, id, o),
		reopenSendApproval: async (id: string) => approvalsDo.reopenApproval(ctx, id),
		// What a replayed send_email touches. The provider send is counted.
		checkSendRateLimit: async () => null,
		createEmail: async () => null,
		appendDeliveryEvent: async () => null,
		getTrackingSettings: async () => ({ openTracking: !!opts.tracking, clickTracking: !!opts.tracking, attachmentTracking: false }),
		resolveHeldConversations: async (held: referencesDo.HeldThreading[]) => held.map((x) => referencesDo.resolveHeldConversation(ctx, x)),
		getDeliverySummaries: async (ids: string[]) => ids.map((id) => ({ id, deliveryStatus: "sent", deliveryError: null, providerMessageId: "prov-1" })),
		getOrCreateTrackingSecret: async () => "s".repeat(64),
		idempotencyBegin: async () => ({ kind: "proceed" }),
		idempotencyComplete: async () => true,
		idempotencyRelease: async () => undefined,
	};
	const env = {
		EMAIL: {
			async send(message: { to: unknown; subject: string; html?: string }) {
				sent.push(message);
				await opts.send?.(message);
				return { messageId: `msg-${sent.length}` };
			},
		},
		AI: { run: async (_m: string, input: { messages: { content: string }[] }) => ({ response: input.messages.at(-1)?.content ?? "" }) },
		DOMAINS: "example.com",
		SETUP_TOKEN,
		AUTH_SECRET: "test-auth-secret",
		IMAGE_PROXY_SECRET: "test-image-proxy-secret",
		BUCKET: bucket,
		MAILBOX: { idFromName: (name: string) => ({ name }), get: () => stub },
		AUTH_STORE: { idFromName: (n: string) => n, get: () => store },
	} as unknown as Env;

	const deps: AuthDeps = { getStore: () => store, isDev: false, now: () => clock.now };
	const app = new Hono<MailboxContext>();
	app.use("*", csrfGuard);
	// As in workers/app.ts: the signed frame route, ahead of the session sign-in.
	app.get("/held/:mailbox/:approval/:m/:a", (c) => handleHeldImage(c as never));
	app.use("*", createAuthenticate(deps));
	app.route("/api/auth", createAuthRoutes(deps));
	app.use("*", createAuthGate(deps));
	app.route("/", apiApp);

	const pending: Promise<unknown>[] = [];
	const executionCtx = {
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
		passThroughOnException: () => undefined,
	} as unknown as ExecutionContext;
	const request = (path: string, init: RequestInit & { cookie?: string; bearer?: string; origin?: string } = {}) => {
		const { cookie, bearer, origin = ORIGIN, ...rest } = init;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"Sec-Fetch-Site": "same-origin",
			"cf-connecting-ip": "203.0.113.7",
			...(rest.headers as Record<string, string>),
		};
		if (cookie) headers.Cookie = cookie;
		if (bearer) headers.Authorization = `Bearer ${bearer}`;
		return Promise.resolve(app.fetch(new Request(`${origin}${path}`, { ...rest, headers }), env, executionCtx));
	};
	const settle = async () => {
		while (pending.length) await Promise.all(pending.splice(0));
	};
	return { request, store, bucket, ctx, clock, env, sent, deliveries, settle, pending };
}

type H = ReturnType<typeof build>;

const post = (body: unknown, extra: RequestInit & { cookie?: string; bearer?: string } = {}) => ({
	method: "POST",
	body: JSON.stringify(body),
	...extra,
});

function cookieFrom(res: Response): string {
	const header = res.headers.get("set-cookie");
	if (!header) throw new Error("no Set-Cookie");
	return header.split(";")[0];
}

async function setupOwner(h: H): Promise<string> {
	const res = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, ...OWNER }));
	expect(res.status).toBe(201);
	return cookieFrom(res);
}

async function instanceAudit(h: H) {
	await h.settle();
	return [...h.bucket.store.entries()]
		.filter(([k]) => k.startsWith("audit/_instance/"))
		.map(([, v]) => JSON.parse(v) as { action: string; actor: string | null; target?: string; detail?: Record<string, unknown> });
}

describe("security events are audited", () => {
	let h: H;
	beforeEach(() => {
		h = build();
	});

	it("records sign-in success, failure and sign-out with the IP, never the password", async () => {
		await setupOwner(h);
		expect((await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-x" }))).status).toBe(401);
		const cookie = cookieFrom(await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password })));
		await h.request("/api/auth/logout", post({}, { cookie }));

		const entries = await instanceAudit(h);
		expect(entries.find((e) => e.action === "auth.login_failed")).toMatchObject({
			actor: null,
			target: OWNER.email,
			detail: { reason: "wrong_password", ip: "203.0.113.7" },
		});
		expect(entries.find((e) => e.action === "auth.login")).toMatchObject({ actor: OWNER.email, detail: { method: "password" } });
		expect(entries.some((e) => e.action === "auth.logout" && e.actor === OWNER.email)).toBe(true);
		expect(JSON.stringify(entries)).not.toContain("wrong-password-x");
	});

	it("records password change, session revocation and token create/revoke", async () => {
		const cookie = await setupOwner(h);
		await h.request("/api/auth/password", post({ currentPassword: OWNER.password, newPassword: "owner-password-2" }, { cookie }));
		await h.request("/api/auth/sessions/revoke-others", post({}, { cookie }));
		const created = await h.request("/api/auth/tokens", post({ name: "ci", scopes: ["mail:read"] }, { cookie }));
		const { token } = (await created.json()) as { token: { id: string } };
		await h.request(`/api/auth/tokens/${token.id}`, { method: "DELETE", cookie });

		const entries = await instanceAudit(h);
		expect(entries.map((e) => e.action)).toEqual(
			expect.arrayContaining(["auth.password_change", "auth.session_revoke", "auth.token_create", "auth.token_revoke"]),
		);
		expect(entries.find((e) => e.action === "auth.token_create")?.detail).toMatchObject({ name: "ci", scopes: "mail:read" });
		expect(JSON.stringify(entries)).not.toMatch(/ttk_/);
	});

	it("records 2FA enable and disable", async () => {
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		const code = (t: number) => hotp(base32Decode(secret), totpStep(t));
		expect((await h.request("/api/auth/2fa/enable", post({ code: await code(h.clock.now) }, { cookie }))).status).toBe(200);
		h.clock.now += 60_000;
		expect(
			(await h.request("/api/auth/2fa/disable", post({ password: OWNER.password, code: await code(h.clock.now) }, { cookie }))).status,
		).toBe(204);
		const actions = (await instanceAudit(h)).map((e) => e.action);
		expect(actions).toContain("auth.2fa_enable");
		expect(actions).toContain("auth.2fa_disable");
	});

	it("the access log filters by category and actor", async () => {
		const cookie = await setupOwner(h);
		await h.request("/api/auth/login", post({ email: "someone@else.example", password: "nope-nope-nope" }));
		await h.settle();
		const security = (await (await h.request("/api/v1/access/audit?category=security", { cookie })).json()) as { action: string }[];
		expect(security.length).toBeGreaterThan(0);
		expect(security.every((e) => e.action.startsWith("auth."))).toBe(true);
		const byTarget = (await (await h.request("/api/v1/access/audit?actor=someone%40else", { cookie })).json()) as { action: string }[];
		expect(byTarget.map((e) => e.action)).toEqual(["auth.login_failed"]);
	});

	it("filter matching covers the token and OAuth app", () => {
		const entry = { id: "1", at: 0, action: "agent.send_held" as const, actor: "o@x.com", actorRole: "owner" as const, mailboxId: "m@x.com", detail: { oauthClientName: "Hermes" } };
		expect(auditEntryMatches(entry, { category: "agent", actor: "hermes" })).toBe(true);
		expect(auditEntryMatches(entry, { category: "security" })).toBe(false);
	});
});

describe("OAuth app send permission", () => {
	it("only a browser session can let an app send without approval", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const owner = (await h.store.getLoginCandidate(OWNER.email))!.user;
		const grant = await h.store.createOAuthGrant({ userId: owner.id, clientId: "c1", clientName: "Hermes", redirectHost: "h.example", now: h.clock.now });
		expect(grant.sendAuto).toBe(false);

		const on = await h.request(`/api/auth/oauth-grants/${grant.id}`, { method: "PATCH", body: JSON.stringify({ sendAuto: true }), cookie });
		expect(on.status).toBe(200);
		expect((await h.store.listOAuthGrants(owner.id))[0].sendAuto).toBe(true);
		expect((await h.store.validateOAuthGrant(grant.id, owner.id, h.clock.now))?.grant.sendAuto).toBe(true);

		const t = await h.request("/api/auth/tokens", post({ name: "x" }, { cookie }));
		const { secret } = (await t.json()) as { secret: string };
		const byToken = await h.request(`/api/auth/oauth-grants/${grant.id}`, {
			method: "PATCH",
			body: JSON.stringify({ sendAuto: false }),
			bearer: secret,
		});
		expect(byToken.status).toBe(403);
		expect((await instanceAudit(h)).some((e) => e.action === "auth.oauth_send_auto")).toBe(true);

		// Revoking the app drops its setting with it.
		await h.request(`/api/auth/oauth-grants/${grant.id}`, { method: "DELETE", cookie });
		expect(await h.store.listOAuthGrants(owner.id)).toHaveLength(0);
	});
});

describe("approvals routes", () => {
	const BASE = `/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/approvals`;
	const EMAILS = `/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/emails`;
	const message = { to: "customer@example.org", from: SUPPORT, subject: "Hello", html: "<p>Hi there, a short note for you today.</p>" };

	async function token(h: H, cookie: string, name: string, scopes: string[], bearer?: string) {
		const res = await h.request("/api/auth/tokens", post({ name, scopes }, bearer ? { bearer } : { cookie }));
		expect(res.status).toBe(201);
		return (await res.json()) as { token: { id: string }; secret: string };
	}

	/** Hold a send by POSTing it with an API token, as Hermes would. */
	async function holdViaRest(h: H, secret: string) {
		const res = await h.request(EMAILS, post(message, { bearer: secret }));
		expect(res.status).toBe(202);
		const body = (await res.json()) as { status: string; approval_id: string };
		expect(body.status).toBe("pending_approval");
		return body.approval_id;
	}

	it("a token's REST send is held (202 pending_approval); a browser session's is sent", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const id = await holdViaRest(h, hermes.secret);
		await h.settle();
		expect(h.sent).toHaveLength(0);
		expect(approvalsDo.getApproval(h.ctx, id)).toMatchObject({ kind: "rest_send", status: "pending", actor: { method: "token", tokenId: hermes.token.id } });

		const bySession = await h.request(EMAILS, post(message, { cookie }));
		expect(bySession.status).toBe(202);
		expect(await bySession.json()).toMatchObject({ status: "sent" });
		await h.settle();
		expect(h.sent).toHaveLength(1);
	});

	it("a held reply names a conversation the thread route can read, even when the caller gave only a Message-ID", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		h.ctx.storage.sql.exec(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
			 VALUES ('row-1', 'inbox', 'Quote', 'customer@example.org', ?, '2026-10-25T09:00:00.000Z', '<p>How much?</p>', 'parent@example.org', 'thread-1')`,
			SUPPORT,
		);
		const hold = async (extra: Record<string, unknown>) => {
			const res = await h.request(EMAILS, post({ ...message, subject: "Re: Quote", ...extra }, { bearer: hermes.secret }));
			expect(res.status).toBe(202);
			return ((await res.json()) as { approval_id: string }).approval_id;
		};
		const read = async (id: string) =>
			((await (await h.request(`${BASE}/${id}`, { cookie })).json()) as { approval: { thread_id: string | null; in_reply_to: string | null } }).approval;

		// Only the parent's Message-ID: stored as the thread, which no message carries.
		const byMessageId = await hold({ in_reply_to: "parent@example.org" });
		expect(await read(byMessageId)).toMatchObject({ thread_id: "thread-1", in_reply_to: "parent@example.org" });

		// A Sent copy of an earlier such reply carries the Message-ID as its thread. Still the parent's thread.
		h.ctx.storage.sql.exec(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
			 VALUES ('sent-1', 'sent', 'Re: Quote', ?, 'customer@example.org', '2026-10-25T10:00:00.000Z', '<p>EUR 1,200</p>', 'reply@example.com', 'parent@example.org')`,
			SUPPORT,
		);
		expect(await read(byMessageId)).toMatchObject({ thread_id: "thread-1" });

		// A parent this mailbox does not hold: no conversation to show.
		const unknown = await hold({ in_reply_to: "elsewhere@example.net" });
		expect(await read(unknown)).toMatchObject({ thread_id: null, in_reply_to: "elsewhere@example.net" });

		// A new message joins nothing.
		expect(await read(await holdViaRest(h, hermes.secret))).toMatchObject({ thread_id: null, in_reply_to: null });

		// The list resolves the same way.
		const list = (await (await h.request(BASE, { cookie })).json()) as { approvals: { id: string; thread_id: string | null }[] };
		expect(Object.fromEntries(list.approvals.map((a) => [a.id, a.thread_id]))).toMatchObject({ [byMessageId]: "thread-1", [unknown]: null });
	});

	it("a held message's inline image loads in the cookieless frame only with its signature", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes-img", ["mail:read", "mail:send"]);
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
		const res = await h.request(EMAILS, post({
			...message,
			html: '<p>Chart:</p><img src="cid:chart@x">',
			attachments: [{ filename: "chart.png", type: "image/png", disposition: "inline", contentId: "chart@x", content: png.toString("base64") }],
		}, { bearer: hermes.secret }));
		expect(res.status).toBe(202);
		const { approval_id: id } = (await res.json()) as { approval_id: string };

		// Both the list the page loads and the single read carry a signature.
		const list = (await (await h.request(`${BASE}?status=pending`, { cookie })).json()) as { approvals: { id: string; messages: { attachments: { sig?: string }[] }[] }[] };
		const listed = list.approvals.find((a) => a.id === id)!;
		const sig = listed.messages[0]!.attachments[0]!.sig!;
		expect(sig).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
		const one = (await (await h.request(`${BASE}/${id}`, { cookie })).json()) as { approval: { messages: { attachments: { sig?: string }[] }[] } };
		expect(one.approval.messages[0]!.attachments[0]!.sig).toMatch(/^\d+\./);

		// The cross-mailbox list uses the same per-mailbox signing context.
		const across = (await (await h.request("/api/v1/approvals", { cookie })).json()) as typeof list;
		const fromAcross = across.approvals.find((a) => a.id === id)!.messages[0]!.attachments[0]!.sig!;

		// Exercise the cross-mailbox URL without a cookie. Two valid reads need
		// not issue identical signatures if their expiry windows differ.
		const mb = encodeURIComponent(SUPPORT.toLowerCase());
		const signed = await h.request(`/held/${mb}/${id}/0/0?sig=${encodeURIComponent(fromAcross)}`);
		expect(signed.status).toBe(200);
		expect(signed.headers.get("content-type")).toBe("image/png");
		expect(signed.headers.get("content-disposition")).toBe("inline");
		expect(signed.headers.get("cache-control")).toBe("no-store");
		expect(Buffer.from(await signed.arrayBuffer()).equals(png)).toBe(true);

		// Without a signature, with another part's, or another mailbox's: nothing.
		expect((await h.request(`/held/${mb}/${id}/0/0`)).status).toBe(404);
		expect((await h.request(`/held/${mb}/${id}/0/1?sig=${encodeURIComponent(sig)}`)).status).toBe(404);
		expect((await h.request(`/held/${encodeURIComponent("other@example.com")}/${id}/0/0?sig=${encodeURIComponent(sig)}`)).status).toBe(404);
		// The API route still wants a session or token.
		expect((await h.request(`${BASE}/${id}/messages/0/attachments/0`)).status).toBe(401);

		// Invalid percent escapes are a missing resource, not a server error.
		expect((await h.request(`/held/bad%/${id}/0/0?sig=invalid`)).status).toBe(404);

		// Once rejected, the signed URL stops working too.
		expect((await h.request(`${BASE}/${id}/reject`, post({}, { cookie }))).status).toBe(200);
		const history = (await (await h.request("/api/v1/approvals?status=rejected", { cookie })).json()) as typeof list;
		expect(history.approvals.find((a) => a.id === id)!.messages[0]!.attachments[0]).not.toHaveProperty("sig");
		expect((await h.request(`/held/${mb}/${id}/0/0?sig=${encodeURIComponent(sig)}`)).status).toBe(404);
	});

	it("a held image loads on a deployment with no IMAGE_PROXY_SECRET, signed with the generated key", async () => {
		const h = build();
		delete (h.env as { IMAGE_PROXY_SECRET?: string }).IMAGE_PROXY_SECRET;
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes-img", ["mail:read", "mail:send"]);
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
		const res = await h.request(EMAILS, post({
			...message,
			html: '<img src="cid:chart@x">',
			attachments: [{ filename: "chart.png", type: "image/png", disposition: "inline", contentId: "chart@x", content: png.toString("base64") }],
		}, { bearer: hermes.secret }));
		const { approval_id: id } = (await res.json()) as { approval_id: string };
		const one = (await (await h.request(`${BASE}/${id}`, { cookie })).json()) as { approval: { messages: { attachments: { sig?: string }[] }[] } };
		const sig = one.approval.messages[0]!.attachments[0]!.sig!;
		const path = `/held/${encodeURIComponent(SUPPORT)}/${id}/0/0`;
		const image = await h.request(`${path}?sig=${encodeURIComponent(sig)}`);
		expect(image.status).toBe(200);
		expect(Buffer.from(await image.arrayBuffer()).equals(png)).toBe(true);
		// The generated key is kept, so a signature from before still works; a key set later replaces it.
		expect((await h.request(`${path}?sig=${encodeURIComponent(sig)}`)).status).toBe(200);
		(h.env as { IMAGE_PROXY_SECRET?: string }).IMAGE_PROXY_SECRET = "set-later";
		expect((await h.request(`${path}?sig=${encodeURIComponent(sig)}`)).status).toBe(404);
	});

	it("a rule cannot be pointed at a connection whose preview adapter is switched off", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const id = `con_${"a".repeat(24)}`;
		const connection = { id, adapter: "linear", mailboxes: null, options: {} };
		Object.assign(h.env, { WEBHOOKS: { idFromName: (n: string) => n, get: () => ({ getConnection: async () => connection }) } });
		const rule = { name: "Support", conditions: [{ field: "subject", operator: "contains", value: "order" }], actions: [{ type: "create_ticket", value: id }] };
		const res = await h.request(`/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/rules`, post(rule, { cookie }));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: "adapter_not_listed", error: expect.stringContaining("Linear") });
	});

	it("lists, counts, previews the stored message, approves exactly once and rejects", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);

		expect(await (await h.request(`${BASE}/count`, { cookie })).json()).toEqual({ pending: 1 });
		const listed = (await (await h.request(BASE, { cookie })).json()) as {
			approvals: { id: string; requested_by: { tokenName: string }; messages: { html: string }[]; tracking_added_at_send: boolean; editable: boolean }[];
		};
		expect(listed.approvals[0]).toMatchObject({
			id: a,
			requested_by: { tokenName: "hermes" },
			messages: [{ html: message.html }],
			tracking_added_at_send: true,
			editable: true,
		});

		const first = await h.request(`${BASE}/${a}/approve`, post({}, { cookie }));
		expect(first.status).toBe(200);
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { cookie }))).status).toBe(409);
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]).toMatchObject({ to: ["customer@example.org"], subject: "Hello" });
		expect(approvalsDo.getApproval(h.ctx, a)?.status).toBe("sent");

		const b = await holdViaRest(h, hermes.secret);
		expect((await h.request(`${BASE}/${b}/reject`, post({ note: "no" }, { cookie }))).status).toBe(200);
		expect(h.sent).toHaveLength(1);
		expect(approvalsDo.getApproval(h.ctx, b)?.status).toBe("rejected");

		await h.settle();
		const mailboxAudit = [...h.bucket.store.entries()].filter(([k]) => k.startsWith(`audit/${SUPPORT}/`)).map(([, v]) => JSON.parse(v).action);
		expect(mailboxAudit).toEqual(expect.arrayContaining(["agent.send_held", "approval.approve", "approval.reject"]));
	});

	const noAnswer = () => {
		throw new Error("Network connection lost.");
	};
	const refuse = () => {
		throw Object.assign(new Error("Sender address not allowed"), { code: "E_SENDER_NOT_VERIFIED" });
	};

	it("approving says when it is not known whether the message was sent, and when it was refused", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const [send, answer] of [
			[noAnswer, { code: "send_unconfirmed", error: UNCONFIRMED_SEND_NOTICE, detail: expect.stringMatching(/^It is not known/) }],
			[refuse, { error: expect.stringContaining("E_SENDER_NOT_VERIFIED") }],
		] as const) {
			const h = build({ send });
			const cookie = await setupOwner(h);
			const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
			const res = await h.request(`${BASE}/${await holdViaRest(h, hermes.secret)}/approve`, post({}, { cookie }));
			expect(res.status).toBe(502);
			const body = (await res.json()) as { code?: string };
			expect(body).toMatchObject(answer);
			if (send === refuse) expect(body.code).toBeUndefined();
			// Pressed again: decided already, and nothing about that is unknown.
			const again = (await (await h.request(`${BASE}/${approvalsDo.listApprovals(h.ctx, { status: "all" })[0]!.id}/approve`, post({}, { cookie }))).json()) as { code?: string };
			expect(again.code).not.toBe("send_unconfirmed");
		}
	});

	it("an approval goes to its end although the browser goes away", async () => {
		let answer!: () => void;
		const h = build({ send: () => new Promise<void>((r) => (answer = r)) });
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const id = await holdViaRest(h, hermes.secret);
		await h.settle();
		void h.request(`${BASE}/${id}/approve`, post({}, { cookie })).catch(() => null);
		await vi.waitFor(() => expect(h.sent).toHaveLength(1));
		// While the mail service is asked, the platform already holds the rest of the work.
		const kept = Promise.all(h.pending.splice(0));
		let done = false;
		void kept.then(() => (done = true));
		await new Promise((r) => setTimeout(r, 5));
		expect(done).toBe(false);
		answer();
		await kept;
		expect(approvalsDo.getApproval(h.ctx, id)?.status).toBe("sent");
	});

	it("several messages, the second one refused: says how far it got, and nothing is unknown", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let n = 0;
		const h = build({ send: () => (++n === 2 ? refuse() : undefined) });
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const id = await holdViaRest(h, hermes.secret);
		const held = approvalsDo.getApproval(h.ctx, id)!.payload as { batch: { messages: unknown[] } };
		held.batch.messages = [1, 2, 3].map(() => held.batch.messages[0]);
		h.ctx.storage.sql.exec(`UPDATE send_approvals SET payload = ? WHERE id = ?`, JSON.stringify(held), id);
		const res = await h.request(`${BASE}/${id}/approve`, post({}, { cookie }));
		expect(res.status).toBe(502);
		const body = (await res.json()) as { code?: string; error: string };
		expect(body.error).toMatch(/^1 of 3 sent, and the next one was refused: /);
		expect(body.code).toBeUndefined();
	});

	it("a person is asked about a single message with no answer, not about bulk mail", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const bulk of [false, true]) {
			const h = build({ send: noAnswer });
			const cookie = await setupOwner(h);
			expect((await h.request(EMAILS, post({ ...message, ...(bulk ? { transactional: false } : {}) }, { cookie }))).status).toBe(202);
			await h.settle();
			expect(h.sent).toHaveLength(1);
			expect(h.deliveries).toEqual([{ error: expect.stringMatching(/^It is not known/), unconfirmed: true, ...(bulk ? { ask: false } : {}) }]);
		}
	});

	it("an edit is saved separately, re-verified, and approve sends the edited stored message", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);
		const edited = await h.request(`${BASE}/${a}`, {
			method: "PATCH",
			body: JSON.stringify({ subject: "Re: hello", to: "other@example.org", html: "<p>A better note for you, written by a person.</p>" }),
			cookie,
		});
		expect(edited.status).toBe(200);
		const { approval } = (await edited.json()) as { approval: { messages: { html: string; subject: string }[] } };
		expect(approval.messages[0]).toMatchObject({ subject: "Re: hello" });
		// Approve has no body: it sends what is stored.
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { cookie }))).status).toBe(200);
		expect(h.sent[0]).toMatchObject({ subject: "Re: hello", to: ["other@example.org"], html: prepareOutgoingHtml(approval.messages[0]!.html) });
	});

	it("the requesting token revises its own held send in place; approving the old revision sends nothing", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const other = await token(h, cookie, "other", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);

		// Another token (even with send rights) cannot revise it, and revising is not deciding.
		expect((await h.request(`${BASE}/${a}/revise`, post({ subject: "x" }, { bearer: other.secret }))).status).toBe(403);
		const revised = await h.request(
			`${BASE}/${a}/revise`,
			post({ subject: "Hello (v2)", html: "<p>A clearer second version of the note.</p>" }, { bearer: hermes.secret }),
		);
		expect(revised.status).toBe(200);
		const { approval } = (await revised.json()) as { approval: { id: string; revision: number; revised_by: string; status: string } };
		expect(approval).toMatchObject({ id: a, revision: 2, revised_by: "requester", status: "pending" });

		// Still one item in the queue.
		expect(await (await h.request(`${BASE}/count`, { cookie })).json()).toEqual({ pending: 1 });
		// The person opened it at revision 1: approving that is refused, and nothing is sent.
		const stale = await h.request(`${BASE}/${a}/approve`, post({ revision: 1 }, { cookie }));
		expect(stale.status).toBe(409);
		expect(h.sent).toHaveLength(0);
		// Older clients' extra keys and a JSON null body are still accepted.
		expect((await h.request(`${BASE}/${a}/approve`, post({ revision: 1, note: "ok" }, { cookie }))).status).toBe(409);
		expect((await h.request(`${BASE}/${a}/approve`, post({ revision: 2 }, { cookie }))).status).toBe(200);
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]).toMatchObject({ subject: "Hello (v2)" });
		// Once sent it cannot be revised.
		expect((await h.request(`${BASE}/${a}/revise`, post({ subject: "v3" }, { bearer: hermes.secret }))).status).toBe(409);
	});

	it("approval records carry their mailbox, a direct approval_url and, once sent, the sent message", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);
		const link = `${ORIGIN}/mail/${encodeURIComponent(SUPPORT)}/approvals?id=${a}`;

		const listed = (await (await h.request(BASE, { cookie })).json()) as { approvals: { mailbox: string; approval_url: string; sent_messages: unknown[] }[] };
		expect(listed.approvals[0]).toMatchObject({ mailbox: SUPPORT, approval_url: link, sent_messages: [] });
		// The held send's response and the record agree on the app's own host,
		// even when the agent and the reader each reach the deployment elsewhere.
		(h.env as { APP_URL?: string }).APP_URL = "https://mail.example.com";
		const held = (await (await h.request(EMAILS, post(message, { bearer: hermes.secret, origin: "https://api.example.com" }))).json()) as {
			approval_id: string;
			approval_url: string;
		};
		const record = (await (await h.request(`${BASE}/${held.approval_id}`, { bearer: hermes.secret, origin: "https://other.example.com" })).json()) as {
			approval: { approval_url: string };
		};
		const appLink = `https://mail.example.com/mail/${encodeURIComponent(SUPPORT)}/approvals?id=${held.approval_id}`;
		expect(held.approval_url).toBe(appLink);
		expect(record.approval.approval_url).toBe(appLink);
		delete (h.env as { APP_URL?: string }).APP_URL;

		const approved = (await (await h.request(`${BASE}/${a}/approve`, post({}, { cookie }))).json()) as {
			approval: { status: string; approval_url: string; sent_messages: { email_id: string; delivery_status: string; provider_message_id: string }[] };
		};
		expect(approved.approval.status).toBe("sent");
		expect(approved.approval.approval_url).toBe(link);
		expect(approved.approval.sent_messages).toHaveLength(1);
		expect(approved.approval.sent_messages[0]).toMatchObject({ delivery_status: "sent", provider_message_id: "prov-1" });
		expect(approved.approval.sent_messages[0]!.email_id).toMatch(/^[0-9a-f-]{36}$/);

		const shown = (await (await h.request(`${BASE}/${a}`, { cookie })).json()) as { approval: { sent_messages: { delivery_status: string }[] } };
		expect(shown.approval.sent_messages[0]).toMatchObject({ delivery_status: "sent" });
	});

	it("track:false survives the hold: the record says so and the approved send goes out untracked", async () => {
		const h = build({ tracking: true });
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);

		const untracked = await h.request(EMAILS, post({ ...message, track: false }, { bearer: hermes.secret }));
		expect(untracked.status).toBe(202);
		const u = ((await untracked.json()) as { approval_id: string }).approval_id;
		const tracked = await holdViaRest(h, hermes.secret);

		const view = async (id: string) =>
			((await (await h.request(`${BASE}/${id}`, { cookie })).json()) as { approval: { tracking_added_at_send: boolean; messages: { track: boolean | null }[] } }).approval;
		expect(await view(u)).toMatchObject({ tracking_added_at_send: false, messages: [{ track: false }] });
		expect(await view(tracked)).toMatchObject({ tracking_added_at_send: true, messages: [{ track: null }] });

		expect((await h.request(`${BASE}/${u}/approve`, post({}, { cookie }))).status).toBe(200);
		expect((await h.request(`${BASE}/${tracked}/approve`, post({}, { cookie }))).status).toBe(200);
		expect(h.sent).toHaveLength(2);
		expect(h.sent[0]!.html).not.toContain("/t/o/");
		expect(h.sent[1]!.html).toContain("/t/o/");
		// Still false after sending: the field describes what happened.
		expect(await view(u)).toMatchObject({ tracking_added_at_send: false });
	});

	it("lists and finds held sends across every readable mailbox, naming each one", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);

		const all = await h.request("/api/v1/approvals", { bearer: hermes.secret });
		expect(all.status).toBe(200);
		const body = (await all.json()) as { approvals: { id: string; mailbox: string; approval_url: string }[]; mailboxes_checked: string[]; truncated: boolean };
		expect(body.mailboxes_checked).toEqual([SUPPORT]);
		expect(body.truncated).toBe(false);
		expect(body.approvals.map((x) => [x.id, x.mailbox])).toEqual([[a, SUPPORT]]);

		const found = await h.request(`/api/v1/approvals/${a}`, { bearer: hermes.secret });
		expect(found.status).toBe(200);
		expect(((await found.json()) as { approval: { id: string; mailbox: string } }).approval).toMatchObject({ id: a, mailbox: SUPPORT });
		expect((await h.request("/api/v1/approvals/apr_00000000000000000000", { bearer: hermes.secret })).status).toBe(404);
		expect((await h.request("/api/v1/approvals/not-an-id", { bearer: hermes.secret })).status).toBe(404);

		// Reading only: a token without mail:read is refused.
		const sendOnly = await token(h, cookie, "send-only", ["mail:send"]);
		expect((await h.request("/api/v1/approvals", { bearer: sendOnly.secret })).status).toBe(403);
	});

	it("send-policies says a mail:send:auto token is still held in approve mode, and sent in auto mode", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const auto = await token(h, cookie, "auto", ["mail:read", "mail:send", "mail:send:auto"]);
		const plain = await token(h, cookie, "plain", ["mail:read", "mail:send"]);
		const policy = async (secret: string) =>
			(await (await h.request("/api/v1/send-policies", { bearer: secret })).json()) as {
				credential_may_auto_send: boolean;
				policies: { mailbox: string; mode: string; your_sends: string; skip_approval: string[]; allowed_recipients: null }[];
			};

		expect(await policy(auto.secret)).toEqual({
			credential_may_auto_send: true,
			policies: [{ mailbox: SUPPORT, mode: "approve", your_sends: "held", skip_approval: [], allowed_recipients: null }],
		});
		// And the real send agrees: held.
		expect((await h.request(EMAILS, post(message, { bearer: auto.secret }))).status).toBe(202);
		expect(h.sent).toHaveLength(0);

		h.bucket.store.set(`mailboxes/${SUPPORT}.json`, JSON.stringify({ fromName: "Support", agentSend: { mode: "auto", allowlist: ["@partner.example"] } }));
		expect((await policy(auto.secret)).policies[0]).toMatchObject({ mode: "auto", your_sends: "sent", skip_approval: ["@partner.example"] });
		expect((await policy(plain.secret)).policies[0]).toMatchObject({ your_sends: "held" });
		expect((await policy(plain.secret)).credential_may_auto_send).toBe(false);

		h.bucket.store.set(`mailboxes/${SUPPORT}.json`, JSON.stringify({ fromName: "Support", agentSend: { mode: "draft_only", allowlist: [] } }));
		expect((await policy(auto.secret)).policies[0]).toMatchObject({ your_sends: "refused" });
		// A browser session is never held.
		const session = (await (await h.request("/api/v1/send-policies", { cookie })).json()) as { credential_may_auto_send: null; policies: { your_sends: string }[] };
		expect(session.credential_may_auto_send).toBeNull();
		expect(session.policies[0]!.your_sends).toBe("sent");
	});

	it("every API response names the CLI version the deployment was built with", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const res = await h.request("/api/v1/config", { cookie });
		// The CLI ships with every app release (the public repo's v<version> tag
		// builds it), so the header comes from the app version, never a stale
		// constant. It is rounded down to the minor release: a released CLI up
		// to 1.6.2 warns when older by any amount, so a patch number would nag.
		expect(res.headers.get("X-Cloudmail-Cli-Version")).toBe(APP_VERSION.replace(/\.\d+$/, ".0"));
		expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(minorRelease("1.6.3")).toBe("1.6.0");
		expect(minorRelease("2.0.0")).toBe("2.0.0");
		expect(minorRelease("dev")).toBe("dev");
	});

	it("an OAuth app can never decide, whatever its scopes", async () => {
		const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });
		const c = {
			var: { authMethod: "oauth", principal: { credential: { method: "oauth" }, token: { scopes: ["approvals:manage"] } } },
			json,
		};
		const res = await decisionRefusal(c as never, null);
		expect(res?.status).toBe(403);
		expect(await res!.json()).toMatchObject({ code: "person_required" });
		const session = { var: { authMethod: "session", principal: {} }, json };
		expect(await decisionRefusal(session as never, null)).toBeNull();
	});

	it("a token without approvals:manage cannot decide, even an unrelated one", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const other = await token(h, cookie, "cli", ["mail:read", "mail:send"]);
		const a = await holdViaRest(h, hermes.secret);
		const res = await h.request(`${BASE}/${a}/approve`, post({}, { bearer: other.secret }));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "insufficient_scope", scope: "approvals:manage" });
		expect(h.sent).toHaveLength(0);
	});

	it("an edit the draft check gave no answer for is kept and marked; a person can approve it, a token can't", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const cli = await token(h, cookie, "cli", ["mail:read", "mail:send", "approvals:manage"]);
		const answering = (h.env as unknown as { AI: { run: unknown } }).AI.run;
		const check = (run: unknown) => void ((h.env as unknown as { AI: { run: unknown } }).AI.run = run);
		vi.spyOn(console, "error").mockImplementation(() => {});
		type One = { approval: { edit_unchecked: boolean; revision: number; messages: { html: string }[] } };
		const read = async (id: string) => ((await (await h.request(`${BASE}/${id}`, { cookie })).json()) as One).approval;

		const a = await holdViaRest(h, hermes.secret);
		expect((await read(a)).edit_unchecked).toBe(false);
		check(async () => {
			throw new Error("no answer");
		});
		const revised = await h.request(`${BASE}/${a}/revise`, post({ html: "<p>A second version of the note, not checked.</p>" }, { bearer: hermes.secret }));
		expect(revised.status).toBe(200);
		expect(((await revised.json()) as One).approval).toMatchObject({ edit_unchecked: true, revision: 2 });
		expect((await read(a)).messages[0]!.html).toContain("not checked");

		const byToken = await h.request(`${BASE}/${a}/approve`, post({}, { bearer: cli.secret }));
		expect(byToken.status).toBe(403);
		expect(await byToken.json()).toMatchObject({ code: "person_required" });
		expect(h.sent).toHaveLength(0);

		// Saved again with the check back: an ordinary message, for a token too.
		check(answering);
		await h.request(`${BASE}/${a}/revise`, post({ html: "<p>A third version of the note, checked again.</p>" }, { bearer: hermes.secret }));
		expect((await read(a)).edit_unchecked).toBe(false);
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { bearer: cli.secret }))).status).toBe(200);
		expect(h.sent).toHaveLength(1);

		// The same for a reviewer's own edit, which they may then approve.
		const b = await holdViaRest(h, hermes.secret);
		check(async () => {
			throw new Error("no answer");
		});
		const edited = await h.request(`${BASE}/${b}`, { method: "PATCH", body: JSON.stringify({ html: "<p>Written by the person who approves it.</p>" }), cookie });
		expect(((await edited.json()) as One).approval.edit_unchecked).toBe(true);
		expect((await h.request(`${BASE}/${b}/approve`, post({}, { cookie }))).status).toBe(200);
		expect(h.sent).toHaveLength(2);
	});

	it("a token's approval doesn't reach a version that was changed after it looked", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const cli = await token(h, cookie, "cli", ["mail:read", "mail:send", "approvals:manage"]);
		const a = await holdViaRest(h, hermes.secret);
		const stub = (h.env as unknown as { MAILBOX: { get: () => { claimSendApproval: (id: string, o: { expectedRevision?: number | null }) => Promise<unknown> } } }).MAILBOX.get();
		const claim = vi.spyOn(stub, "claimSendApproval");
		await h.request(`${BASE}/${a}/approve`, post({}, { bearer: cli.secret }));
		expect(claim.mock.calls[0]![1]).toMatchObject({ expectedRevision: 1 });
	});

	it("approvals:manage lets an unrelated token decide, but never one in the requester's lineage", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const parent = await token(h, cookie, "hermes", ["mail:read", "mail:send", "approvals:manage"]);
		const child = await token(h, cookie, "hermes-child", ["mail:read", "mail:send", "approvals:manage"], parent.secret);
		const a = await holdViaRest(h, parent.secret);

		const self = await h.request(`${BASE}/${a}/approve`, post({}, { bearer: parent.secret }));
		expect(self.status).toBe(403);
		expect(await self.json()).toMatchObject({ code: "self_approval" });
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { bearer: child.secret }))).status).toBe(403);
		expect(h.sent).toHaveLength(0);

		const cli = await token(h, cookie, "cli", ["mail:read", "mail:send", "approvals:manage"]);
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { bearer: cli.secret }))).status).toBe(200);
		expect(h.sent).toHaveLength(1);
	});

	it("tokensRelated follows lineage both ways", () => {
		const tokens = [
			{ id: "root", parentId: null },
			{ id: "kid", parentId: "root" },
			{ id: "grandkid", parentId: "kid" },
			{ id: "other", parentId: null },
		];
		expect(tokensRelated(tokens, "grandkid", "root")).toBe(true);
		expect(tokensRelated(tokens, "root", "grandkid")).toBe(true);
		expect(tokensRelated(tokens, "kid", "kid")).toBe(true);
		expect(tokensRelated(tokens, "other", "kid")).toBe(false);
	});

	it("a read-only token can see the queue but not decide", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		const reader = await token(h, cookie, "reader", ["mail:read"]);
		const a = await holdViaRest(h, hermes.secret);
		expect((await h.request(BASE, { bearer: reader.secret })).status).toBe(200);
		expect((await h.request(`${BASE}/${a}/approve`, post({}, { bearer: reader.secret }))).status).toBe(403);
		expect(h.sent).toHaveLength(0);
	});

	it("only a person can change the agent send policy", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const admin = await token(h, cookie, "ops", ["admin"]);
		const MBX = `/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}`;
		const byToken = await h.request(MBX, { method: "PUT", body: JSON.stringify({ settings: { agentSend: { mode: "auto" } } }), bearer: admin.secret });
		expect(byToken.status).toBe(403);
		const bySession = await h.request(MBX, { method: "PUT", body: JSON.stringify({ settings: { agentSend: { mode: "auto" } } }), cookie });
		expect(bySession.status).toBe(200);
	});

	it("a held sequence enrollment previews the sequence and its steps", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const hermes = await token(h, cookie, "hermes", ["mail:read", "mail:send"]);
		h.bucket.store.set("templates/welcome.json", JSON.stringify({ slug: "welcome", name: "Welcome", subject: "Welcome {{name}}", bodyHtml: "<p>Hi {{name}}</p>", variables: ["name"], createdAt: 0, updatedAt: 0 }));
		h.bucket.store.set("sequences/seq1.json", JSON.stringify({ id: "seq1", name: "Onboarding", steps: [{ order: 1, templateSlug: "welcome", delayHours: 0 }], createdAt: 0, updatedAt: 0 }));
		const res = await h.request(
			"/api/v1/sequences/seq1/enroll",
			post({ personId: "p1", personEmail: "new@example.org", personName: "Ada", fromAddress: SUPPORT }, { bearer: hermes.secret }),
		);
		expect(res.status).toBe(202);
		const { approval_id } = (await res.json()) as { approval_id: string };
		const view = (await (await h.request(`${BASE}/${approval_id}`, { cookie })).json()) as {
			approval: { kind: string; enrollment: { sequence_name: string; steps: { subject: string }[] } };
		};
		expect(view.approval).toMatchObject({ kind: "sequence_enroll", enrollment: { sequence_name: "Onboarding", steps: [{ subject: "Welcome Ada" }] } });
	});
});
