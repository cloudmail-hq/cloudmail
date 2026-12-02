/**
 * Built-in password auth, end to end over HTTP.
 *
 * The app is assembled the way `workers/app.ts` assembles it — CSRF guard,
 * `authenticate`, the `/api/auth` routes, the gate, then the real API app from
 * `workers/index.ts` and a stub SSR handler — but without importing app.ts,
 * which pulls in `virtual:react-router`. Storage is the real `AuthStore` over
 * `node:sqlite`, so lockout, single-use links and session expiry are the
 * production logic rather than a fake's approximation of it.
 */

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { app as apiApp } from "../workers/index";
import { createAuthGate, createAuthenticate, type AuthDeps } from "../workers/auth/middleware";
import { createAuthRoutes } from "../workers/auth/routes";
import { AuthCache, withAuthCacheInvalidation } from "../workers/auth/session-cache";
import { sha256Hex } from "../workers/auth/crypto";
import { AuthStore, LOCKOUT_THRESHOLD, type AuthSql } from "../workers/auth/store-core";
import { hotp, base32Decode, totpStep } from "../workers/auth/totp";
import { csrfGuard } from "../workers/lib/csrf";
import { docsRoutes } from "../workers/routes/docs";
import type { MailboxContext } from "../workers/lib/mailbox";
import type { Env } from "../workers/types";
import { APP_PASSWORDS_PER_USER, formatAppPassword, parseAppPassword } from "../shared/app-passwords";

const ORIGIN = "https://mail.example.com";
const SETUP_TOKEN = "correct-horse-battery-staple";
const OWNER = { email: "owner@example.com", name: "Olivia Owner", password: "owner-password-1" };
const SUPPORT = "support@example.com";
const SALES = "sales@example.com";

// -- harness -----------------------------------------------------------------

function sqliteStore(): AuthStore {
	const db = new DatabaseSync(":memory:");
	const sql: AuthSql = {
		exec(query: string, ...bindings: unknown[]) {
			const rows = db.prepare(query).all(...(bindings as never[])) as unknown[];
			return { toArray: () => rows };
		},
	};
	const tx = <T>(fn: () => T): T => {
		db.exec("SAVEPOINT tx");
		try {
			const out = fn();
			db.exec("RELEASE tx");
			return out;
		} catch (e) {
			db.exec("ROLLBACK TO tx");
			db.exec("RELEASE tx");
			throw e;
		}
	};
	return new AuthStore(sql, tx);
}

function fakeBucket(initial: Record<string, unknown> = {}) {
	const store = new Map<string, string>(
		Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]),
	);
	return {
		async head(key: string) {
			return store.has(key) ? { key } : null;
		},
		async get(key: string) {
			const raw = store.get(key);
			return raw === undefined ? null : { json: async () => JSON.parse(raw) };
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
		async list({ prefix = "" }: { prefix?: string } = {}) {
			return {
				objects: [...store.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
				truncated: false as const,
			};
		},
		_store: store,
	};
}

interface Harness {
	request: (path: string, init?: RequestInit & { cookie?: string | null; bearer?: string }) => Promise<Response>;
	store: AuthStore;
	bucket: ReturnType<typeof fakeBucket>;
	clock: { now: number };
	env: Env;
	/** Every message handed to the fake `EMAIL` binding, in order. */
	sent: SentMessage[];
	/** Wait for everything the routes passed to `waitUntil`. */
	settle: () => Promise<void>;
}

interface SentMessage {
	to: string;
	from: { email: string; name: string };
	subject: string;
	text: string;
	html: string;
}

/** The token from the reset link in a captured email. */
function resetTokenFrom(message: SentMessage): string {
	const match = /\/reset\/([A-Za-z0-9_-]+)/.exec(message.text);
	if (!match) throw new Error("no reset link in the email");
	return match[1];
}

function build(
	options: { env?: Partial<Env>; limiter?: (key: string) => boolean; isDev?: boolean } = {},
): Harness {
	const store = sqliteStore();
	const bucket = fakeBucket({
		[`mailboxes/${SUPPORT}.json`]: { fromName: "Support" },
		[`mailboxes/${SALES}.json`]: { fromName: "Sales" },
	});
	const clock = { now: Date.UTC(2026, 5, 1) };
	const sent: SentMessage[] = [];
	const env = {
		EMAIL: {
			async send(message: SentMessage) {
				sent.push(message);
				return { messageId: `msg-${sent.length}` };
			},
		},
		DOMAINS: "example.com",
		SETUP_TOKEN,
		AUTH_SECRET: "test-auth-secret",
		BUCKET: bucket,
		MAILBOX: { idFromName: (name: string) => ({ name }), get: () => ({}) },
		AUTH_STORE: {},
		...(options.limiter
			? { AUTH_RATE_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: options.limiter!(key) }) } }
			: {}),
		...options.env,
	} as unknown as Env;

	// The credential cache is on, as in production, so every flow below also
	// proves that revocation through the routes is immediate.
	const authCache = new AuthCache({ now: () => clock.now });
	const deps: AuthDeps = {
		getStore: withAuthCacheInvalidation(() => store, authCache),
		authCache,
		isDev: options.isDev ?? false,
		now: () => clock.now,
	};
	const app = new Hono<MailboxContext>();
	app.use("*", csrfGuard);
	app.use("*", createAuthenticate(deps));
	app.route("/api/auth", createAuthRoutes(deps));
	// Same place as in workers/app.ts: after authentication, before the gate.
	app.route("/", docsRoutes);
	app.use("*", createAuthGate(deps));
	app.all("/mcp", (c) => c.text("mcp"));
	// Echoes who the request resolved to, for checking identity on odd paths.
	app.all("/mcp/*", (c) => c.json({ identity: c.var.accessIdentity ?? null }));
	app.route("/", apiApp);
	app.all("*", (c) => c.html("<html>page</html>"));

	const pending: Promise<unknown>[] = [];
	const executionCtx = {
		waitUntil: (promise: Promise<unknown>) => {
			pending.push(promise);
		},
		passThroughOnException: () => undefined,
	} as unknown as ExecutionContext;

	const request: Harness["request"] = (path, init = {}) => {
		const { cookie, bearer, ...rest } = init;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"Sec-Fetch-Site": "same-origin",
			"cf-connecting-ip": "203.0.113.7",
			...(rest.headers as Record<string, string>),
		};
		if (cookie) headers.Cookie = cookie;
		if (bearer) headers.Authorization = `Bearer ${bearer}`;
		return Promise.resolve(app.fetch(new Request(`${ORIGIN}${path}`, { ...rest, headers }), env, executionCtx));
	};

	const settle = async () => {
		while (pending.length) await Promise.all(pending.splice(0));
	};

	return { request, store, bucket, clock, env, sent, settle };
}

function post(body: unknown, extra: RequestInit & { cookie?: string | null; bearer?: string } = {}) {
	return { method: "POST", body: JSON.stringify(body), ...extra };
}

/** `name=value` from a Set-Cookie header, for sending back. */
function cookieFrom(res: Response): string {
	const header = res.headers.get("set-cookie");
	if (!header) throw new Error("no Set-Cookie");
	return header.split(";")[0];
}

async function setupOwner(h: Harness): Promise<string> {
	const res = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, ...OWNER }));
	expect(res.status).toBe(201);
	return cookieFrom(res);
}

/** Invite a member via the admin API and accept it; returns the member's cookie. */
async function inviteMember(
	h: Harness,
	ownerCookie: string,
	member: { email: string; role?: "admin" | "member"; mailboxes?: string[] },
): Promise<string> {
	const created = await h.request(
		"/api/auth/admin/invites",
		post({ email: member.email, role: member.role ?? "member", mailboxes: member.mailboxes ?? [] }, { cookie: ownerCookie }),
	);
	expect(created.status).toBe(201);
	const { url } = (await created.json()) as { url: string };
	const token = url.split("/invite/")[1];
	const accepted = await h.request(
		"/api/auth/invites/accept",
		post({ token, name: "Member", password: "member-password-1" }),
	);
	expect(accepted.status).toBe(200);
	return cookieFrom(accepted);
}

async function currentTotp(secret: string, nowMs: number): Promise<string> {
	return hotp(base32Decode(secret), totpStep(nowMs));
}

// -- setup -------------------------------------------------------------------

describe("first-run setup", () => {
	let h: Harness;
	beforeEach(() => {
		h = build();
	});

	it("reports setup as required and never returns the token", async () => {
		const res = await h.request("/api/auth/state");
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			mode: "password",
			setupRequired: true,
			authenticated: false,
			user: null,
			setupTokenConfigured: true,
		});
		expect(JSON.stringify(body)).not.toContain(SETUP_TOKEN);
	});

	it("refuses a wrong setup token", async () => {
		const res = await h.request("/api/auth/setup", post({ setupToken: "nope", ...OWNER }));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "bad_setup_token" });
		expect(await h.store.isSetupRequired()).toBe(true);
	});

	it("refuses a weak password", async () => {
		const res = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, ...OWNER, password: "short" }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "weak_password" });
	});

	it("refuses malformed input", async () => {
		const res = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, email: "not-an-email" }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_input" });
	});

	it("creates the owner, signs them in, and closes setup", async () => {
		const res = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, ...OWNER }));
		expect(res.status).toBe(201);
		const body = (await res.json()) as { user: Record<string, unknown> };
		expect(body.user).toMatchObject({ email: OWNER.email, isOwner: true, isAdmin: true });

		const again = await h.request("/api/auth/setup", post({ setupToken: SETUP_TOKEN, ...OWNER }));
		expect(again.status).toBe(409);
		expect(await again.json()).toMatchObject({ code: "already_setup" });
	});

	it("uses a generated token when no SETUP_TOKEN is configured", async () => {
		const g = build({ env: { SETUP_TOKEN: undefined } });
		const state = (await (await g.request("/api/auth/state")).json()) as Record<string, unknown>;
		expect(state.setupTokenConfigured).toBe(false);
		const generated = await g.store.ensureGeneratedSetupToken();
		expect(JSON.stringify(state)).not.toContain(generated);

		const res = await g.request("/api/auth/setup", post({ setupToken: generated, ...OWNER }));
		expect(res.status).toBe(201);
	});
});

// -- login -------------------------------------------------------------------

describe("login", () => {
	let h: Harness;
	beforeEach(async () => {
		h = build();
		await setupOwner(h);
	});

	it("sets a hardened session cookie", async () => {
		const res = await h.request("/api/auth/login", post({ email: "OWNER@example.com", password: OWNER.password }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ status: "ok", user: { email: OWNER.email } });

		const cookie = res.headers.get("set-cookie")!;
		expect(cookie).toMatch(/^__Host-tt_session=[A-Za-z0-9_-]{40,};/);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("SameSite=Lax");
		expect(cookie).toContain("Path=/");
		expect(cookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
		expect(cookie).not.toContain("Domain=");
	});

	it("uses a plain, non-Secure cookie name on http (localhost dev)", async () => {
		const { buildSessionCookie } = await import("../workers/auth/cookies");
		const cookie = buildSessionCookie("abc", "http://localhost:5173/api/auth/login");
		expect(cookie.startsWith("tt_session=abc;")).toBe(true);
		expect(cookie).not.toContain("Secure");
	});

	it("answers a wrong password and an unknown email identically", async () => {
		const wrong = await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-1" }));
		const unknown = await h.request("/api/auth/login", post({ email: "nobody@example.com", password: "wrong-password-1" }));
		expect(wrong.status).toBe(401);
		expect(unknown.status).toBe(401);
		const a = await wrong.json();
		const b = await unknown.json();
		expect(a).toEqual({ error: "Invalid email or password", code: "invalid_credentials" });
		expect(b).toEqual(a);
		expect(wrong.headers.get("set-cookie")).toBeNull();
	});

	it("locks the account after repeated failures, even for the right password", async () => {
		let last: Response | undefined;
		for (let i = 0; i < 5; i++) {
			last = await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-1" }));
		}
		expect(last!.status).toBe(423);
		const body = (await last!.json()) as { code: string; retryAfter: number };
		expect(body.code).toBe("locked");
		// Seconds, not a timestamp.
		expect(body.retryAfter).toBeGreaterThan(0);
		expect(body.retryAfter).toBeLessThanOrEqual(15 * 60);

		const right = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(right.status).toBe(423);

		h.clock.now += 60 * 60 * 1000;
		const later = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(later.status).toBe(200);
	});

	it("never uses a global per-email rate limit key", async () => {
		const keys: string[] = [];
		const r = build({
			limiter: (key) => {
				keys.push(key);
				return true;
			},
		});
		await setupOwner(r);
		keys.length = 0;
		await r.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(keys.sort()).toEqual(
			["auth:login:email-ip:owner@example.com:203.0.113.7", "auth:login:ip:203.0.113.7"].sort(),
		);
	});

	it("does not let failures from one IP lock the owner out from another", async () => {
		const attacker = { headers: { "cf-connecting-ip": "198.51.100.66" } };
		for (let i = 0; i < 20; i++) {
			await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-1" }, attacker));
		}
		const blocked = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }, attacker));
		expect(blocked.status).toBe(423);
		// The owner, from their own address, is unaffected.
		const owner = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(owner.status).toBe(200);
	});

	it("locks unknown emails identically, so lockout does not reveal accounts", async () => {
		const real: Array<{ status: number; body: unknown; retryAfter: string | null }> = [];
		const unknown: typeof real = [];
		for (let i = 0; i < 7; i++) {
			for (const [email, out] of [
				[OWNER.email, real],
				["nobody@example.com", unknown],
			] as const) {
				const res = await h.request("/api/auth/login", post({ email, password: "wrong-password-1" }));
				out.push({ status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") });
			}
		}
		expect(unknown).toEqual(real);
		expect(real.map((r) => r.status)).toEqual([401, 401, 401, 401, 423, 423, 423]);
	});

	it("runs a password hash even while locked, so timing matches for known and unknown", async () => {
		const crypto = await import("../workers/auth/crypto");
		const { vi } = await import("vitest");
		for (let i = 0; i < 5; i++) {
			await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-1" }));
			await h.request("/api/auth/login", post({ email: "nobody@example.com", password: "wrong-password-1" }));
		}
		const spy = vi.spyOn(crypto, "dummyVerifyPassword");
		try {
			const a = await h.request("/api/auth/login", post({ email: OWNER.email, password: "wrong-password-1" }));
			const b = await h.request("/api/auth/login", post({ email: "nobody@example.com", password: "wrong-password-1" }));
			expect([a.status, b.status]).toEqual([423, 423]);
			// One dummy hash each: the lock never short-circuits the scrypt cost.
			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			spy.mockRestore();
		}
	});

	it("warns, without locking, when one account sees more than 100 failures in an hour", async () => {
		const { vi } = await import("vitest");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			// 100 failures from 100 addresses; the request below is the 101st.
			for (let i = 0; i < 100; i++) {
				await h.store.recordLoginFailure(OWNER.email, `10.0.${i >> 8}.${i & 255}`, h.clock.now);
			}
			expect(warn).not.toHaveBeenCalled();
			const res = await h.request(
				"/api/auth/login",
				post({ email: OWNER.email, password: "wrong-password-1" }, { headers: { "cf-connecting-ip": "10.1.0.1" } }),
			);
			expect(res.status).toBe(401);
			expect(warn.mock.calls.some((c) => String(c[0]).includes("failed sign-ins for owner@example.com"))).toBe(true);
			// And the owner can still sign in.
			expect((await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }))).status).toBe(200);
		} finally {
			warn.mockRestore();
		}
	});

	it("rate limits per (email, IP) with retryAfter in seconds", async () => {
		const r = build({ limiter: (key) => !key.includes("login:email-ip:owner@example.com:203.0.113.7") });
		await setupOwner(r);
		const res = await r.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(res.status).toBe(429);
		expect(await res.json()).toMatchObject({ code: "rate_limited", retryAfter: 60 });
		expect(res.headers.get("retry-after")).toBe("60");
	});

	it("logs out: the cookie is cleared and the session no longer works", async () => {
		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const cookie = cookieFrom(login);
		expect((await h.request("/api/v1/me", { cookie })).status).toBe(200);

		const out = await h.request("/api/auth/logout", post({}, { cookie }));
		expect(out.status).toBe(204);
		expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
		expect((await h.request("/api/v1/me", { cookie })).status).toBe(401);
	});

	it("refuses a cross-site login POST", async () => {
		const res = await h.request(
			"/api/auth/login",
			post({ email: OWNER.email, password: OWNER.password }, { headers: { "Sec-Fetch-Site": "cross-site" } }),
		);
		expect(res.status).toBe(403);
	});
});

