/**
 * Bodies of the routes that work without signing in: refused while they are
 * read, whatever `Content-Length` says, and never read at all once the caller
 * is over the rate limit.
 */

import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createAuthenticate, type AuthDeps } from "../workers/auth/middleware";
import { createAuthRoutes } from "../workers/auth/routes";
import { PUBLIC_JSON_MAX_BYTES, readPublicJson } from "../workers/lib/public-body";
import type { MailboxContext } from "../workers/lib/mailbox";
import { publicPushRoutes } from "../workers/routes/push";
import type { Env } from "../workers/types";
import { sqliteAuthStore } from "./helpers/suppression-store";

const SETUP_TOKEN = "correct-horse-battery-staple";
const OWNER = { email: "owner@example.com", name: "Olivia Owner", password: "owner-password-1" };

const AUTH_ROUTES = [
	"/setup",
	"/login",
	"/login/mfa",
	"/invites/accept",
	"/reset",
	"/password/forgot",
	"/recover",
	"/passkeys/login/verify",
	"/passkeys/mfa/options",
	"/passkeys/mfa/verify",
].map((p) => `/api/auth${p}`);
const PUSH_ROUTES = ["/push/action", "/push/resubscribe"];

function build(allow: (key: string) => boolean = () => true) {
	const store = sqliteAuthStore();
	const env = {
		EMAIL: { send: async () => ({ messageId: "m" }) },
		DOMAINS: "example.com",
		SETUP_TOKEN,
		AUTH_SECRET: "test-auth-secret",
		BUCKET: { get: async () => null, head: async () => null, put: async () => null, list: async () => ({ objects: [], truncated: false }) },
		AUTH_RATE_LIMITER: { limit: async ({ key }: { key: string }) => ({ success: allow(key) }) },
	} as unknown as Env;
	const deps: AuthDeps = { getStore: () => store, isDev: false, now: () => Date.UTC(2026, 5, 1) };
	const app = new Hono<MailboxContext>();
	app.route("/", publicPushRoutes as never);
	app.use("*", createAuthenticate(deps));
	app.route("/api/auth", createAuthRoutes(deps));
	const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
	return (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
		app.fetch(
			new Request(`https://mail.example.com${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
				body,
				duplex: "half",
			} as RequestInit),
			env,
			ctx,
		);
}

/** JSON sent in pieces, so there is no Content-Length; counts how much was taken. */
function streamed(totalBytes: number) {
	const piece = new TextEncoder().encode(`${"[],".repeat(4096 / 3)}`);
	const seen = { bytes: 0 };
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (seen.bytes === 0) controller.enqueue(new TextEncoder().encode('{"email":['));
				if (seen.bytes >= totalBytes) return controller.close();
				seen.bytes += piece.byteLength;
				controller.enqueue(piece);
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, seen };
}

describe("routes that work without signing in", () => {
	for (const path of [...AUTH_ROUTES, ...PUSH_ROUTES]) {
		it(`${path} stops reading a body that is too large, without or with a false Content-Length`, async () => {
			for (const headers of [{}, { "Content-Length": "20" }] as Record<string, string>[]) {
				const { body, seen } = streamed(20 * PUBLIC_JSON_MAX_BYTES);
				const res = await build()(path, body, headers);
				expect(res.status).toBe(413);
				expect(await res.json()).toEqual({ error: expect.stringContaining("too large"), code: "request_too_large" });
				expect(seen.bytes).toBeLessThan(PUBLIC_JSON_MAX_BYTES + 32 * 1024);
			}
		});

		it(`${path} refuses by a true Content-Length before reading`, async () => {
			const { body, seen } = streamed(PUBLIC_JSON_MAX_BYTES * 2);
			const res = await build()(path, body, { "Content-Length": String(PUBLIC_JSON_MAX_BYTES + 1) });
			expect(res.status).toBe(413);
			expect(seen.bytes).toBe(0);
		});

		it(`${path} still answers 400 to what is not JSON, and to a body just under the limit`, async () => {
			const call = build();
			expect((await call(path, "{nope")).status).toBe(400);
			expect((await call(path, "")).status).toBe(400);
			expect((await call(path, JSON.stringify({ x: "é".repeat(PUBLIC_JSON_MAX_BYTES / 2 - 20) }))).status).toBe(400);
		});
	}

	for (const path of AUTH_ROUTES) {
		it(`${path} reads nothing from an address over its rate limit`, async () => {
			const { body, seen } = streamed(PUBLIC_JSON_MAX_BYTES * 2);
			const res = await build((key) => !key.includes(":ip:203.0.113.7"))(path, body);
			expect(res.status).toBe(429);
			expect(seen.bytes).toBe(0);
		});
	}

	it("still limits sign-in per address and account, and reset mail per account", async () => {
		const login = build((key) => !key.startsWith("auth:login:email-ip:owner@example.com:"));
		expect((await login("/api/auth/login", JSON.stringify({ email: OWNER.email, password: "x" }))).status).toBe(429);
		expect((await login("/api/auth/login", JSON.stringify({ email: "other@example.com", password: "x" }))).status).toBe(401);
		const forgot = build((key) => key !== "auth:forgot:email:owner@example.com");
		expect((await forgot("/api/auth/password/forgot", JSON.stringify({ email: OWNER.email }))).status).toBe(429);
	});
});

describe("compressed bodies", () => {
	for (const path of [...AUTH_ROUTES, ...PUSH_ROUTES]) {
		it(`${path} does not unpack one: it is simply not JSON`, async () => {
			const packed = gzipSync(Buffer.alloc(4 * PUBLIC_JSON_MAX_BYTES, " "));
			expect(packed.byteLength).toBeLessThan(8192);
			// 413 would mean that it was unpacked, up to the limit at least.
			expect((await build()(path, packed, { "Content-Encoding": "gzip" })).status).toBe(400);
		});
	}
});

describe("readPublicJson", () => {
	it("uses the copy a middleware (Idempotency-Key) left when it read the body first", async () => {
		const app = new Hono();
		app.use("*", async (c, next) => {
			await c.req.text();
			await next();
		});
		app.post("/", async (c) => c.json((await readPublicJson(c)) as object));
		const res = await app.request("/", { method: "POST", body: '{"a":1}' });
		expect(await res.json()).toEqual({ a: 1 });
	});
});

describe("the longest bodies these routes really get", () => {
	it("a passkey with the largest values the server accepts is read", async () => {
		const response = { id: "a", rawId: "a", type: "public-key", response: { clientDataJSON: "a".repeat(16_384), authenticatorData: "a".repeat(16_384), signature: "a".repeat(16_384), userHandle: "a".repeat(16_384) } };
		const res = await build()("/api/auth/passkeys/login/verify", JSON.stringify({ response }));
		expect(res.status).toBe(401);
	});

	it("an administrator can invite someone to 500 mailboxes with the longest addresses, and a role for each", async () => {
		const call = build();
		const setup = await call("/api/auth/setup", JSON.stringify({ setupToken: SETUP_TOKEN, ...OWNER }));
		expect(setup.status).toBe(201);
		const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
		const label = "d".repeat(60);
		const mailboxes = Array.from({ length: 500 }, (_, i) => `${String(i).padStart(64, "m")}@${label}.${label}.${label}.com`);
		const body = JSON.stringify({ email: "new@example.com", role: "member", mailboxes, mailboxRoles: Object.fromEntries(mailboxes.map((m) => [m, "manager"])) });
		expect(body.length).toBeGreaterThan(240 * 1024);
		const res = await call("/api/auth/admin/invites", body, { Cookie: cookie });
		expect(res.status).not.toBe(413);
		expect(JSON.stringify(await res.json())).not.toContain("too large");
	});
});