// -- second factor ----------------------------------------------------------

describe("two-factor sign-in", () => {
	it("enrols, then requires a code, and refuses a replayed one", async () => {
		const h = build();
		const cookie = await setupOwner(h);

		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		expect(setup.status).toBe(200);
		const { secret, otpauthUrl } = (await setup.json()) as { secret: string; otpauthUrl: string };
		expect(otpauthUrl).toMatch(/^otpauth:\/\/totp\//);

		const enable = await h.request(
			"/api/auth/2fa/enable",
			post({ code: await currentTotp(secret, h.clock.now) }, { cookie }),
		);
		expect(enable.status).toBe(200);
		const { recoveryCodes } = (await enable.json()) as { recoveryCodes: string[] };
		expect(recoveryCodes).toHaveLength(10);

		h.clock.now += 60_000;
		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const first = (await login.json()) as { status: string; challenge: string };
		expect(first.status).toBe("mfa_required");
		expect(login.headers.get("set-cookie")).toBeNull();

		const bad = await h.request("/api/auth/login/mfa", post({ challenge: first.challenge, code: "000000" }));
		expect(bad.status).toBe(401);
		expect(await bad.json()).toMatchObject({ code: "invalid_code" });

		const code = await currentTotp(secret, h.clock.now);
		const good = await h.request("/api/auth/login/mfa", post({ challenge: first.challenge, code }));
		expect(good.status).toBe(200);
		expect(good.headers.get("set-cookie")).toContain("__Host-tt_session=");

		// Same code again, fresh challenge: refused as a replay.
		const again = (await (
			await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }))
		).json()) as { challenge: string };
		const replay = await h.request("/api/auth/login/mfa", post({ challenge: again.challenge, code }));
		expect(replay.status).toBe(401);

		// A recovery code works once.
		const rc = await h.request("/api/auth/login/mfa", post({ challenge: again.challenge, code: recoveryCodes[0] }));
		expect(rc.status).toBe(200);
	});

	async function enrolledOwner(h: Harness): Promise<{ secret: string; recoveryCodes: string[] }> {
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		const enable = await h.request(
			"/api/auth/2fa/enable",
			post({ code: await currentTotp(secret, h.clock.now) }, { cookie }),
		);
		const { recoveryCodes } = (await enable.json()) as { recoveryCodes: string[] };
		h.clock.now += 60_000;
		return { secret, recoveryCodes };
	}

	async function challenge(h: Harness): Promise<string> {
		const res = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const body = (await res.json()) as { status: string; challenge: string };
		expect(body.status).toBe("mfa_required");
		return body.challenge;
	}

	it("locks the second factor across challenges, without the rate limiter", async () => {
		const h = build();
		const { secret } = await enrolledOwner(h);
		// Four wrong codes, each on a fresh challenge: the per-challenge cap never trips.
		for (let i = 0; i < 4; i++) {
			const res = await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
			expect(res.status).toBe(401);
		}
		const fifth = await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
		expect(fifth.status).toBe(423);
		expect(await fifth.json()).toMatchObject({ code: "locked", retryAfter: 30 });

		// Even the right code is refused while locked, on a new challenge too.
		const right = await h.request(
			"/api/auth/login/mfa",
			post({ challenge: await challenge(h), code: await currentTotp(secret, h.clock.now) }),
		);
		expect(right.status).toBe(423);
		expect(right.headers.get("retry-after")).toBeTruthy();

		// Backoff doubles on the next failure after the lock expires.
		h.clock.now += 31_000;
		const sixth = await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
		expect(sixth.status).toBe(423);
		expect(await sixth.json()).toMatchObject({ retryAfter: 60 });

		// A correct second factor resets the counter.
		h.clock.now += 61_000;
		const ok = await h.request(
			"/api/auth/login/mfa",
			post({ challenge: await challenge(h), code: await currentTotp(secret, h.clock.now) }),
		);
		expect(ok.status).toBe(200);
		const after = await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
		expect(after.status).toBe(401);
	});

	it("tells the user to use a recovery code when the TOTP secret cannot be decrypted", async () => {
		const h = build();
		const { recoveryCodes } = await enrolledOwner(h);
		// AUTH_SECRET changed after enrolment.
		(h.env as unknown as Record<string, string>).AUTH_SECRET = "a-different-secret";
		const { vi } = await import("vitest");
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const ch = await challenge(h);
			const res = await h.request("/api/auth/login/mfa", post({ challenge: ch, code: "123456" }));
			expect(res.status).toBe(401);
			const body = (await res.json()) as { code: string; error: string };
			expect(body.code).toBe("totp_unavailable");
			expect(body.error).toMatch(/recovery code/);
			expect(error.mock.calls.some((c) => String(c[0]).includes("AUTH_SECRET"))).toBe(true);

			// Not counted as a guess, and a recovery code still gets in.
			const rc = await h.request("/api/auth/login/mfa", post({ challenge: ch, code: recoveryCodes[0] }));
			expect(rc.status).toBe(200);
		} finally {
			error.mockRestore();
		}
	});

	it("treats an unknown challenge as expired", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/api/auth/login/mfa", post({ challenge: "x".repeat(43), code: "123456" }));
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ code: "challenge_expired" });
	});

	describe("trust this browser for 30 days", () => {
		const DAY = 24 * 60 * 60 * 1000;

		/** `name=value` of the trusted-browser cookie a response set, or null. */
		function trustCookieFrom(res: Response): string | null {
			const raw = res.headers.getSetCookie().find((c) => c.startsWith("__Host-tt_trust="));
			return raw ? raw.split(";")[0] : null;
		}

		/** Password, then an app code with "trust this browser"; returns both cookies. */
		async function trustedSignIn(h: Harness, secret: string): Promise<{ session: string; trust: string }> {
			const ch = await challenge(h);
			const res = await h.request(
				"/api/auth/login/mfa",
				post({ challenge: ch, code: await currentTotp(secret, h.clock.now), trustBrowser: true }),
			);
			expect(res.status).toBe(200);
			const trust = trustCookieFrom(res);
			expect(trust).not.toBeNull();
			h.clock.now += 31_000; // the next app code
			return { session: cookieFrom(res), trust: trust! };
		}

		const passwordLogin = (h: Harness, cookie?: string, password = OWNER.password) =>
			h.request("/api/auth/login", post({ email: OWNER.email, password }, { cookie: cookie ?? null }));

		it("sets a 30-day cookie only when asked, and then skips the second step", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);

			const plain = await h.request(
				"/api/auth/login/mfa",
				post({ challenge: await challenge(h), code: await currentTotp(secret, h.clock.now) }),
			);
			expect(plain.status).toBe(200);
			expect(trustCookieFrom(plain)).toBeNull();
			h.clock.now += 31_000;

			const ch = await challenge(h);
			const res = await h.request(
				"/api/auth/login/mfa",
				post({ challenge: ch, code: await currentTotp(secret, h.clock.now), trustBrowser: true }),
			);
			const raw = res.headers.getSetCookie().find((c) => c.startsWith("__Host-tt_trust="))!;
			expect(raw).toMatch(/HttpOnly/);
			expect(raw).toMatch(/SameSite=Strict/);
			expect(raw).toMatch(/Secure/);
			expect(raw).toMatch(/Max-Age=2592000/);
			const trust = raw.split(";")[0];

			const skipped = await passwordLogin(h, trust);
			expect(skipped.status).toBe(200);
			expect(await skipped.json()).toMatchObject({ status: "ok" });
			expect(skipped.headers.get("set-cookie")).toContain("__Host-tt_session=");
			// The password is still checked.
			expect((await passwordLogin(h, trust, "wrong-password-1")).status).toBe(401);
			// Another browser still gets the second step.
			expect(await (await passwordLogin(h)).json()).toMatchObject({ status: "mfa_required" });
		});

		it("does not count as a second factor for changing factors", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const { trust } = await trustedSignIn(h, secret);
			h.clock.now += 10 * 60_000;
			const session = cookieFrom(await passwordLogin(h, trust));
			const res = await h.request("/api/auth/2fa/recovery-codes", post({}, { cookie: session }));
			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({ code: "reauth_required", secondFactor: true });
		});

		it("lasts 30 days from when it was trusted, however often it is used", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const { trust } = await trustedSignIn(h, secret);
			h.clock.now += 29 * DAY;
			expect((await passwordLogin(h, trust)).status).toBe(200);
			h.clock.now += DAY;
			expect(await (await passwordLogin(h, trust)).json()).toMatchObject({ status: "mfa_required" });
		});

		it("leaves the wrong-code count alone", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const { trust } = await trustedSignIn(h, secret);
			for (let i = 0; i < 4; i++) {
				await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
			}
			expect((await passwordLogin(h, trust)).status).toBe(200);
			// The fifth wrong code still locks: the trusted sign-in did not reset the count.
			const fifth = await h.request("/api/auth/login/mfa", post({ challenge: await challenge(h), code: "000000" }));
			expect(fifth.status).toBe(423);
		});

		it("lists trusted browsers and forgets one, clearing this browser's cookie", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const a = await trustedSignIn(h, secret);
			const b = await trustedSignIn(h, secret);
			const cookie = `${b.session}; ${b.trust}`;
			const list = (await (await h.request("/api/auth/trusted-browsers", { cookie })).json()) as {
				browsers: { id: string; current: boolean; expiresAt: number }[];
			};
			expect(list.browsers).toHaveLength(2);
			expect(list.browsers.filter((x) => x.current)).toHaveLength(1);
			expect(JSON.stringify(list)).not.toContain(b.trust.split("=")[1]);

			const other = list.browsers.find((x) => !x.current)!;
			const del = await h.request(`/api/auth/trusted-browsers/${other.id}`, { method: "DELETE", cookie });
			expect(del.status).toBe(204);
			expect(del.headers.get("set-cookie")).toBeNull();
			expect(await (await passwordLogin(h, a.trust)).json()).toMatchObject({ status: "mfa_required" });

			const mine = list.browsers.find((x) => x.current)!;
			const delMine = await h.request(`/api/auth/trusted-browsers/${mine.id}`, { method: "DELETE", cookie });
			expect(delMine.status).toBe(204);
			expect(delMine.headers.get("set-cookie")).toMatch(/^__Host-tt_trust=; .*Max-Age=0/);
			expect(await (await passwordLogin(h, b.trust)).json()).toMatchObject({ status: "mfa_required" });

			const missing = await h.request(`/api/auth/trusted-browsers/${mine.id}`, { method: "DELETE", cookie });
			expect(missing.status).toBe(404);
		});

		it("forgets every one on revoke-all", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const a = await trustedSignIn(h, secret);
			const b = await trustedSignIn(h, secret);
			const res = await h.request("/api/auth/trusted-browsers/revoke-all", post({}, { cookie: b.session }));
			expect(await res.json()).toEqual({ revoked: 2 });
			for (const t of [a.trust, b.trust]) {
				expect(await (await passwordLogin(h, t)).json()).toMatchObject({ status: "mfa_required" });
			}
		});

		it("signing out everywhere else and changing the password keep only this browser", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const a = await trustedSignIn(h, secret);
			const b = await trustedSignIn(h, secret);

			await h.request("/api/auth/sessions/revoke-others", post({}, { cookie: `${b.session}; ${b.trust}` }));
			expect(await (await passwordLogin(h, a.trust)).json()).toMatchObject({ status: "mfa_required" });
			const bAgain = await passwordLogin(h, b.trust);
			expect(bAgain.status).toBe(200);

			// Trusted after the sign-out above, so only the password change can forget it.
			const c = await trustedSignIn(h, secret);
			expect((await passwordLogin(h, c.trust)).status).toBe(200);

			const change = await h.request(
				"/api/auth/password",
				post(
					{ currentPassword: OWNER.password, newPassword: "fresh-password-1" },
					{ cookie: `${cookieFrom(bAgain)}; ${b.trust}` },
				),
			);
			expect(change.status).toBe(204);
			expect(await (await passwordLogin(h, c.trust, "fresh-password-1")).json()).toMatchObject({
				status: "mfa_required",
			});
			expect((await passwordLogin(h, b.trust, "fresh-password-1")).status).toBe(200);
		});

		it("is forgotten by a password reset and when the last factor goes", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const { session, trust } = await trustedSignIn(h, secret);

			// Turning the app off leaves no factor: trust goes with it, this
			// browser's too. Sent with its trust cookie, so the route's own
			// "forget the others" keeps it and only the store can forget it.
			const off = await h.request(
				"/api/auth/2fa/disable",
				post(
					{ password: OWNER.password, code: await currentTotp(secret, h.clock.now) },
					{ cookie: `${session}; ${trust}` },
				),
			);
			expect(off.status).toBe(204);
			expect(await h.store.listTrustedBrowsers((await h.store.getLoginCandidate(OWNER.email))!.user.id, h.clock.now)).toEqual([]);

			// Back on, trusted again, then a reset link forgets it.
			const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie: session }));
			const { secret: secret2 } = (await setup.json()) as { secret: string };
			h.clock.now += 31_000;
			await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret2, h.clock.now) }, { cookie: session }));
			h.clock.now += 31_000;
			const again = await trustedSignIn(h, secret2);
			await h.request("/api/auth/password/forgot", post({ email: OWNER.email }));
			await h.settle();
			const token = resetTokenFrom(h.sent.find((m) => m.subject.includes("Reset"))!);
			expect((await h.request("/api/auth/reset", post({ token, password: "brand-new-pass-1" }))).status).toBe(204);
			expect(await (await passwordLogin(h, again.trust, "brand-new-pass-1")).json()).toMatchObject({
				status: "mfa_required",
			});
		});

		it("signing one session out from Settings forgets its browser; plain sign-out keeps it", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const a = await trustedSignIn(h, secret);
			const b = await trustedSignIn(h, secret);

			expect((await h.request("/api/auth/logout", post({}, { cookie: `${a.session}; ${a.trust}` }))).status).toBe(204);
			const aAgain = await passwordLogin(h, a.trust);
			expect(aAgain.status).toBe(200);

			// From b, sign a's new session out, the lost-laptop button.
			const { sessions } = (await (await h.request("/api/auth/sessions", { cookie: b.session })).json()) as {
				sessions: { id: string; current: boolean; createdAt: number }[];
			};
			const aSession = sessions.filter((s) => !s.current).sort((x, y) => y.createdAt - x.createdAt)[0];
			expect((await h.request(`/api/auth/sessions/${aSession.id}`, { method: "DELETE", cookie: b.session })).status).toBe(204);
			expect(await (await passwordLogin(h, a.trust)).json()).toMatchObject({ status: "mfa_required" });
			// b, and the session from setup (no trusted browser), are untouched.
			expect((await passwordLogin(h, b.trust)).status).toBe(200);
		});

		it("still signs in when trusting the browser fails", async () => {
			const { vi } = await import("vitest");
			const h = build();
			const { secret } = await enrolledOwner(h);
			const original = h.store.trustBrowser.bind(h.store);
			h.store.trustBrowser = async () => {
				throw new Error("storage down");
			};
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			try {
				const res = await h.request(
					"/api/auth/login/mfa",
					post({ challenge: await challenge(h), code: await currentTotp(secret, h.clock.now), trustBrowser: true }),
				);
				expect(res.status).toBe(200);
				expect(res.headers.get("set-cookie")).toContain("__Host-tt_session=");
				expect(trustCookieFrom(res)).toBeNull();
				expect(error.mock.calls.some((c) => /Couldn't trust this browser/.test(String(c[0])))).toBe(true);
			} finally {
				error.mockRestore();
				h.store.trustBrowser = original;
			}
		});

		it("is refused for another account, a disabled account and a locked sign-in", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const owner = await trustedSignIn(h, secret);

			// A member with an app, trusted on its own browser.
			const M = { email: "m@example.com", password: "member-password-1" };
			const memberCookie = await inviteMember(h, owner.session, { email: M.email });
			const mSetup = await h.request("/api/auth/2fa/setup", post({ password: M.password }, { cookie: memberCookie }));
			const { secret: mSecret } = (await mSetup.json()) as { secret: string };
			const mEnable = await h.request(
				"/api/auth/2fa/enable",
				post({ code: await currentTotp(mSecret, h.clock.now) }, { cookie: memberCookie }),
			);
			expect(mEnable.status).toBe(200);
			h.clock.now += 31_000;
			const memberLogin = (cookie: string | null, password = M.password) =>
				h.request("/api/auth/login", post({ email: M.email, password }, { cookie }));
			const { challenge: mChallenge } = (await (await memberLogin(null)).json()) as { challenge: string };
			const mTrusted = await h.request(
				"/api/auth/login/mfa",
				post({ challenge: mChallenge, code: await currentTotp(mSecret, h.clock.now), trustBrowser: true }),
			);
			const mTrust = trustCookieFrom(mTrusted)!;
			expect((await memberLogin(mTrust)).status).toBe(200);

			// The owner's trusted browser skips nothing for the member.
			expect(await (await memberLogin(owner.trust)).json()).toMatchObject({ status: "mfa_required" });

			// Disabled: the same answer as a wrong password, trusted or not.
			const member = (await h.store.getLoginCandidate(M.email))!.user;
			const disable = await h.request(
				`/api/auth/admin/users/${member.id}/disable`,
				post({ disabled: true }, { cookie: owner.session }),
			);
			expect(disable.status).toBeLessThan(300);
			expect((await memberLogin(mTrust)).status).toBe(401);

			// Locked: the right password on a trusted browser still waits.
			for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await passwordLogin(h, owner.trust, "wrong-password-1");
			expect((await passwordLogin(h, owner.trust)).status).toBe(423);
		});

		it("ignores a trusted cookie for another account and a forged one", async () => {
			const h = build();
			const { secret } = await enrolledOwner(h);
			const { trust } = await trustedSignIn(h, secret);
			expect(await (await passwordLogin(h, "__Host-tt_trust=" + "A".repeat(43))).json()).toMatchObject({
				status: "mfa_required",
			});
			// Valid token, other account: the store scopes it by user.
			const owner = (await h.store.getLoginCandidate(OWNER.email))!.user;
			const hash = await (await import("../workers/auth/crypto")).sha256Hex(trust.split("=")[1]);
			expect(await h.store.useTrustedBrowser("usr_someone_else", hash, h.clock.now)).toBe(false);
			expect(await h.store.useTrustedBrowser(owner.id, hash, h.clock.now)).toBe(true);
		});
	});
});

// -- the gate ---------------------------------------------------------------

describe("unauthenticated requests", () => {
	it("401s the API surfaces with the contract body", async () => {
		const h = build();
		await setupOwner(h);
		for (const path of ["/api/v1/me", "/api/v1/mailboxes", "/mcp", "/agents/email-agent/support@example.com"]) {
			const res = await h.request(path);
			expect(res.status, path).toBe(401);
			expect(await res.json()).toEqual({ error: "Sign in required", code: "unauthenticated" });
		}
	});

	it("leaves branding readable so the sign-in page can render it", async () => {
		const h = build();
		await setupOwner(h);
		expect((await h.request("/api/v1/branding")).status).toBe(200);
	});

	it("sends a fresh deployment to /setup", async () => {
		const h = build();
		const res = await h.request("/mail/support@example.com/inbox");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/setup");
		expect((await h.request("/setup")).status).toBe(200);
	});

	it("sends a signed-out page request to /login with next", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/mail/support@example.com/inbox?q=x");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(
			`/login?next=${encodeURIComponent("/mail/support@example.com/inbox?q=x")}`,
		);
		expect((await h.request("/")).headers.get("location")).toBe("/login");
		expect((await h.request("/setup")).headers.get("location")).toBe("/login");
	});

	it("answers React Router data requests with a single-fetch redirect", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/settings.data");
		expect(res.status).toBe(204);
		expect(res.headers.get("x-remix-redirect")).toBe(`/login?next=${encodeURIComponent("/settings")}`);
	});

	it("renders the public pages and static files without a session", async () => {
		const h = build();
		await setupOwner(h);
		for (const path of [
			"/login",
			"/recover",
			"/forgot",
			"/invite/abc",
			"/reset/abc",
			"/login.data",
			"/__manifest?p=/login",
		]) {
			expect((await h.request(path)).status, path).toBe(200);
		}
	});

	it("passes static files through in dev, where Vite rather than the assets layer serves them", async () => {
		const h = build({ isDev: true });
		await setupOwner(h);
		for (const path of ["/assets/entry.client-abc.js", "/favicon.ico", "/icon-192.png"]) {
			expect((await h.request(path)).status, path).toBe(200);
		}
	});

	it("does not render a page dressed up as a static file", async () => {
		// In production a real asset never reaches the Worker, so these can only be
		// attempts to reach the SSR catch-all without a session.
		const h = build();
		await setupOwner(h);
		for (const path of ["/settings.js", "/mail/x.css", "/settings;.css", "/assets/x.js"]) {
			const res = await h.request(path);
			expect(res.status, path).toBe(404);
			expect(await res.text(), path).not.toContain("page");
		}
	});

	it("never treats API paths as static, whatever their extension", async () => {
		for (const isDev of [false, true]) {
			const h = build({ isDev });
			const cookie = await setupOwner(h);
			const { secret } = (await (await h.request("/api/auth/tokens", post({ name: "CLI" }, { cookie }))).json()) as {
				secret: string;
			};
			for (const path of ["/api/v1/mailboxes.js", "/mcp/x.css", "/agents/a/b/x.png", "/api/v1/x.map"]) {
				const anon = await h.request(path);
				expect(anon.status, `${path} dev=${isDev}`).toBe(401);
				expect(await anon.json()).toEqual({ error: "Sign in required", code: "unauthenticated" });
			}
			// And identity is resolved on them rather than stripped.
			const echoed = await h.request("/mcp/x.css", { bearer: secret });
			expect(await echoed.json()).toMatchObject({ identity: { kind: "user", id: OWNER.email } });
			const viaCookie = await h.request("/mcp/x.js", { cookie });
			expect(await viaCookie.json()).toMatchObject({ identity: { kind: "user", id: OWNER.email } });
		}
	});

	it("bounces a signed-in user away from /login", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const res = await h.request("/login", { cookie });
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/");
		expect((await h.request("/settings", { cookie })).status).toBe(200);
	});

	it("ignores a forged or stale cookie", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/api/v1/me", { cookie: `__Host-tt_session=${"A".repeat(43)}` });
		expect(res.status).toBe(401);
	});
});

// -- identity in the API -----------------------------------------------------

describe("/api/v1/me", () => {
	it("describes the built-in account", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const me = (await (await h.request("/api/v1/me", { cookie })).json()) as Record<string, unknown>;
		expect(me).toMatchObject({
			email: OWNER.email,
			name: OWNER.name,
			role: "admin",
			enforced: true,
			authenticated: true,
			authMode: "password",
			authMethod: "session",
			isOwner: true,
			totpEnabled: false,
		});
		expect(me.userId).toMatch(/^usr_/);
	});
});

// -- API tokens ----------------------------------------------------------------

describe("API tokens", () => {
	it("authenticate as the user and cannot mint further tokens", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const created = await h.request("/api/auth/tokens", post({ name: "CLI" }, { cookie }));
		expect(created.status).toBe(201);
		const { secret, token } = (await created.json()) as { secret: string; token: { id: string } };
		expect(secret).toMatch(/^ttk_[A-Za-z0-9]{12}_[A-Za-z0-9_-]+$/);
		expect(secret.slice(4, 16)).toBe(token.id);

		const me = await h.request("/api/v1/me", { bearer: secret });
		expect(me.status).toBe(200);
		expect(await me.json()).toMatchObject({ email: OWNER.email, authMethod: "token", role: "admin" });

		const mint = await h.request("/api/auth/tokens", post({ name: "again" }, { bearer: secret }));
		expect(mint.status).toBe(403);
		const pw = await h.request(
			"/api/auth/password",
			post({ currentPassword: OWNER.password, newPassword: "another-password-1" }, { bearer: secret }),
		);
		expect(pw.status).toBe(403);

		const list = (await (await h.request("/api/auth/tokens", { cookie })).json()) as { tokens: unknown[] };
		expect(list.tokens).toHaveLength(1);

		expect((await h.request(`/api/auth/tokens/${token.id}`, { method: "DELETE", cookie })).status).toBe(204);
		expect((await h.request("/api/v1/me", { bearer: secret })).status).toBe(401);
	});

	it("refuses a token with the wrong secret", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret } = (await (await h.request("/api/auth/tokens", post({ name: "CLI" }, { cookie }))).json()) as {
			secret: string;
		};
		const forged = `${secret.slice(0, 17)}${"x".repeat(43)}`;
		expect((await h.request("/api/v1/me", { bearer: forged })).status).toBe(401);
	});
});

describe("scoped API tokens", () => {
	async function mint(h: Harness, cookie: string, body: Record<string, unknown>) {
		const res = await h.request("/api/auth/tokens", post({ name: "scoped", ...body }, { cookie }));
		expect(res.status).toBe(201);
		return (await res.json()) as {
			secret: string;
			token: { id: string; scopes: string[] | null; mailboxes: string[] | null; parentId: string | null };
		};
	}

	it("an unscoped token keeps full access, and lists with null scopes", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret, token } = await mint(h, cookie, {});
		expect(token).toMatchObject({ scopes: null, mailboxes: null, parentId: null });
		const me = (await (await h.request("/api/v1/me", { bearer: secret })).json()) as Record<string, unknown>;
		expect(me).toMatchObject({ role: "admin", capabilities: null, mailboxes: null, token: null });
		expect((await h.request("/api/v1/access", { bearer: secret })).status).toBe(200);
	});

	it("a read-only token reads but cannot send, organise or administer", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret } = await mint(h, cookie, { scopes: ["mail:read"] });

		const me = (await (await h.request("/api/v1/me", { bearer: secret })).json()) as Record<string, any>;
		expect(me.role).toBe("member");
		expect(me.token.scopes).toEqual(["mail:read"]);
		expect(me.capabilities).toEqual([{ mailboxId: "*", role: "token", capabilities: ["read"] }]);

		const send = await h.request(
			`/api/v1/mailboxes/${SUPPORT}/emails`,
			post({ to: "x@example.org", from: SUPPORT, subject: "s", text: "t" }, { bearer: secret }),
		);
		expect(send.status).toBe(403);
		expect(await send.json()).toMatchObject({ capabilities: ["sendAs", "sendOnBehalf"] });
		const move = await h.request(`/api/v1/mailboxes/${SUPPORT}/emails/e1/move`, post({ folderId: "archive" }, { bearer: secret }));
		expect(move.status).toBe(403);
		expect(await move.json()).toMatchObject({ capability: "organise" });
		expect((await h.request("/api/v1/access", { bearer: secret })).status).toBe(403);
		const branding = await h.request("/api/v1/branding", { method: "PUT", body: "{}", bearer: secret });
		expect(branding.status).toBe(403);
		const created = await h.request("/api/v1/mailboxes", post({ email: "new@example.com" }, { bearer: secret }));
		expect(created.status).toBe(403);
		// The account itself is out of reach of any scoped token.
		const profile = await h.request("/api/auth/profile", { method: "PATCH", body: JSON.stringify({ name: "X" }), bearer: secret });
		expect(profile.status).toBe(403);
		expect((await h.request("/api/auth/sessions", { bearer: secret })).status).toBe(403);
	});

	it("a mailbox allowlist hides and refuses other mailboxes, even for the owner", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret } = await mint(h, cookie, { mailboxes: [SUPPORT] });
		const boxes = (await (await h.request("/api/v1/mailboxes", { bearer: secret })).json()) as { email: string }[];
		expect(boxes.map((b) => b.email)).toEqual([SUPPORT]);
		expect((await h.request(`/api/v1/mailboxes/${SALES}`, { bearer: secret })).status).toBe(403);
	});

	it("tracks last used time and IP", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret, token } = await mint(h, cookie, { scopes: ["mail:read"] });
		await h.request("/api/v1/me", { bearer: secret });
		const list = (await (await h.request("/api/auth/tokens", { cookie })).json()) as {
			tokens: { id: string; lastUsedAt: number | null; lastUsedIp: string | null }[];
		};
		const row = list.tokens.find((t) => t.id === token.id)!;
		expect(row.lastUsedAt).toBe(h.clock.now);
		expect(row.lastUsedIp).toBe("203.0.113.7");
	});

	it("a scoped token mints only narrower children, and revoking it revokes them", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const parent = await mint(h, cookie, { scopes: ["mail:read", "mail:send"], mailboxes: [SUPPORT], expiresInDays: 30 });

		const wider = await h.request("/api/auth/tokens", post({ name: "c", scopes: ["admin"] }, { bearer: parent.secret }));
		expect(wider.status).toBe(403);
		const otherBox = await h.request(
			"/api/auth/tokens",
			post({ name: "c", scopes: ["mail:read"], mailboxes: [SALES] }, { bearer: parent.secret }),
		);
		expect(otherBox.status).toBe(403);

		const childRes = await h.request(
			"/api/auth/tokens",
			post({ name: "child", scopes: ["mail:read"], expiresInDays: null }, { bearer: parent.secret }),
		);
		expect(childRes.status).toBe(201);
		const child = (await childRes.json()) as { secret: string; token: Record<string, any> };
		// Inherits the parent's mailboxes and never outlives it.
		expect(child.token).toMatchObject({ scopes: ["mail:read"], mailboxes: [SUPPORT], parentId: parent.token.id });
		expect(child.token.expiresAt).toBe(h.clock.now + 30 * 24 * 60 * 60 * 1000);

		// The parent lists itself and its child, not the owner's other tokens.
		await mint(h, cookie, {});
		const seen = (await (await h.request("/api/auth/tokens", { bearer: parent.secret })).json()) as { tokens: { id: string }[] };
		expect(seen.tokens.map((t) => t.id).sort()).toEqual([parent.token.id, child.token.id].sort());

		expect((await h.request(`/api/auth/tokens/${parent.token.id}`, { method: "DELETE", cookie })).status).toBe(204);
		expect((await h.request("/api/v1/me", { bearer: child.secret })).status).toBe(401);
	});

	it("a scoped token cannot revoke a sibling it did not mint", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const a = await mint(h, cookie, { scopes: ["mail:read"] });
		const b = await mint(h, cookie, { scopes: ["mail:read"] });
		expect((await h.request(`/api/auth/tokens/${b.token.id}`, { method: "DELETE", bearer: a.secret })).status).toBe(404);
		expect((await h.request(`/api/auth/tokens/${a.token.id}`, { method: "DELETE", bearer: a.secret })).status).toBe(204);
	});

	it("serves the API docs without a sign-in in password mode, and the app's pages still redirect", async () => {
		const h = build();
		await setupOwner(h);
		for (const path of ["/docs", "/docs/quickstart", "/docs/api/emails/send-email"]) {
			const res = await h.request(path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-type"), path).toMatch(/text\/html/);
		}
		expect((await h.request("/docs/quickstart.md")).headers.get("content-type")).toMatch(/text\/markdown/);
		expect((await h.request("/llms.txt")).status).toBe(200);
		// A page of the app itself is still gated.
		expect((await h.request("/settings/account")).status).toBe(302);
	});

	it("serves the OpenAPI document and the docs redirect without a sign-in, and nothing else under /api/v1", async () => {
		const h = build();
		await setupOwner(h);
		const spec = await h.request("/api/v1/openapi.json");
		expect(spec.status).toBe(200);
		expect(((await spec.json()) as { openapi: string }).openapi).toBe("3.1.0");
		// The old reference page now points at the docs site.
		const docs = await h.request("/api/docs");
		expect(docs.status).toBe(301);
		expect(docs.headers.get("location")).toBe("/docs/api");
		expect((await h.request("/api/v1/me")).status).toBe(401);
		// A narrowly scoped token still reaches it.
		const cookie = await (async () => {
			const res = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
			return cookieFrom(res);
		})();
		const { secret } = await mint(h, cookie, { scopes: ["mail:send"] });
		expect((await h.request("/api/v1/openapi.json", { bearer: secret })).status).toBe(200);
	});

	it("blocks the reported exploit: a mailbox-only token on the owner account is not an admin", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret, token } = await mint(h, cookie, { mailboxes: [SUPPORT] });
		expect(token.scopes).toBeNull(); // stored as minted

		const me = (await (await h.request("/api/v1/me", { bearer: secret })).json()) as Record<string, any>;
		expect(me.role).toBe("member");
		expect(me.token.scopes).toEqual(["mail:read", "mail:send", "mail:draft", "mail:organize"]);

		const refused: Array<[string, string, unknown?]> = [
			["PUT", "/api/v1/access", { kind: "user", id: "evil@example.com", role: "admin", mailboxes: [] }],
			["GET", "/api/v1/access"],
			["GET", "/api/v1/access/audit"],
			["POST", "/api/v1/mailboxes", { email: "new@example.com", name: "n" }],
			["PUT", "/api/v1/branding", { name: "x" }],
			["DELETE", "/api/v1/domains/example.com"],
			["PATCH", "/api/v1/domains/example.com", { catchAllMailbox: SUPPORT }],
			["POST", `/api/v1/_migrate/mailboxes/${SUPPORT}`],
			["PUT", `/api/v1/mailboxes/${SUPPORT}`, { forwarding: { enabled: true, email: "x@evil.example" } }],
		];
		for (const [method, path, body] of refused) {
			const res = await h.request(path, { method, bearer: secret, ...(body ? { body: JSON.stringify(body) } : {}) });
			const json = (await res.json()) as { code?: string; capability?: string; error?: string };
			// Refused by the token checks themselves, not by something incidental:
			// the scope guard, or the manageSettings capability gate.
			const byScope = json.code === "insufficient_scope" || json.capability === "manageSettings";
			expect({ method, path, status: res.status, byScope }).toEqual({ method, path, status: 403, byScope: true });
		}
		// Admin user listing under /api/auth/admin is refused too.
		expect((await h.request("/api/auth/admin/users", { bearer: secret })).status).toBe(403);
		// And it cannot mint itself an admin child.
		const child = await h.request("/api/auth/tokens", post({ name: "c", scopes: ["admin"] }, { bearer: secret }));
		expect(child.status).toBe(403);

		// Its own mailbox still works.
		expect((await h.request(`/api/v1/mailboxes/${SUPPORT}`, { bearer: secret })).status).toBe(200);
		expect((await h.request(`/api/v1/mailboxes/${SALES}`, { bearer: secret })).status).toBe(403);
		// The grants were not touched.
		expect(h.bucket._store.has("access/users/evil@example.com.json")).toBe(false);
	});

	it("an explicit admin scope with a mailbox allowlist does administer", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret } = await mint(h, cookie, { scopes: ["admin", "mail:read"], mailboxes: [SUPPORT] });
		expect((await h.request("/api/v1/access", { bearer: secret })).status).toBe(200);
	});

	it("refuses a child minted after its parent was revoked mid-request (store re-check)", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const parent = await mint(h, cookie, { scopes: ["mail:read"] });
		// The parent authenticates, then is revoked before the insert runs.
		const original = h.store.createApiToken.bind(h.store);
		h.store.createApiToken = async (input) => {
			await h.store.revokeApiToken(input.userId, parent.token.id);
			return original(input);
		};
		const res = await h.request("/api/auth/tokens", post({ name: "late" }, { bearer: parent.secret }));
		h.store.createApiToken = original;
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "parent_token_inactive" });
		const tokens = (await (await h.request("/api/auth/tokens", { cookie })).json()) as { tokens: { name: string }[] };
		expect(tokens.tokens.map((t) => t.name)).not.toContain("late");
	});

	it("the store refuses an expired or foreign parent directly", async () => {
		const h = build();
		await setupOwner(h);
		const owner = (await h.store.listUsers())[0]!;
		const parent = await h.store.createApiToken({
			id: "parentAAAAAA", userId: owner.id, name: "p", secretHash: "h", expiresAt: h.clock.now + 1000,
			now: h.clock.now, scopes: ["mail:read"],
		});
		const child = (over: Partial<Parameters<typeof h.store.createApiToken>[0]>) =>
			h.store.createApiToken({
				id: "childBBBBBBB", userId: owner.id, name: "c", secretHash: "h2", expiresAt: null,
				now: h.clock.now, scopes: ["mail:read"], parentId: parent.id, ...over,
			});
		await expect(child({ now: h.clock.now + 2000 })).rejects.toThrow("parent_token_inactive");
		await expect(child({ userId: "usr_someoneelse" })).rejects.toThrow("parent_token_inactive");
		await expect(child({})).resolves.toMatchObject({ parentId: parent.id });
	});

	it("rejects unknown scopes", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const res = await h.request("/api/auth/tokens", post({ name: "x", scopes: ["mail:everything"] }, { cookie }));
		expect(res.status).toBe(400);
	});

	it("/me reports the intersection when both scopes and mailboxes are set", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const { secret } = await mint(h, cookie, { scopes: ["mail:read"], mailboxes: [SUPPORT] });
		const me = (await (await h.request("/api/v1/me", { bearer: secret })).json()) as Record<string, any>;
		expect(me.mailboxes).toEqual([SUPPORT]);
		expect(me.capabilities).toEqual([{ mailboxId: SUPPORT, role: "owner", capabilities: ["read"] }]);
	});
});

// -- members, invites and administration -----------------------------------

describe("invites and members", () => {
	it("an accepted invite writes the grant, and the member sees only granted mailboxes", async () => {
		const h = build();
		const owner = await setupOwner(h);

		const created = await h.request(
			"/api/auth/admin/invites",
			post({ email: "Member@Example.com", role: "member", mailboxes: [SUPPORT] }, { cookie: owner }),
		);
		const { url, invite } = (await created.json()) as { url: string; invite: { id: string } };
		expect(url).toMatch(new RegExp(`^${ORIGIN}/invite/[A-Za-z0-9_-]+$`));
		const token = url.split("/invite/")[1];

		const peek = await h.request(`/api/auth/invites/${token}`);
		expect(await peek.json()).toMatchObject({ email: "member@example.com", role: "member" });
		expect(invite.id).toMatch(/^inv_/);

		const weak = await h.request("/api/auth/invites/accept", post({ token, name: "M", password: "short" }));
		expect(await weak.json()).toMatchObject({ code: "weak_password" });

		const accepted = await h.request(
			"/api/auth/invites/accept",
			post({ token, name: "Mia Member", password: "member-password-1" }),
		);
		expect(accepted.status).toBe(200);
		const member = cookieFrom(accepted);

		const grant = JSON.parse(h.bucket._store.get("access/users/member@example.com.json")!);
		expect(grant).toMatchObject({ id: "member@example.com", kind: "user", role: "member", mailboxes: [SUPPORT] });

		const boxes = (await (await h.request("/api/v1/mailboxes", { cookie: member })).json()) as { email: string }[];
		expect(boxes.map((b) => b.email)).toEqual([SUPPORT]);
		expect((await h.request(`/api/v1/mailboxes/${SALES}`, { cookie: member })).status).toBe(403);

		const me = (await (await h.request("/api/v1/me", { cookie: member })).json()) as Record<string, unknown>;
		expect(me).toMatchObject({ role: "member", enforced: true, isOwner: false, name: "Mia Member" });

		// Single use.
		const reuse = await h.request(
			"/api/auth/invites/accept",
			post({ token, name: "Again", password: "member-password-1" }),
		);
		expect(reuse.status).toBe(404);
	});

	it("grants each invited mailbox at the role the admin chose; unspecified ones as owner", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const created = await h.request(
			"/api/auth/admin/invites",
			post(
				{ email: "ana@example.com", role: "member", mailboxes: [SUPPORT, SALES], mailboxRoles: { [SUPPORT]: "agent" } },
				{ cookie: owner },
			),
		);
		expect(created.status).toBe(201);
		const { invite, url } = (await created.json()) as { invite: { access: { id: string; role: string }[] }; url: string };
		expect(invite.access).toEqual([
			{ id: SUPPORT, role: "agent" },
			{ id: SALES, role: "owner" },
		]);
		const accepted = await h.request(
			"/api/auth/invites/accept",
			post({ token: url.split("/invite/")[1], name: "Ana", password: "member-password-1" }),
		);
		expect(accepted.status).toBe(200);
		const grant = JSON.parse(h.bucket._store.get("access/users/ana@example.com.json")!);
		expect(grant.role).toBe("member");
		// Owner entries stay bare addresses, narrowed ones are objects.
		expect(grant.mailboxes).toEqual([{ id: SUPPORT, role: "agent" }, SALES]);
	});

	it("rejects an unknown mailbox role on an invite", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const res = await h.request(
			"/api/auth/admin/invites",
			post({ email: "x@example.com", role: "member", mailboxes: [SUPPORT], mailboxRoles: { [SUPPORT]: "admin" } }, { cookie: owner }),
		);
		expect(res.status).toBe(400);
	});

	it("an admin invite yields an admin grant", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const admin = await inviteMember(h, owner, { email: "ops@example.com", role: "admin" });
		const grant = JSON.parse(h.bucket._store.get("access/users/ops@example.com.json")!);
		expect(grant.role).toBe("admin");
		expect((await h.request("/api/auth/admin/users", { cookie: admin })).status).toBe(200);
	});

	it("refuses administration to a member", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		for (const [path, init] of [
			["/api/auth/admin/users", {}],
			["/api/auth/admin/invites", {}],
			["/api/auth/admin/invites", post({ email: "x@example.com", role: "admin" })],
		] as const) {
			const res = await h.request(path, { ...init, cookie: member });
			expect(res.status, path).toBe(403);
		}
	});

	it("lists users with their computed admin flag", async () => {
		const h = build({ env: { ADMIN_EMAILS: "boss@example.com" } });
		const owner = await setupOwner(h);
		await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		await inviteMember(h, owner, { email: "boss@example.com" });
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { email: string; isAdmin: boolean }[];
		};
		const byEmail = Object.fromEntries(users.map((u) => [u.email, u.isAdmin]));
		expect(byEmail).toEqual({ [OWNER.email]: true, "member@example.com": false, "boss@example.com": true });
	});

	it("disables and deletes members but never the owner or oneself", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { id: string; email: string; isOwner: boolean }[];
		};
		const ownerId = users.find((u) => u.isOwner)!.id;
		const memberId = users.find((u) => u.email === "member@example.com")!.id;

		expect((await h.request(`/api/auth/admin/users/${ownerId}`, { method: "DELETE", cookie: owner })).status).toBe(400);

		const disable = await h.request(`/api/auth/admin/users/${memberId}/disable`, post({ disabled: true }, { cookie: owner }));
		expect(disable.status).toBe(204);
		expect((await h.request("/api/v1/me", { cookie: member })).status).toBe(401);

		const del = await h.request(`/api/auth/admin/users/${memberId}`, { method: "DELETE", cookie: owner });
		expect(del.status).toBe(204);
		expect(h.bucket._store.has("access/users/member@example.com.json")).toBe(false);
	});

	it("issues a one-hour reset link that sets the password and ends sessions", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { id: string; email: string }[];
		};
		const memberId = users.find((u) => u.email === "member@example.com")!.id;

		const link = await h.request(`/api/auth/admin/users/${memberId}/reset-link`, post({}, { cookie: owner }));
		const { url, expiresAt } = (await link.json()) as { url: string; expiresAt: number };
		expect(expiresAt - h.clock.now).toBe(60 * 60 * 1000);
		const token = url.split("/reset/")[1];

		expect(await (await h.request(`/api/auth/reset/${token}`)).json()).toEqual({ email: "member@example.com" });
		expect((await h.request("/api/auth/reset", post({ token, password: "tiny" }))).status).toBe(400);
		expect((await h.request("/api/auth/reset", post({ token, password: "brand-new-password" }))).status).toBe(204);
		expect((await h.request("/api/v1/me", { cookie: member })).status).toBe(401);
		expect((await h.request("/api/auth/reset", post({ token, password: "brand-new-password" }))).status).toBe(404);

		const login = await h.request("/api/auth/login", post({ email: "member@example.com", password: "brand-new-password" }));
		expect(login.status).toBe(200);
	});

	it("refuses every admin change made with an API token, but allows listing", async () => {
		const h = build();
		const owner = await setupOwner(h);
		await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const { secret } = (await (await h.request("/api/auth/tokens", post({ name: "CLI" }, { cookie: owner }))).json()) as {
			secret: string;
		};
		const { users } = (await (await h.request("/api/auth/admin/users", { bearer: secret })).json()) as {
			users: { id: string; email: string; isOwner: boolean }[];
		};
		expect(users).toHaveLength(2);
		expect((await h.request("/api/auth/admin/invites", { bearer: secret })).status).toBe(200);

		const ownerId = users.find((u) => u.isOwner)!.id;
		const memberId = users.find((u) => u.email === "member@example.com")!.id;
		for (const [path, init] of [
			["/api/auth/admin/invites", post({ email: "evil@example.com", role: "admin" })],
			["/api/auth/admin/invites/inv_x", { method: "DELETE" }],
			[`/api/auth/admin/users/${ownerId}/reset-link`, post({})],
			[`/api/auth/admin/users/${memberId}/reset-link`, post({})],
			[`/api/auth/admin/users/${memberId}/disable`, post({ disabled: true })],
			[`/api/auth/admin/users/${memberId}`, { method: "DELETE" }],
			["/api/auth/sessions/revoke-others", post({})],
			["/api/auth/sessions/ses_x", { method: "DELETE" }],
		] as const) {
			const res = await h.request(path, { ...init, bearer: secret });
			expect(res.status, path).toBe(403);
			expect(await res.json(), path).toMatchObject({ code: "session_required" });
		}
		// Nothing happened.
		expect((await h.request("/api/v1/me", { cookie: owner })).status).toBe(200);
		expect((await h.store.getUser(memberId))!.disabled).toBe(false);
		expect(await h.store.listInvites(h.clock.now)).toEqual([]);
	});

	it("only the owner can mint a reset link for the owner, and nobody for themselves", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const admin = await inviteMember(h, owner, { email: "ops@example.com", role: "admin" });
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		void member;
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { id: string; email: string; isOwner: boolean }[];
		};
		const ownerId = users.find((u) => u.isOwner)!.id;
		const adminId = users.find((u) => u.email === "ops@example.com")!.id;
		const memberId = users.find((u) => u.email === "member@example.com")!.id;

		const onOwner = await h.request(`/api/auth/admin/users/${ownerId}/reset-link`, post({}, { cookie: admin }));
		expect(onOwner.status).toBe(403);
		expect(await onOwner.json()).toMatchObject({ code: "owner_protected" });

		const self = await h.request(`/api/auth/admin/users/${adminId}/reset-link`, post({}, { cookie: admin }));
		expect(self.status).toBe(400);
		expect(await self.json()).toMatchObject({ code: "self_protected" });
		const ownerSelf = await h.request(`/api/auth/admin/users/${ownerId}/reset-link`, post({}, { cookie: owner }));
		expect(await ownerSelf.json()).toMatchObject({ code: "self_protected" });

		expect((await h.request(`/api/auth/admin/users/${memberId}/reset-link`, post({}, { cookie: admin }))).status).toBe(200);
		expect((await h.request(`/api/auth/admin/users/${adminId}/reset-link`, post({}, { cookie: owner }))).status).toBe(200);
	});

	it("admins are peers: only the owner resets, disables or deletes another admin", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const admin = await inviteMember(h, owner, { email: "ops@example.com", role: "admin" });
		await inviteMember(h, owner, { email: "ops2@example.com", role: "admin" });
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { id: string; email: string }[];
		};
		const otherAdmin = users.find((u) => u.email === "ops2@example.com")!.id;

		for (const [path, init] of [
			[`/api/auth/admin/users/${otherAdmin}/reset-link`, post({}, { cookie: admin })],
			[`/api/auth/admin/users/${otherAdmin}/disable`, post({ disabled: true }, { cookie: admin })],
			[`/api/auth/admin/users/${otherAdmin}`, { method: "DELETE", cookie: admin }],
		] as const) {
			const res = await h.request(path, init);
			expect(res.status, path).toBe(403);
			expect(await res.json()).toMatchObject({ code: "admin_protected" });
		}
		expect((await h.store.getUser(otherAdmin))!.disabled).toBe(false);
		// The owner still can.
		expect((await h.request(`/api/auth/admin/users/${otherAdmin}/disable`, post({ disabled: true }, { cookie: owner }))).status).toBe(204);
	});

	it("an admin cannot demote or remove another admin's grant to get around that", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const admin = await inviteMember(h, owner, { email: "ops@example.com", role: "admin" });
		await inviteMember(h, owner, { email: "ops2@example.com", role: "admin" });

		const demote = await h.request(
			"/api/v1/access",
			{ method: "PUT", body: JSON.stringify({ kind: "user", id: "ops2@example.com", role: "member", mailboxes: [] }), cookie: admin },
		);
		expect(demote.status).toBe(403);
		expect(await demote.json()).toMatchObject({ code: "admin_protected" });
		expect((await h.request(`/api/v1/access/user/${encodeURIComponent("ops2@example.com")}`, { method: "DELETE", cookie: admin })).status).toBe(403);
		expect(JSON.parse(h.bucket._store.get("access/users/ops2@example.com.json")!).role).toBe("admin");

		// An admin may still grant a member, and the owner may demote an admin.
		await inviteMember(h, owner, { email: "m@example.com", mailboxes: [SUPPORT] });
		expect(
			(await h.request("/api/v1/access", { method: "PUT", body: JSON.stringify({ kind: "user", id: "m@example.com", role: "member", mailboxes: [SALES] }), cookie: admin })).status,
		).toBe(200);
		expect(
			(await h.request("/api/v1/access", { method: "PUT", body: JSON.stringify({ kind: "user", id: "ops2@example.com", role: "member", mailboxes: [] }), cookie: owner })).status,
		).toBe(200);
	});

	it("records administrators' actions on other people's accounts in the access log", async () => {
		const h = build();
		const owner = await setupOwner(h);
		await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as {
			users: { id: string; email: string }[];
		};
		const memberId = users.find((u) => u.email === "member@example.com")!.id;
		const pending = await h.request("/api/auth/admin/invites", post({ email: "later@example.com", role: "member" }, { cookie: owner }));
		const { invite } = (await pending.json()) as { invite: { id: string } };
		await h.request(`/api/auth/admin/invites/${invite.id}`, { method: "DELETE", cookie: owner });
		await h.request(`/api/auth/admin/users/${memberId}/reset-link`, post({}, { cookie: owner }));
		await h.request(`/api/auth/admin/users/${memberId}/disable`, post({ disabled: true }, { cookie: owner }));
		await h.request(`/api/auth/admin/users/${memberId}`, { method: "DELETE", cookie: owner });
		await h.settle();

		const entries = [...h.bucket._store.entries()]
			.filter(([k]) => k.startsWith("audit/_instance/"))
			.map(([, v]) => JSON.parse(v) as { action: string; actor: string; actorRole: string; target?: string })
			.filter((e) => e.action.startsWith("user."));
		const seen = entries.map((e) => `${e.action} ${e.target}`).sort();
		expect(seen).toEqual(
			[
				"user.delete member@example.com",
				"user.disable member@example.com",
				`user.invite_revoke ${invite.id.toLowerCase()}`,
				"user.invite later@example.com",
				"user.invite member@example.com",
				"user.reset_link member@example.com",
			].sort(),
		);
		expect(entries.every((e) => e.actor === OWNER.email && e.actorRole === "admin")).toBe(true);
	});

	it("uses APP_URL for links when configured", async () => {
		const h = build({ env: { APP_URL: "https://inbox.example.org/" } });
		const owner = await setupOwner(h);
		const created = await h.request("/api/auth/admin/invites", post({ email: "x@example.com", role: "member" }, { cookie: owner }));
		const { url } = (await created.json()) as { url: string };
		expect(url.startsWith("https://inbox.example.org/invite/")).toBe(true);
	});
});

// -- account self-service ---------------------------------------------------

describe("account", () => {
	it("changing the password keeps this session and ends the others", async () => {
		const h = build();
		const here = await setupOwner(h);
		const elsewhere = cookieFrom(
			await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password })),
		);

		const wrong = await h.request(
			"/api/auth/password",
			post({ currentPassword: "not-it-at-all", newPassword: "fresh-password-1" }, { cookie: here }),
		);
		expect(await wrong.json()).toMatchObject({ code: "wrong_password" });

		const ok = await h.request(
			"/api/auth/password",
			post({ currentPassword: OWNER.password, newPassword: "fresh-password-1" }, { cookie: here }),
		);
		expect(ok.status).toBe(204);
		expect((await h.request("/api/v1/me", { cookie: here })).status).toBe(200);
		expect((await h.request("/api/v1/me", { cookie: elsewhere })).status).toBe(401);
	});

	it("lists sessions with the current one marked", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const { sessions } = (await (await h.request("/api/auth/sessions", { cookie })).json()) as {
			sessions: { id: string; current: boolean }[];
		};
		expect(sessions).toHaveLength(2);
		expect(sessions.filter((s) => s.current)).toHaveLength(1);

		const other = sessions.find((s) => !s.current)!;
		expect((await h.request(`/api/auth/sessions/${other.id}`, { method: "DELETE", cookie })).status).toBe(204);
		const revoke = await h.request("/api/auth/sessions/revoke-others", post({}, { cookie }));
		expect(await revoke.json()).toEqual({ revoked: 0 });
	});

	it("updates the display name", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const res = await h.request("/api/auth/profile", { method: "PATCH", body: JSON.stringify({ name: "O. Owner" }), cookie });
		expect(await res.json()).toMatchObject({ user: { name: "O. Owner" } });
	});

	it("requires a session for the authenticated endpoints", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/api/auth/sessions");
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ code: "unauthenticated" });
	});
});

// -- recovery and Turnstile -------------------------------------------------

describe("break-glass recovery", () => {
	it("resets the owner's password with the configured SETUP_TOKEN", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		expect((await h.request("/api/auth/recover", post({ setupToken: "wrong", password: "recovered-pass-1" }))).status).toBe(403);
		expect((await h.request("/api/auth/recover", post({ setupToken: SETUP_TOKEN, password: "short" }))).status).toBe(400);
		const ok = await h.request("/api/auth/recover", post({ setupToken: SETUP_TOKEN, password: "recovered-pass-1" }));
		expect(ok.status).toBe(204);
		expect((await h.request("/api/v1/me", { cookie })).status).toBe(401);
		expect(
			(await h.request("/api/auth/login", post({ email: OWNER.email, password: "recovered-pass-1" }))).status,
		).toBe(200);
	});

	it("closes globally after 10 wrong tokens in an hour, across IPs and without the rate limiter", async () => {
		const h = build();
		await setupOwner(h);
		const { vi } = await import("vitest");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			for (let i = 0; i < 9; i++) {
				const res = await h.request(
					"/api/auth/recover",
					post({ setupToken: `wrong-${i}`, password: "recovered-pass-1" }, { headers: { "cf-connecting-ip": `10.0.0.${i}` } }),
				);
				expect(res.status).toBe(403);
			}
			const tenth = await h.request("/api/auth/recover", post({ setupToken: "wrong-x", password: "recovered-pass-1" }));
			expect(tenth.status).toBe(423);
			expect(await tenth.json()).toMatchObject({ code: "locked", retryAfter: 3600 });
			expect(warn.mock.calls.filter((c) => String(c[0]).includes("Failed owner recovery")).length).toBe(10);

			// Closed even for the right token, from anywhere.
			const right = await h.request(
				"/api/auth/recover",
				post({ setupToken: SETUP_TOKEN, password: "recovered-pass-1" }, { headers: { "cf-connecting-ip": "192.0.2.1" } }),
			);
			expect(right.status).toBe(423);

			h.clock.now += 60 * 60 * 1000;
			expect((await h.request("/api/auth/recover", post({ setupToken: SETUP_TOKEN, password: "recovered-pass-1" }))).status).toBe(204);
		} finally {
			warn.mockRestore();
		}
	});

	it("charges a global rate limiter key", async () => {
		const keys: string[] = [];
		const h = build({
			limiter: (key) => {
				keys.push(key);
				return key !== "auth:recover:global";
			},
		});
		await setupOwner(h);
		const res = await h.request("/api/auth/recover", post({ setupToken: SETUP_TOKEN, password: "recovered-pass-1" }));
		expect(res.status).toBe(429);
		expect(keys).toContain("auth:recover:global");
	});

	it("is unavailable when SETUP_TOKEN is shorter than 16 characters", async () => {
		const h = build({ env: { SETUP_TOKEN: "short-token-15c" } });
		await h.request("/api/auth/setup", post({ setupToken: "short-token-15c", ...OWNER }));
		const { vi } = await import("vitest");
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const res = await h.request("/api/auth/recover", post({ setupToken: "short-token-15c", password: "recovered-pass-1" }));
			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({ code: "recovery_unavailable" });
			expect(error.mock.calls.some((c) => String(c[0]).includes("shorter than 16"))).toBe(true);
		} finally {
			error.mockRestore();
		}
	});

	it("is unavailable with only a generated token", async () => {
		const h = build({ env: { SETUP_TOKEN: undefined } });
		const generated = await h.store.ensureGeneratedSetupToken();
		await h.request("/api/auth/setup", post({ setupToken: generated, ...OWNER }));
		const res = await h.request("/api/auth/recover", post({ setupToken: generated, password: "recovered-pass-1" }));
		expect(res.status).toBe(404);
	});
});

describe("Turnstile", () => {
	it("requires a token on login when configured", async () => {
		const h = build({ env: { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" } });
		const state = (await (await h.request("/api/auth/state")).json()) as { turnstileSiteKey: string };
		expect(state.turnstileSiteKey).toBe("site");
		const res = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "turnstile_required" });
	});

	it("fails closed when siteverify errors", async () => {
		const { verifyTurnstile } = await import("../workers/auth/turnstile");
		const env = { TURNSTILE_SITE_KEY: "s", TURNSTILE_SECRET_KEY: "k" };
		const failing = (async () => {
			throw new Error("network");
		}) as unknown as typeof fetch;
		expect(await verifyTurnstile(env, "tok", "1.2.3.4", failing)).toBe(false);
		const ok = (async () => new Response(JSON.stringify({ success: true }))) as unknown as typeof fetch;
		expect(await verifyTurnstile(env, "tok", "1.2.3.4", ok)).toBe(true);
		expect(await verifyTurnstile({}, null, null)).toBe(true);
	});
});

describe("access mode", () => {
	it("keeps the Access check in front of everything in production", async () => {
		const h = build({ env: { AUTH_MODE: "access", POLICY_AUD: "aud", TEAM_DOMAIN: "https://team.cloudflareaccess.com" } });
		expect((await h.request("/api/auth/state")).status).toBe(403);
		expect((await h.request("/api/v1/me")).status).toBe(403);
	});

	it("keeps the API docs behind the Access check too", async () => {
		const h = build({ env: { AUTH_MODE: "access", POLICY_AUD: "aud", TEAM_DOMAIN: "https://team.cloudflareaccess.com" } });
		for (const path of ["/docs", "/docs/quickstart", "/docs/quickstart.md", "/docs.md", "/llms.txt", "/docs/api/emails/send-email"]) {
			expect((await h.request(path)).status, path).toBe(403);
		}
	});

	it("hides the account endpoints but still answers state", async () => {
		// Development build: Access is bypassed, so the routes themselves answer.
		const h = build({ env: { AUTH_MODE: "access" }, isDev: true });
		const state = await h.request("/api/auth/state");
		expect(await state.json()).toMatchObject({ mode: "access", setupRequired: false, authenticated: true });
		expect((await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }))).status).toBe(404);
	});
});

// -- password reset by email -------------------------------------------------

describe("password reset by email", () => {
	const forgot = (h: Harness, address: string, extra: Record<string, unknown> = {}) =>
		h.request("/api/auth/password/forgot", post({ email: address, ...extra }));

	it("answers an unknown address exactly like a real one, and emails only the real one", async () => {
		const h = build();
		await setupOwner(h);

		const real = await forgot(h, OWNER.email);
		const unknown = await forgot(h, "nobody@example.com");
		expect(real.status).toBe(202);
		expect(unknown.status).toBe(202);
		expect(await real.text()).toBe(await unknown.text());
		expect(real.headers.get("set-cookie")).toBeNull();

		// Nothing is sent before the response: the work is all in waitUntil.
		expect(h.sent).toHaveLength(0);
		await h.settle();
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0].to).toBe(OWNER.email);
		expect(h.sent[0].subject).toBe("Reset your cloudmail password");
		expect(h.sent[0].text).toContain(`${ORIGIN}/reset/`);
		expect(h.sent[0].text).toContain("30 minutes");
		// No request metadata in the message.
		expect(h.sent[0].text).not.toContain("203.0.113.7");
		expect(h.sent[0].html).not.toContain("203.0.113.7");
	});

	it("sends a working, single-use link that signs every session out", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		await forgot(h, OWNER.email.toUpperCase());
		await h.settle();
		const token = resetTokenFrom(h.sent[0]);

		const info = await h.request(`/api/auth/reset/${token}`);
		expect(await info.json()).toEqual({ email: OWNER.email });

		const reset = await h.request("/api/auth/reset", post({ token, password: "brand-new-pass-1" }));
		expect(reset.status).toBe(204);
		expect((await h.request("/api/v1/me", { cookie })).status).toBe(401);

		const again = await h.request("/api/auth/reset", post({ token, password: "another-pass-12" }));
		expect(again.status).toBe(404);

		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: "brand-new-pass-1" }));
		expect(login.status).toBe(200);
	});

	it("expires the link after 30 minutes and replaces earlier ones", async () => {
		const h = build();
		await setupOwner(h);
		await forgot(h, OWNER.email);
		await h.settle();
		await forgot(h, OWNER.email);
		await h.settle();
		const [first, second] = h.sent.map(resetTokenFrom);
		expect((await h.request(`/api/auth/reset/${first}`)).status).toBe(404);
		expect((await h.request(`/api/auth/reset/${second}`)).status).toBe(200);

		h.clock.now += 30 * 60_000;
		expect((await h.request(`/api/auth/reset/${second}`)).status).toBe(404);
	});

	it("caps reset emails at three an hour per account, without invalidating the last link", async () => {
		const h = build();
		await setupOwner(h);
		for (let i = 0; i < 5; i++) {
			expect((await forgot(h, OWNER.email)).status).toBe(202);
			await h.settle();
			h.clock.now += 1000;
		}
		expect(h.sent).toHaveLength(3);
		expect((await h.request(`/api/auth/reset/${resetTokenFrom(h.sent[2])}`)).status).toBe(200);

		h.clock.now += 60 * 60_000;
		await forgot(h, OWNER.email);
		await h.settle();
		expect(h.sent).toHaveLength(4);
	});

	it("rate limits per IP and per address, identically for unknown addresses", async () => {
		const seen: string[] = [];
		const h = build({
			limiter: (key) => {
				seen.push(key);
				return !key.includes("forgot:email:nobody@example.com");
			},
		});
		await setupOwner(h);
		expect((await forgot(h, OWNER.email)).status).toBe(202);
		expect(seen).toContain("auth:forgot:ip:203.0.113.7");
		expect(seen).toContain(`auth:forgot:email:${OWNER.email}`);
		const limited = await forgot(h, "Nobody@Example.com");
		expect(limited.status).toBe(429);
		expect(await limited.json()).toMatchObject({ code: "rate_limited" });
	});

	it("sends nothing to a disabled account", async () => {
		const h = build();
		const owner = await setupOwner(h);
		await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const member = (await h.store.getUserByEmail("member@example.com"))!;
		const disabled = await h.request(
			`/api/auth/admin/users/${member.id}/disable`,
			post({ disabled: true }, { cookie: owner }),
		);
		expect(disabled.status).toBe(204);

		const res = await forgot(h, "member@example.com");
		expect(res.status).toBe(202);
		await h.settle();
		expect(h.sent).toHaveLength(0);
	});

	it("leaves the owner's two-factor sign-in on", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		const enable = await h.request(
			"/api/auth/2fa/enable",
			post({ code: await currentTotp(secret, h.clock.now) }, { cookie }),
		);
		expect(enable.status).toBe(200);

		await forgot(h, OWNER.email);
		await h.settle();
		// Turning the app on sent its own security notice first.
		const token = resetTokenFrom(h.sent.find((m) => m.subject.startsWith("Reset your"))!);
		expect((await h.request("/api/auth/reset", post({ token, password: "brand-new-pass-1" }))).status).toBe(204);

		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: "brand-new-pass-1" }));
		expect(await login.json()).toMatchObject({ status: "mfa_required" });
	});

	it("requires Turnstile when configured", async () => {
		const h = build({ env: { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret" } });
		const res = await forgot(h, OWNER.email);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "turnstile_required" });
		await h.settle();
		expect(h.sent).toHaveLength(0);
	});

	it("derives the sender from DOMAINS, or uses AUTH_EMAIL_FROM", async () => {
		const derived = build({ env: { DOMAINS: "Mail.Example.com, other.example" } as Partial<Env> });
		await setupOwner(derived);
		await forgot(derived, OWNER.email);
		await derived.settle();
		expect(derived.sent[0].from).toEqual({ email: "no-reply@mail.example.com", name: "cloudmail" });

		const configured = build({ env: { AUTH_EMAIL_FROM: '"Acme Support" <Help@Acme.example>' } });
		await setupOwner(configured);
		await forgot(configured, OWNER.email);
		await configured.settle();
		expect(configured.sent[0].from).toEqual({ email: "help@acme.example", name: "Acme Support" });
	});

	it("reports the feature off, and refuses, when there is no sender", async () => {
		const h = build({ env: { DOMAINS: "" } as Partial<Env> });
		await setupOwner(h);
		const state = (await (await h.request("/api/auth/state")).json()) as { passwordResetByEmail: boolean };
		expect(state.passwordResetByEmail).toBe(false);
		const res = await forgot(h, OWNER.email);
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ code: "not_enabled" });
		await h.settle();
		expect(h.sent).toHaveLength(0);

		const on = build();
		const onState = (await (await on.request("/api/auth/state")).json()) as { passwordResetByEmail: boolean };
		expect(onState.passwordResetByEmail).toBe(true);
	});

	it("escapes the branded app name in the email", async () => {
		const h = build();
		await setupOwner(h);
		const { BRANDING_KEY } = await import("../workers/lib/branding");
		await h.bucket.put(
			BRANDING_KEY,
			JSON.stringify({ appName: `<script>alert("x")</script> & Co`, updatedAt: 1 }),
		);
		await forgot(h, OWNER.email);
		await h.settle();
		const { html, subject } = h.sent[0];
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co");
		expect(subject).not.toMatch(/[\r\n]/);
	});

	it("stores nothing in any mailbox", async () => {
		const h = build();
		await setupOwner(h);
		const before = [...h.bucket._store.keys()].sort();
		await forgot(h, OWNER.email);
		await h.settle();
		expect(h.sent).toHaveLength(1);
		// The harness MAILBOX.get() stub has no methods: a Sent-folder write or a
		// mailbox send-limit check would have thrown inside waitUntil, and the
		// send (which comes last) would never have happened.
		expect([...h.bucket._store.keys()].sort()).toEqual(before);
	});
});

// -- security policy: require two-factor ------------------------------------

describe("require two-factor for everyone", () => {
	async function ownerWith2fa(h: Harness): Promise<string> {
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		const enable = await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie }));
		expect(enable.status).toBe(200);
		return cookie;
	}

	it("can't be turned on by an admin who has no second factor", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const res = await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: true }), cookie: owner });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "mfa_required_first" });
		expect(await (await h.request("/api/auth/admin/security-policy", { cookie: owner })).json()).toEqual({ requireMfa: false, allowAppPasswords: true });
	});

	it("holds a member without two-factor at enrolment until they add a passkey, and logs the change", async () => {
		const h = build();
		const owner = await ownerWith2fa(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });

		// Off by default: the member reads mail.
		expect((await h.request("/api/v1/mailboxes", { cookie: member })).status).toBe(200);

		const on = await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: true }), cookie: owner });
		expect(on.status).toBe(200);
		expect(await on.json()).toEqual({ requireMfa: true, allowAppPasswords: true });

		const blocked = await h.request("/api/v1/mailboxes", { cookie: member });
		expect(blocked.status).toBe(403);
		expect(await blocked.json()).toMatchObject({ code: "mfa_enrollment_required" });
		// The shell's reads and the account-security API still work.
		const me = (await (await h.request("/api/v1/me", { cookie: member })).json()) as { mfaEnrollmentRequired: boolean };
		expect(me.mfaEnrollmentRequired).toBe(true);
		expect((await h.request("/api/auth/2fa/setup", post({ password: "member-password-1" }, { cookie: member }))).status).toBe(200);
		// The owner, who has two-factor, is unaffected.
		expect((await h.request("/api/v1/mailboxes", { cookie: owner })).status).toBe(200);

		// A passkey counts as a second factor (the cached user expires within 30 s).
		const { users } = (await (await h.request("/api/auth/admin/users", { cookie: owner })).json()) as { users: { id: string; email: string }[] };
		const memberId = users.find((u) => u.email === "member@example.com")!.id;
		await h.store.addPasskey({
			userId: memberId,
			credentialId: "cred-1",
			publicKey: "pk",
			counter: 0,
			transports: [],
			aaguid: "00000000-0000-0000-0000-000000000000",
			deviceType: "multiDevice",
			backedUp: true,
			name: "Laptop",
			now: h.clock.now,
		});
		h.clock.now += 31_000;
		expect((await h.request("/api/v1/mailboxes", { cookie: member })).status).toBe(200);
		expect(((await (await h.request("/api/v1/me", { cookie: member })).json()) as { mfaEnrollmentRequired: boolean }).mfaEnrollmentRequired).toBe(false);

		await h.settle();
		const logged = [...h.bucket._store.values()].map((v) => JSON.parse(v) as { action?: string; detail?: { requireMfa?: boolean } });
		expect(logged.some((e) => e.action === "security.policy" && e.detail?.requireMfa === true)).toBe(true);
	});

	it("can't be dodged by minting an API token before enrolling", async () => {
		const h = build();
		const owner = await ownerWith2fa(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: true }), cookie: owner });
		const minted = await h.request("/api/auth/tokens", post({ name: "escape" }, { cookie: member }));
		expect(minted.status).toBe(403);
		expect(await minted.json()).toMatchObject({ code: "mfa_enrollment_required" });
	});

	it("holds an admin without two-factor away from administration, including switching it off", async () => {
		const h = build();
		const owner = await ownerWith2fa(h);
		const admin = await inviteMember(h, owner, { email: "ops@example.com", role: "admin" });
		await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: true }), cookie: owner });
		const off = await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: false }), cookie: admin });
		expect(off.status).toBe(403);
		expect((await h.request("/api/auth/admin/invites", post({ email: "x@example.com", role: "member" }, { cookie: admin }))).status).toBe(403);
		expect(await (await h.request("/api/auth/admin/security-policy", { cookie: owner })).json()).toEqual({ requireMfa: true, allowAppPasswords: true });
	});

	it("changes one switch at a time and keeps the other", async () => {
		const h = build();
		const owner = await ownerWith2fa(h);
		const put = (body: unknown) =>
			h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify(body), cookie: owner });
		const saved = async () => (await h.request("/api/auth/admin/security-policy", { cookie: owner })).json();

		const off = await put({ allowAppPasswords: false });
		expect(off.status).toBe(200);
		expect(await off.json()).toEqual({ requireMfa: false, allowAppPasswords: false });

		const mfa = await put({ requireMfa: true });
		expect(mfa.status).toBe(200);
		expect(await mfa.json()).toEqual({ requireMfa: true, allowAppPasswords: false });
		expect(await saved()).toEqual({ requireMfa: true, allowAppPasswords: false });

		const on = await put({ allowAppPasswords: true });
		expect(await on.json()).toEqual({ requireMfa: true, allowAppPasswords: true });

		// Both at once still works.
		expect(await (await put({ requireMfa: false, allowAppPasswords: false })).json()).toEqual({
			requireMfa: false,
			allowAppPasswords: false,
		});

		await h.settle();
		const logged = [...h.bucket._store.values()].map(
			(v) => JSON.parse(v) as { action?: string; detail?: { requireMfa?: boolean; allowAppPasswords?: boolean } },
		);
		expect(
			logged.some((e) => e.action === "security.policy" && e.detail?.requireMfa === true && e.detail.allowAppPasswords === false),
		).toBe(true);
	});

	it("refuses a change that names neither switch", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const put = (body: unknown) =>
			h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify(body), cookie: owner });
		expect((await put({})).status).toBe(400);
		expect((await put({ somethingElse: true })).status).toBe(400);
		expect((await put({ allowAppPasswords: "no" })).status).toBe(400);
		expect(await (await h.request("/api/auth/admin/security-policy", { cookie: owner })).json()).toEqual({
			requireMfa: false,
			allowAppPasswords: true,
		});
	});

	it("lets only an administrator switch app passwords off", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const res = await h.request("/api/auth/admin/security-policy", {
			method: "PUT",
			body: JSON.stringify({ allowAppPasswords: false }),
			cookie: member,
		});
		expect(res.status).toBe(403);
		expect((await h.store.getSecurityPolicy()).allowAppPasswords).toBe(true);
	});

	it("does not apply to API tokens", async () => {
		const h = build();
		const owner = await ownerWith2fa(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const minted = await h.request("/api/auth/tokens", post({ name: "script" }, { cookie: member }));
		const { secret } = (await minted.json()) as { secret: string };
		await h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify({ requireMfa: true }), cookie: owner });
		expect((await h.request("/api/v1/mailboxes", { bearer: secret })).status).toBe(200);
	});
});

describe("app passwords", () => {
	type Info = {
		id: string;
		userId: string;
		name: string;
		mailbox: string;
		createdAt: number;
		lastUsedAt: number | null;
		lastUsedIp: string | null;
		lastDevice: string | null;
	};
	type Listing = { appPasswords: Info[]; allowed: boolean; server: string };

	const create = (h: Harness, cookie: string | null, body: Record<string, unknown> = {}) =>
		h.request("/api/auth/app-passwords", post({ name: "iPhone", mailbox: SUPPORT, ...body }, { cookie }));
	const list = async (h: Harness, cookie: string) =>
		(await (await h.request("/api/auth/app-passwords", { cookie })).json()) as Listing;
	const revoke = (h: Harness, cookie: string | null, id: string) =>
		h.request(`/api/auth/app-passwords/${id}`, { method: "DELETE", cookie });
	const setPolicy = (h: Harness, cookie: string, body: Record<string, boolean>) =>
		h.request("/api/auth/admin/security-policy", { method: "PUT", body: JSON.stringify(body), cookie });
	/** Whether the password a mail app would send is accepted right now. */
	async function accepted(h: Harness, password: string) {
		const parsed = parseAppPassword(password)!;
		return h.store.validateAppPassword(parsed.id, await sha256Hex(parsed.secret), h.clock.now);
	}

	it("returns the password once, and it signs in as the user to that one mailbox", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const res = await create(h, cookie, { name: "  iPhone  ", mailbox: "Support@Example.com" });
		expect(res.status).toBe(201);
		const { appPassword, password } = (await res.json()) as { appPassword: Info; password: string };

		expect(password).toMatch(/^([2-9a-z]{4}-){5}[2-9a-z]{4}$/);
		expect(password).not.toMatch(/[01ilo]/);
		const parsed = parseAppPassword(password);
		expect(parsed).not.toBeNull();
		expect(formatAppPassword(parsed!.id + parsed!.secret)).toBe(password);
		// The id is public; the secret half appears nowhere but `password`.
		expect(appPassword).toEqual({
			id: parsed!.id,
			userId: expect.any(String),
			name: "iPhone",
			mailbox: SUPPORT,
			createdAt: h.clock.now,
			lastUsedAt: null,
			lastUsedIp: null,
			lastDevice: null,
		});
		expect(JSON.stringify(appPassword)).not.toContain(parsed!.secret);

		const ok = await accepted(h, password);
		expect(ok!.user.email).toBe(OWNER.email);
		expect(ok!.appPassword.mailbox).toBe(SUPPORT);
		// However it is typed.
		expect(await accepted(h, password.toUpperCase().replace(/-/g, " "))).not.toBeNull();
		// One character out is refused.
		const last = password.at(-1) === "2" ? "3" : "2";
		expect(await accepted(h, `${password.slice(0, -1)}${last}`)).toBeNull();
	});

	it("lists them without any secret or hash, and says where a mail app connects", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const first = (await (await create(h, cookie, { name: "iPhone" })).json()) as { appPassword: Info; password: string };
		h.clock.now += 1000;
		const second = (await (await create(h, cookie, { name: "Outlook", mailbox: SALES })).json()) as {
			appPassword: Info;
			password: string;
		};

		const res = await h.request("/api/auth/app-passwords", { cookie });
		expect(res.status).toBe(200);
		const raw = await res.text();
		const body = JSON.parse(raw) as Listing;
		expect(body.allowed).toBe(true);
		expect(body.server).toBe("mail.example.com");
		// Newest first.
		expect(body.appPasswords.map((p) => [p.name, p.mailbox])).toEqual([
			["Outlook", SALES],
			["iPhone", SUPPORT],
		]);
		expect(body.appPasswords).toEqual([second.appPassword, first.appPassword]);
		for (const item of body.appPasswords) {
			expect(Object.keys(item).sort()).toEqual(
				["createdAt", "id", "lastDevice", "lastUsedAt", "lastUsedIp", "mailbox", "name", "userId"].sort(),
			);
		}
		for (const made of [first, second]) {
			const parsed = parseAppPassword(made.password)!;
			expect(raw).not.toContain(made.password);
			expect(raw).not.toContain(parsed.secret);
			expect(raw).not.toContain(await sha256Hex(parsed.secret));
		}
		expect(raw).not.toMatch(/secret|hash|password"/i);
	});

	it("revokes one, and a second revoke is harmless", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const keep = (await (await create(h, cookie, { name: "Keep" })).json()) as { appPassword: Info; password: string };
		const drop = (await (await create(h, cookie, { name: "Drop" })).json()) as { appPassword: Info; password: string };

		const gone = await revoke(h, cookie, drop.appPassword.id);
		expect(gone.status).toBe(204);
		expect(await accepted(h, drop.password)).toBeNull();
		expect((await list(h, cookie)).appPasswords.map((p) => p.name)).toEqual(["Keep"]);

		const again = await revoke(h, cookie, drop.appPassword.id);
		expect(again.status).toBe(404);
		expect(await again.json()).toMatchObject({ code: "not_found" });
		expect((await revoke(h, cookie, "nosuchid")).status).toBe(404);
		// Nothing else was touched.
		expect(await accepted(h, keep.password)).not.toBeNull();
		expect((await list(h, cookie)).appPasswords.map((p) => p.name)).toEqual(["Keep"]);
	});

	it("keeps each person's app passwords to themselves", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const mine = (await (await create(h, owner)).json()) as { appPassword: Info; password: string };

		expect((await list(h, member)).appPasswords).toEqual([]);
		expect((await revoke(h, member, mine.appPassword.id)).status).toBe(404);
		expect(await accepted(h, mine.password)).not.toBeNull();
	});

	it("refuses a mailbox the person cannot read, or one that does not exist", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });

		const forbidden = await create(h, member, { mailbox: SALES });
		expect(forbidden.status).toBe(403);
		expect(await forbidden.json()).toMatchObject({ code: "mailbox_forbidden" });
		// The same answer for a mailbox that is not there, for an admin too.
		const missing = await create(h, member, { mailbox: "nobody@example.com" });
		expect(missing.status).toBe(403);
		expect(await missing.json()).toMatchObject({ code: "mailbox_forbidden" });
		expect((await create(h, owner, { mailbox: "nobody@example.com" })).status).toBe(403);
		expect((await list(h, member)).appPasswords).toEqual([]);

		const allowed = await create(h, member, { mailbox: SUPPORT });
		expect(allowed.status).toBe(201);
		const { appPassword, password } = (await allowed.json()) as { appPassword: Info; password: string };
		expect(appPassword.mailbox).toBe(SUPPORT);
		expect((await accepted(h, password))!.user.email).toBe("member@example.com");
	});

	it("validates the name and the mailbox", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		expect((await create(h, cookie, { name: "" })).status).toBe(400);
		expect((await create(h, cookie, { name: "   " })).status).toBe(400);
		expect((await create(h, cookie, { name: "x".repeat(61) })).status).toBe(400);
		expect((await create(h, cookie, { name: "x".repeat(60) })).status).toBe(201);
		expect((await create(h, cookie, { mailbox: "not-an-address" })).status).toBe(400);
		expect((await h.request("/api/auth/app-passwords", post({ name: "iPhone" }, { cookie }))).status).toBe(400);
	});

	it("answers 403 while an administrator has them off, and stops the existing ones", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		const made = (await (await create(h, member)).json()) as { appPassword: Info; password: string };
		expect(await accepted(h, made.password)).not.toBeNull();

		expect((await setPolicy(h, owner, { allowAppPasswords: false })).status).toBe(200);

		const refused = await create(h, member, { name: "Another" });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ code: "app_passwords_disabled" });
		// Administrators are held to it too.
		expect((await create(h, owner)).status).toBe(403);
		// Stopped at once, but kept: still listed, still removable.
		expect(await accepted(h, made.password)).toBeNull();
		const listing = await list(h, member);
		expect(listing.allowed).toBe(false);
		expect(listing.appPasswords.map((p) => p.id)).toEqual([made.appPassword.id]);

		expect((await setPolicy(h, owner, { allowAppPasswords: true })).status).toBe(200);
		expect((await list(h, member)).allowed).toBe(true);
		expect(await accepted(h, made.password)).not.toBeNull();

		expect((await setPolicy(h, owner, { allowAppPasswords: false })).status).toBe(200);
		expect((await revoke(h, member, made.appPassword.id)).status).toBe(204);
		expect((await list(h, member)).appPasswords).toEqual([]);
	});

	it("answers 409 at the per-account limit, until one is removed", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const ids: string[] = [];
		for (let i = 0; i < APP_PASSWORDS_PER_USER; i++) {
			const res = await create(h, cookie, { name: `Device ${i + 1}` });
			expect(res.status, `device ${i + 1}`).toBe(201);
			ids.push(((await res.json()) as { appPassword: Info }).appPassword.id);
		}
		expect(new Set(ids).size).toBe(APP_PASSWORDS_PER_USER);

		const over = await create(h, cookie, { name: "One too many" });
		expect(over.status).toBe(409);
		expect(await over.json()).toMatchObject({ code: "app_password_limit" });
		expect((await list(h, cookie)).appPasswords).toHaveLength(APP_PASSWORDS_PER_USER);

		expect((await revoke(h, cookie, ids[0])).status).toBe(204);
		expect((await create(h, cookie, { name: "Fits again" })).status).toBe(201);
	});

	it("needs a signed-in browser session: 401 without one, 403 for an API token", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const made = (await (await create(h, cookie)).json()) as { appPassword: Info; password: string };

		expect((await h.request("/api/auth/app-passwords")).status).toBe(401);
		expect((await create(h, null)).status).toBe(401);
		expect((await revoke(h, null, made.appPassword.id)).status).toBe(401);
		expect((await h.request("/api/auth/app-passwords", { cookie: "session=forged" })).status).toBe(401);

		const { secret } = (await (await h.request("/api/auth/tokens", post({ name: "CLI" }, { cookie }))).json()) as {
			secret: string;
		};
		const viaToken = await h.request("/api/auth/app-passwords", post({ name: "iPhone", mailbox: SUPPORT }, { bearer: secret }));
		expect(viaToken.status).toBe(403);
		expect(await viaToken.json()).toMatchObject({ code: "session_required" });
		expect((await h.request("/api/auth/app-passwords", { bearer: secret })).status).toBe(403);
		expect((await h.request(`/api/auth/app-passwords/${made.appPassword.id}`, { method: "DELETE", bearer: secret })).status).toBe(403);
		// An app password is not an API credential either.
		expect((await h.request("/api/v1/me", { bearer: made.password })).status).toBe(401);
		expect((await h.request("/api/auth/app-passwords", { bearer: made.password })).status).toBe(401);

		expect(await accepted(h, made.password)).not.toBeNull();
		expect((await list(h, cookie)).appPasswords).toHaveLength(1);
	});

	it("asks to confirm with the password when the sign-in is not recent", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		h.clock.now += 16 * 60_000;

		const stale = await create(h, cookie);
		expect(stale.status).toBe(403);
		const body = (await stale.json()) as { code: string; secondFactor?: boolean };
		expect(body.code).toBe("reauth_required");
		expect(body.secondFactor).toBeUndefined();
		expect((await list(h, cookie)).appPasswords).toEqual([]);

		expect((await h.request("/api/auth/passkeys/reauth", post({ password: OWNER.password }, { cookie }))).status).toBe(200);
		expect((await create(h, cookie)).status).toBe(201);
	});

	it("asks an account with two-factor for that factor, not the password", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		expect(
			(await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie }))).status,
		).toBe(200);
		h.clock.now += 6 * 60_000;

		const stale = await create(h, cookie);
		expect(stale.status).toBe(403);
		expect(await stale.json()).toMatchObject({ code: "reauth_required", secondFactor: true });

		// The password alone does not unlock it.
		expect((await h.request("/api/auth/passkeys/reauth", post({ password: OWNER.password }, { cookie }))).status).toBe(200);
		expect(await (await create(h, cookie)).json()).toMatchObject({ code: "reauth_required", secondFactor: true });

		const code = await currentTotp(secret, h.clock.now);
		expect((await h.request("/api/auth/passkeys/reauth", post({ code }, { cookie }))).status).toBe(200);
		expect((await create(h, cookie)).status).toBe(201);
	});

	it("cannot be made before enrolling while two-factor is required", async () => {
		const h = build();
		const owner = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie: owner }));
		const { secret } = (await setup.json()) as { secret: string };
		await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie: owner }));
		const member = await inviteMember(h, owner, { email: "member@example.com", mailboxes: [SUPPORT] });
		expect((await setPolicy(h, owner, { requireMfa: true })).status).toBe(200);

		const res = await create(h, member);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "mfa_enrollment_required" });
		expect((await list(h, member)).appPasswords).toEqual([]);
	});

	it("is revoked when the account password changes", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const made = (await (await create(h, cookie)).json()) as { appPassword: Info; password: string };
		const changed = await h.request(
			"/api/auth/password",
			post({ currentPassword: OWNER.password, newPassword: "another-password-1" }, { cookie }),
		);
		expect(changed.status).toBeLessThan(300);
		expect(await accepted(h, made.password)).toBeNull();
		expect((await list(h, cookie)).appPasswords).toEqual([]);
	});

	it("logs the create and the revoke, emails a notice, and writes the secret nowhere", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const made = (await (await create(h, cookie, { name: "Work laptop" })).json()) as { appPassword: Info; password: string };
		expect((await revoke(h, cookie, made.appPassword.id)).status).toBe(204);
		// A revoke that found nothing is not logged.
		expect((await revoke(h, cookie, made.appPassword.id)).status).toBe(404);
		await h.settle();

		const stored = [...h.bucket._store.values()];
		const logged = stored.map((v) => JSON.parse(v) as { action?: string; actor?: string; target?: string; detail?: Record<string, unknown> });
		const created = logged.filter((e) => e.action === "auth.app_password_create");
		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({
			actor: OWNER.email,
			target: made.appPassword.id,
			detail: { name: "Work laptop", mailbox: SUPPORT },
		});
		const revoked = logged.filter((e) => e.action === "auth.app_password_revoke");
		expect(revoked).toHaveLength(1);
		expect(revoked[0]).toMatchObject({ actor: OWNER.email, target: made.appPassword.id });

		const notice = h.sent.filter((m) => /app password/i.test(m.subject));
		expect(notice).toHaveLength(1);
		expect(notice[0].to).toBe(OWNER.email);
		expect(notice[0].text).toContain("Work laptop");
		expect(notice[0].text).toContain(SUPPORT);

		const secret = parseAppPassword(made.password)!.secret;
		const everything = `${stored.join("\n")}\n${JSON.stringify(h.sent)}`;
		expect(everything).not.toContain(made.password);
		expect(everything).not.toContain(secret);
		expect(everything).not.toContain(await sha256Hex(secret));
	});
});

describe("security notices", () => {
	const subjects = (h: Harness) => h.sent.map((m) => m.subject);

	it("emails every change to the authenticator app, recovery codes and password", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		const enable = await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie }));
		const { recoveryCodes } = (await enable.json()) as { recoveryCodes: string[] };
		await h.settle();
		expect(subjects(h)).toEqual(["Authenticator app added to your cloudmail account"]);
		expect(h.sent[0].to).toBe(OWNER.email);
		expect(h.sent[0].text).toContain("If this was you, you can ignore this email.");

		h.clock.now += 60_000;
		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const { challenge } = (await login.json()) as { challenge: string };
		const rc = await h.request("/api/auth/login/mfa", post({ challenge, code: recoveryCodes[0] }));
		expect(rc.status).toBe(200);
		const signedIn = cookieFrom(rc);
		await h.settle();
		expect(subjects(h)[1]).toBe("A recovery code was used to sign in to your cloudmail account");
		expect(h.sent[1].text).toContain("You have 9 recovery codes left.");

		// A sign-in with an app code is routine: no email.
		h.clock.now += 60_000;
		const again = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const next = (await again.json()) as { challenge: string };
		expect((await h.request("/api/auth/login/mfa", post({ challenge: next.challenge, code: await currentTotp(secret, h.clock.now) }))).status).toBe(200);
		await h.settle();
		expect(h.sent).toHaveLength(2);

		expect((await h.request("/api/auth/2fa/recovery-codes", post({ password: OWNER.password }, { cookie: signedIn }))).status).toBe(200);
		h.clock.now += 60_000;
		const off = await h.request("/api/auth/2fa/disable", post({ password: OWNER.password, code: await currentTotp(secret, h.clock.now) }, { cookie: signedIn }));
		expect(off.status).toBe(204);
		const pw = await h.request(
			"/api/auth/password",
			post({ currentPassword: OWNER.password, newPassword: "another-password-1" }, { cookie: signedIn }),
		);
		expect(pw.status).toBe(204);
		await h.settle();
		expect(subjects(h).slice(2)).toEqual([
			"New recovery codes for your cloudmail account",
			"Authenticator app removed from your cloudmail account",
			"Your cloudmail password was changed",
		]);
		for (const m of h.sent) {
			expect(m.text).not.toContain("203.0.113.7");
			expect(m.html).not.toContain("203.0.113.7");
		}
	});

	it("warns once when wrong codes after the right password reach the lock", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie }));
		await h.settle();
		h.sent.length = 0;
		for (let round = 0; round < 2; round++) {
			h.clock.now += 16 * 60_000;
			const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
			const { challenge } = (await login.json()) as { challenge: string };
			for (let i = 0; i < 5; i++) await h.request("/api/auth/login/mfa", post({ challenge, code: "000000" }));
		}
		await h.settle();
		expect(subjects(h)).toEqual(["Someone may know your cloudmail password"]);
		expect(h.sent[0].text).toContain("failed the two-factor step 5 times in a row");
		expect(h.sent[0].text).toContain("change your password now");
		expect(h.sent[0].text).not.toContain("If this was you");
	});

	it("still warns once when two wrong codes cross the lock at the same moment", async () => {
		const h = build();
		const cookie = await setupOwner(h);
		const setup = await h.request("/api/auth/2fa/setup", post({ password: OWNER.password }, { cookie }));
		const { secret } = (await setup.json()) as { secret: string };
		await h.request("/api/auth/2fa/enable", post({ code: await currentTotp(secret, h.clock.now) }, { cookie }));
		const owner = (await h.store.listUsers())[0];
		for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i++) await h.store.recordMfaFailure(owner.id, h.clock.now);
		await h.settle();
		h.sent.length = 0;
		const login = await h.request("/api/auth/login", post({ email: OWNER.email, password: OWNER.password }));
		const { challenge } = (await login.json()) as { challenge: string };
		// Hold each request after its increment until both have counted, the
		// interleaving a real Durable Object allows: A writes 5, B writes 6,
		// then both carry on.
		const record = h.store.recordMfaFailure.bind(h.store);
		let counted = 0;
		let release!: () => void;
		const both = new Promise<void>((resolve) => (release = resolve));
		h.store.recordMfaFailure = async (userId, now) => {
			const result = await record(userId, now);
			if (++counted === 2) release();
			await both;
			return result;
		};
		await Promise.all([
			h.request("/api/auth/login/mfa", post({ challenge, code: "000000" })),
			h.request("/api/auth/login/mfa", post({ challenge, code: "111111" })),
		]);
		await h.settle();
		expect(subjects(h)).toEqual(["Someone may know your cloudmail password"]);
	});

	it("follows a completed password reset with a notice", async () => {
		const h = build();
		await setupOwner(h);
		await h.request("/api/auth/password/forgot", post({ email: OWNER.email }));
		await h.settle();
		const token = resetTokenFrom(h.sent[0]);
		expect((await h.request("/api/auth/reset", post({ token, password: "brand-new-pass-1" }))).status).toBe(204);
		await h.settle();
		expect(subjects(h)).toEqual(["Reset your cloudmail password", "Your cloudmail password was reset"]);
	});

	it("tells the owner when the account was recovered with the setup token", async () => {
		const h = build();
		await setupOwner(h);
		const res = await h.request("/api/auth/recover", post({ setupToken: SETUP_TOKEN, password: "recovered-pass-12" }));
		expect(res.status).toBe(204);
		await h.settle();
		expect(subjects(h)).toEqual(["Your cloudmail owner account was recovered"]);
		expect(h.sent[0].text).toContain("change SETUP_TOKEN");
	});

	it("sends nothing, and still works, when the deployment has no sender", async () => {
		const h = build({ env: { EMAIL: undefined } });
		const cookie = await setupOwner(h);
		const pw = await h.request(
			"/api/auth/password",
			post({ currentPassword: OWNER.password, newPassword: "another-password-1" }, { cookie }),
		);
		expect(pw.status).toBe(204);
		await h.settle();
		expect(h.sent).toHaveLength(0);
	});
});
